//go:build integration

package accountsec

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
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
func TestPostgresAccountDeletionRequestAndCancel(t *testing.T) {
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
	identity := &repository.PgIdentityRepo{Pool: pool}

	randomHex := func(n int) string {
		t.Helper()
		b := make([]byte, n)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", b)
	}
	const hash = "test-only-unused-password-hash-aaaaaaaa"
	type account struct {
		id, name, device, session, refresh string
		key                                []byte
	}
	enroll := func(a *account, generation int64, version int) error {
		a.session, a.refresh = newHexUUID(t), randomHex(32)
		return repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: a.id, DeviceID: a.device, SessionID: a.session,
			PublicKey: a.key, ExpectedGeneration: generation, ExpectedCredentialVersion: version,
			RefreshHash: a.refresh, SessionExpires: time.Now().Add(time.Hour)})
	}
	newAccount := func() *account {
		t.Helper()
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		a := &account{name: "del_" + randomHex(8), device: newHexUUID(t), key: key.PublicKey().Bytes()}
		a.id, err = repo.CreatePendingAccount(ctx, a.name, hash)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			if _, err := pool.Exec(cleanup, "DELETE FROM iam.principals WHERE id = $1::uuid", a.id); err != nil {
				t.Errorf("test account cleanup failed: %v", err)
			}
		})
		if err := enroll(a, 1, 1); err != nil {
			t.Fatal(err)
		}
		return a
	}
	state := func(a *account) (deadline *time.Time, version int, generation int64) {
		t.Helper()
		if err := pool.QueryRow(ctx, `SELECT deletion_deadline, credential_version, device_generation FROM iam.accounts WHERE principal_id = $1::uuid`, a.id).
			Scan(&deadline, &version, &generation); err != nil {
			t.Fatal(err)
		}
		return deadline, version, generation
	}
	owner, other := newAccount(), newAccount()

	// Stale authorization starts nothing.
	if _, err := repo.RequestDeletion(ctx, owner.id, owner.session, 2); !errors.Is(err, service.ErrStaleCredential) {
		t.Fatalf("stale credential: %v", err)
	}
	if _, err := repo.RequestDeletion(ctx, owner.id, other.session, 1); !errors.Is(err, service.ErrSessionNotActive) {
		t.Fatalf("foreign session: %v", err)
	}
	if deadline, version, _ := state(owner); deadline != nil || version != 1 {
		t.Fatal("rejected request changed the account")
	}

	_, _, generation := state(owner)
	if _, err := identity.ValidateSessionState(ctx, owner.id, owner.session, owner.device, int(generation)); err != nil {
		t.Fatalf("access should be valid before the request: %v", err)
	}
	deadline, err := repo.RequestDeletion(ctx, owner.id, owner.session, 1)
	if err != nil {
		t.Fatal(err)
	}
	if left := time.Until(deadline); left < accountpolicy.DeletionWindow-time.Minute || left > accountpolicy.DeletionWindow+time.Minute {
		t.Fatalf("deadline is %v away", left)
	}
	if _, err := identity.ValidateSessionState(ctx, owner.id, owner.session, owner.device, int(generation)); err == nil {
		t.Fatal("access survived the deletion request")
	}
	if _, _, err := identity.RotateRefreshToken(ctx, owner.refresh, randomHex(32), "", "", "", time.Now().Add(time.Hour)); err == nil {
		t.Fatal("refresh survived the deletion request")
	}
	if _, _, _, err := repo.FindEnrollmentLogin(ctx, owner.name); !errors.Is(err, service.ErrPendingDeletion) {
		t.Fatalf("sign-in lookup while pending: %v", err)
	}
	if _, _, version, err := repo.FindAccountForLogin(ctx, owner.name); err != nil || version != 2 {
		t.Fatalf("cancellation lookup: version %d, %v", version, err)
	}

	// Status is disclosed only for the credential version the password was verified against.
	if got, err := repo.DeletionDeadline(ctx, owner.id, 1); !errors.Is(err, service.ErrStaleCredential) || got != nil {
		t.Fatalf("status for a superseded credential: %v %v", got, err)
	}
	if got, err := repo.DeletionDeadline(ctx, owner.id, 2); err != nil || got == nil || !got.Equal(deadline) {
		t.Fatalf("status for the current credential: %v %v", got, err)
	}

	// Cancellation proven against a superseded password loses; the current one wins once.
	if err := repo.CancelDeletion(ctx, owner.id, 1); !errors.Is(err, service.ErrStaleCredential) {
		t.Fatalf("superseded credential cancelled: %v", err)
	}
	if err := repo.CancelDeletion(ctx, owner.id, 2); err != nil {
		t.Fatal(err)
	}
	if err := repo.CancelDeletion(ctx, owner.id, 2); !errors.Is(err, service.ErrNotPendingDeletion) {
		t.Fatalf("second cancel: %v", err)
	}
	// The same phone signs in again with its existing key; old authorization stays dead.
	_, version, generation := state(owner)
	oldSession := owner.session
	if err := enroll(owner, generation, version); err != nil {
		t.Fatalf("same-phone enrollment after cancel: %v", err)
	}
	if _, err := identity.ValidateSessionState(ctx, owner.id, oldSession, owner.device, int(generation)); err == nil {
		t.Fatal("cancellation revived the old session")
	}

	// A password reset during the window keeps the deletion pending, and the new password cancels it.
	if _, err := repo.RequestDeletion(ctx, other.id, other.session, 1); err != nil {
		t.Fatal(err)
	}
	grant := randomHex(32)
	if err := repo.CreateRecoveryGrant(ctx, other.id, 2, "saved_code", grant, time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := repo.CompleteRecovery(ctx, grant, "replacement-unused-password-hash-bbbbbbbb", []string{randomHex(32)}); err != nil {
		t.Fatalf("recovery while pending: %v", err)
	}
	pending, version, _ := state(other)
	if pending == nil {
		t.Fatal("password reset cancelled the deletion")
	}
	if err := repo.CancelDeletion(ctx, other.id, version); err != nil {
		t.Fatalf("cancel after reset: %v", err)
	}

	// At the deadline neither cancellation nor sign-in disclosure is possible.
	_, version, generation = state(owner)
	if _, err := repo.RequestDeletion(ctx, owner.id, owner.session, version); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE iam.accounts SET deletion_requested_at = NOW() - INTERVAL '8 days', deletion_deadline = NOW() - INTERVAL '1 second' WHERE principal_id = $1::uuid`, owner.id); err != nil {
		t.Fatal(err)
	}
	if err := repo.CancelDeletion(ctx, owner.id, version+1); !errors.Is(err, service.ErrDeletionExpired) {
		t.Fatalf("cancel after the deadline: %v", err)
	}
	if _, _, _, err := repo.FindEnrollmentLogin(ctx, owner.name); !errors.Is(err, service.ErrAccountNotFound) {
		t.Fatalf("expired account disclosed at sign-in: %v", err)
	}
}
