//go:build integration

package accountsec

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/repository"
	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
)

// Creates and removes its own accounts on an explicitly supplied, migrated,
// disposable PostgreSQL target.
func TestPostgresProfileAndSessionLifecycle(t *testing.T) {
	if os.Getenv("IPV6FTP_ISOLATED_TEST_DATABASE_URL") == "" {
		t.Skip("requires an explicitly configured isolated PostgreSQL target")
	}
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("could not initialize test database pool")
	}
	t.Cleanup(pool.Close)
	repo := New(pool)

	randomHex := func(n int) string {
		t.Helper()
		b := make([]byte, n)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", b)
	}
	newName := func() string { return "u3_" + randomHex(8) }
	type account struct{ id, name, session, refresh string }
	newAccount := func() account {
		t.Helper()
		a := account{name: newName(), session: newHexUUID(t), refresh: randomHex(32)}
		a.id, err = repo.CreatePendingAccount(ctx, a.name, "test-only-unused-password-hash-aaaaaaaa")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			for _, q := range []string{"DELETE FROM iam.username_reservations WHERE principal_id = $1::uuid", "DELETE FROM iam.principals WHERE id = $1::uuid"} {
				if _, err := pool.Exec(cleanup, q, a.id); err != nil {
					t.Errorf("test account cleanup failed: %v", err)
				}
			}
		})
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if err := repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: a.id, DeviceID: newHexUUID(t), SessionID: a.session,
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: a.refresh, SessionExpires: time.Now().Add(time.Hour)}); err != nil {
			t.Fatal(err)
		}
		return a
	}
	events := func(principal string) int {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM iam.account_events WHERE principal_id = $1::uuid", principal).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	profile := func(principal string) service.AccountProfile {
		t.Helper()
		p, err := repo.GetProfile(ctx, principal)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}

	owner, other := newAccount(), newAccount()
	renamed := newName()
	now := time.Now()

	// Rejected attempts change nothing and publish nothing.
	before, beforeEvents := profile(owner.id), events(owner.id)
	for label, attempt := range map[string]struct {
		err  error
		want error
	}{
		"stale credential": {repo.ChangeUsername(ctx, owner.id, owner.session, renamed, 2, now), service.ErrStaleCredential},
		"foreign session":  {repo.ChangeUsername(ctx, owner.id, other.session, renamed, 1, now), service.ErrSessionNotActive},
		"taken name":       {repo.ChangeUsername(ctx, owner.id, owner.session, other.name, 1, now), service.ErrUsernameTaken},
	} {
		if !errors.Is(attempt.err, attempt.want) {
			t.Errorf("%s: got %v, want %v", label, attempt.err, attempt.want)
		}
	}
	if after := profile(owner.id); after.Username != before.Username || after.Revision != before.Revision || after.UsernameChangedAt != nil || events(owner.id) != beforeEvents {
		t.Fatalf("rejected rename left state behind: %+v", after)
	}

	if err := repo.ChangeUsername(ctx, owner.id, owner.session, renamed, 1, now); err != nil {
		t.Fatal(err)
	}
	if p := profile(owner.id); p.Username != renamed || p.Revision != before.Revision+1 || p.UsernameChangedAt == nil || events(owner.id) != beforeEvents+1 {
		t.Fatalf("rename: %+v", p)
	}
	if available, err := repo.UsernameAvailable(ctx, owner.name); err != nil || available {
		t.Fatalf("former name offered: %v %v", available, err)
	}
	if _, err := repo.CreatePendingAccount(ctx, owner.name, "test-only-unused-password-hash-aaaaaaaa"); !errors.Is(err, service.ErrUsernameTaken) {
		t.Fatalf("registration took a reserved former name: %v", err)
	}
	if err := repo.ChangeUsername(ctx, other.id, other.session, owner.name, 1, now); !errors.Is(err, service.ErrUsernameTaken) {
		t.Fatalf("another account took a reserved name: %v", err)
	}
	if err := repo.ChangeUsername(ctx, owner.id, owner.session, owner.name, 1, now.Add(time.Hour)); !errors.Is(err, accountpolicy.ErrUsernameCooldown) {
		t.Fatalf("cooldown: %v", err)
	}
	if err := repo.ChangeUsername(ctx, owner.id, owner.session, owner.name, 1, now.Add(accountpolicy.UsernameChangeGap+time.Second)); err != nil {
		t.Fatalf("owner could not reclaim after the cooldown: %v", err)
	}

	// Two accounts racing for one name: exactly one wins.
	first, second, contested := newAccount(), newAccount(), newName()
	results := make([]error, 2)
	var wg sync.WaitGroup
	for i, a := range []account{first, second} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i] = repo.ChangeUsername(ctx, a.id, a.session, contested, 1, now)
		}()
	}
	wg.Wait()
	if !(results[0] == nil && errors.Is(results[1], service.ErrUsernameTaken)) && !(results[1] == nil && errors.Is(results[0], service.ErrUsernameTaken)) {
		t.Fatalf("concurrent claim: %v / %v", results[0], results[1])
	}

	// Logout-all ends access and refresh authorization. Enrollment advanced the generation, so
	// validate against the generation actually stored rather than assuming 1.
	identity := &repository.PgIdentityRepo{Pool: pool}
	var generation int
	if err := pool.QueryRow(ctx, `SELECT device_generation FROM iam.accounts WHERE principal_id = $1::uuid`, other.id).Scan(&generation); err != nil {
		t.Fatal(err)
	}
	device := sessionDevice(ctx, t, pool, other.session)
	if _, err := identity.ValidateSessionState(ctx, other.id, other.session, device, generation); err != nil {
		t.Fatalf("access should be valid before logout-all: %v", err)
	}
	rotatedRefresh := randomHex(32)
	if _, _, err := identity.RotateRefreshToken(ctx, other.refresh, rotatedRefresh, "", "", "", time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("refresh should work before logout-all: %v", err)
	}
	otherEvents := events(other.id)
	if err := repo.RevokeAllSessions(ctx, other.id, other.session); err != nil {
		t.Fatal(err)
	}
	if _, err := identity.ValidateSessionState(ctx, other.id, other.session, device, generation); err == nil {
		t.Fatal("access survived logout-all")
	}
	if _, _, err := identity.RotateRefreshToken(ctx, rotatedRefresh, randomHex(32), "", "", "", time.Now().Add(time.Hour)); err == nil {
		t.Fatal("refresh survived logout-all")
	}
	if events(other.id) != otherEvents+1 {
		t.Fatal("logout-all did not publish exactly one event")
	}
	if err := repo.ChangeUsername(ctx, other.id, other.session, newName(), 1, now); !errors.Is(err, service.ErrSessionNotActive) {
		t.Fatalf("revoked session renamed the account: %v", err)
	}
}

func sessionDevice(ctx context.Context, t *testing.T, pool *pgxpool.Pool, session string) string {
	t.Helper()
	var device string
	if err := pool.QueryRow(ctx, "SELECT device_id::text FROM iam.auth_sessions WHERE id = $1::uuid", session).Scan(&device); err != nil {
		t.Fatal(err)
	}
	return device
}

// A stale caller must not revoke a replacement session created by a newer sign-in.
func TestPostgresLogoutAllRechecksCallerUnderAccountLock(t *testing.T) {
	if os.Getenv("IPV6FTP_ISOLATED_TEST_DATABASE_URL") == "" {
		t.Skip("requires an explicitly configured isolated PostgreSQL target")
	}
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("could not initialize test database pool")
	}
	t.Cleanup(pool.Close)
	repo := New(pool)

	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	principal, err := repo.CreatePendingAccount(ctx, fmt.Sprintf("la_%x", nonce), "test-only-unused-password-hash-aaaaaaaa")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		for _, q := range []string{"DELETE FROM iam.username_reservations WHERE principal_id = $1::uuid", "DELETE FROM iam.principals WHERE id = $1::uuid"} {
			if _, err := pool.Exec(cleanup, q, principal); err != nil {
				t.Errorf("test account cleanup failed: %v", err)
			}
		}
	})
	enroll := func() (session string) {
		t.Helper()
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		var generation int64
		if err := pool.QueryRow(ctx, `SELECT device_generation FROM iam.accounts WHERE principal_id = $1::uuid`, principal).Scan(&generation); err != nil {
			t.Fatal(err)
		}
		refresh := make([]byte, 32)
		if _, err := rand.Read(refresh); err != nil {
			t.Fatal(err)
		}
		session = newHexUUID(t)
		if err := repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: session,
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: generation, ExpectedCredentialVersion: 1,
			RefreshHash: fmt.Sprintf("%x", refresh), SessionExpires: time.Now().Add(time.Hour)}); err != nil {
			t.Fatal(err)
		}
		return session
	}
	revoked := func(session string) bool {
		t.Helper()
		var r bool
		if err := pool.QueryRow(ctx, `SELECT revoked_at IS NOT NULL FROM iam.auth_sessions WHERE id = $1::uuid`, session).Scan(&r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	countEvents := func() int {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM iam.account_events WHERE principal_id = $1::uuid", principal).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	stale := enroll()
	replacement := enroll() // single active phone: the first session is now revoked
	if !revoked(stale) || revoked(replacement) {
		t.Fatal("fixture: replacement enrollment did not supersede the first session")
	}
	events := countEvents()
	if err := repo.RevokeAllSessions(ctx, principal, stale); !errors.Is(err, service.ErrSessionNotActive) {
		t.Fatalf("stale caller returned %v, want ErrSessionNotActive", err)
	}
	if revoked(replacement) || countEvents() != events {
		t.Fatal("stale caller revoked the replacement session or published an event")
	}
	if err := repo.RevokeAllSessions(ctx, principal, newHexUUID(t)); !errors.Is(err, service.ErrSessionNotActive) {
		t.Fatalf("unknown caller returned %v, want ErrSessionNotActive", err)
	}
	if revoked(replacement) {
		t.Fatal("unknown caller revoked the replacement session")
	}
	if err := repo.RevokeAllSessions(ctx, principal, replacement); err != nil {
		t.Fatal(err)
	}
	if !revoked(replacement) {
		t.Fatal("current caller did not revoke its session")
	}
}
