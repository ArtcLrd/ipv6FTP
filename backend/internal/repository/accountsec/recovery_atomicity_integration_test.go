//go:build integration

package accountsec

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
)

// recoveryFixture is the shared setup of TestPostgresAccountRecoveryAtomicity.
type recoveryFixture struct {
	ctx        context.Context
	pool       *pgxpool.Pool
	repo       *Repo
	newHex     func() string
	newAccount func(*testing.T) string
	codes      func(int) []string
	addSession func(*testing.T, string) (string, string)
}

func TestPostgresAccountRecoveryAtomicity(t *testing.T) {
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
	newHex := func() string {
		t.Helper()
		b := make([]byte, 32)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", b)
	}
	newAccount := func(t *testing.T) string {
		t.Helper()
		principal, err := repo.CreatePendingAccount(ctx, fmt.Sprintf("recovery_%s", newHex()[:16]), "test-only-unused-password-hash-aaaaaaaa")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			if _, err := pool.Exec(cleanup, "DELETE FROM iam.principals WHERE id = $1::uuid", principal); err != nil {
				t.Errorf("test account cleanup failed: %v", err)
			}
		})
		return principal
	}
	codes := func(count int) []string {
		out := make([]string, count)
		for i := range out {
			out[i] = newHex()
		}
		return out
	}
	addSession := func(t *testing.T, principal string) (string, string) {
		t.Helper()
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		deviceID, sessionID := newHexUUID(t), newHexUUID(t)
		commit := service.EnrollCommit{PrincipalID: principal, DeviceID: deviceID, SessionID: sessionID,
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour)}
		if err := repo.CommitEnrollment(ctx, commit); err != nil {
			t.Fatal(err)
		}
		return deviceID, sessionID
	}

	f := recoveryFixture{ctx: ctx, pool: pool, repo: repo, newHex: newHex, newAccount: newAccount, codes: codes, addSession: addSession}
	testRecoveryRevokedKeys(t, f)
	testRecoveryRollback(t, f)
	testRecoveryCompletion(t, f)
}

func newHexUUID(t *testing.T) string {
	t.Helper()
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	hex := fmt.Sprintf("%x", b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", hex[:8], hex[8:12], hex[12:16], hex[16:20], hex[20:])
}
