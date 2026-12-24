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

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
)

// Creates and removes its own accounts on an explicitly supplied, migrated,
// disposable PostgreSQL target.
func TestPostgresRecoveryCompletionUsesTimeAfterAccountLock(t *testing.T) {
	if os.Getenv("IPV6FTP_ISOLATED_TEST_DATABASE_URL") == "" {
		t.Skip("requires an explicitly configured isolated PostgreSQL target")
	}
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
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
	codes := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = newHex()
		}
		return out
	}
	newAccount := func(t *testing.T) string {
		t.Helper()
		principal, err := repo.CreatePendingAccount(ctx, "rl_"+newHex()[:16], "test-only-unused-password-hash-aaaaaaaa")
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
	activeVerifiers := func(t *testing.T, principal string) map[string]bool {
		t.Helper()
		got, err := repo.ActiveRecoveryVerifiers(ctx, principal)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for _, v := range got {
			out[v] = true
		}
		return out
	}
	passwordHash := func(t *testing.T, principal string) string {
		t.Helper()
		var h string
		if err := pool.QueryRow(ctx, `SELECT password_hash FROM iam.accounts WHERE principal_id = $1::uuid`, principal).Scan(&h); err != nil {
			t.Fatal(err)
		}
		return h
	}
	// holdLock keeps the account row locked in an open transaction until release is called.
	holdLock := func(t *testing.T, principal string) (pgx.Tx, func()) {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := lockAccount(ctx, tx, principal); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
		return tx, func() {
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	// waiter returns a repository on its own single-connection pool whose backend carries a unique
	// application_name, so the test can wait for that exact backend (not any lock) to be blocked.
	waiter := func(t *testing.T) (*Repo, string) {
		t.Helper()
		cfg, err := pgxpool.ParseConfig(dsn)
		if err != nil {
			t.Fatal("could not parse test database configuration")
		}
		app := "rl_waiter_" + newHex()[:12]
		cfg.ConnConfig.RuntimeParams["application_name"] = app
		cfg.MaxConns = 1
		wp, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			t.Fatal("could not initialize waiter pool")
		}
		t.Cleanup(wp.Close)
		return New(wp), app
	}
	// waitBlocked polls until the backend identified by application_name is waiting on a database lock.
	waitBlocked := func(t *testing.T, app string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			var n int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1 AND wait_event_type = 'Lock'`, app).Scan(&n); err != nil {
				t.Fatal(err)
			}
			if n > 0 {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("waiter backend never blocked on the account lock")
	}
	// rotateCodes performs the same code-set rotation as ReplaceRecoverySet inside the lock holder's
	// transaction, which is the only way a competing regeneration can win the lock ahead of a waiter.
	rotateCodes := func(t *testing.T, tx pgx.Tx, principal string, verifiers []string) {
		t.Helper()
		if _, err := tx.Exec(ctx, `UPDATE iam.recovery_code_sets SET retired_at = clock_timestamp() WHERE principal_id = $1::uuid AND retired_at IS NULL`, principal); err != nil {
			t.Fatal(err)
		}
		var setID string
		// created_at is read after the waiter is blocked, so it is later than the reset transaction's start.
		if err := tx.QueryRow(ctx, `INSERT INTO iam.recovery_code_sets (principal_id, created_at) VALUES ($1::uuid, clock_timestamp()) RETURNING id::text`, principal).Scan(&setID); err != nil {
			t.Fatal(err)
		}
		for _, v := range verifiers {
			if _, err := tx.Exec(ctx, `INSERT INTO iam.recovery_codes (set_id, verifier) VALUES ($1::uuid, decode($2, 'hex'))`, setID, v); err != nil {
				t.Fatal(err)
			}
		}
	}
	// waitDBTime blocks until the database clock has passed the given instant.
	waitDBTime := func(t *testing.T, at time.Time) {
		t.Helper()
		var passed bool
		for i := 0; i < 200; i++ {
			if err := pool.QueryRow(ctx, `SELECT clock_timestamp() > $1`, at).Scan(&passed); err != nil {
				t.Fatal(err)
			}
			if passed {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatal("database clock never passed the expiry")
	}
	// startCompletion runs CompleteRecovery and returns its eventual result.
	startCompletion := func(wr *Repo, grantHash, newPassword string, newCodes []string) <-chan error {
		out := make(chan error, 1)
		go func() { out <- wr.CompleteRecovery(ctx, grantHash, newPassword, newCodes) }()
		return out
	}
	wait := func(t *testing.T, ch <-chan error) error {
		t.Helper()
		select {
		case err := <-ch:
			return err
		case <-time.After(20 * time.Second):
			t.Fatal("completion did not finish after the account lock was released")
			return nil
		}
	}

	t.Run("code regeneration committed before completion does not roll back a valid reset", func(t *testing.T) {
		principal := newAccount(t)
		grantHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReplaceRecoverySet(ctx, principal, 1, codes(2)); err != nil {
			t.Fatal(err)
		}
		resetCodes := codes(accountpolicy.RecoveryCodeCount)
		if err := repo.CompleteRecovery(ctx, grantHash, "test-only-reset-hash-aaaaaaaaaaaa", resetCodes); err != nil {
			t.Fatalf("reset after regeneration failed: %v", err)
		}
		active := activeVerifiers(t, principal)
		if len(active) != len(resetCodes) || !active[resetCodes[0]] {
			t.Fatalf("active set after reset has %d codes", len(active))
		}
	})

	t.Run("regeneration that wins the account lock while completion waits does not roll the reset back", func(t *testing.T) {
		principal := newAccount(t)
		grantHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		holder, release := holdLock(t, principal)
		resetCodes := codes(accountpolicy.RecoveryCodeCount)
		wr, app := waiter(t)
		done := startCompletion(wr, grantHash, "test-only-reset-hash-bbbbbbbbbbbb", resetCodes)
		waitBlocked(t, app) // this completion is queued behind the lock
		competing := codes(2)
		rotateCodes(t, holder, principal, competing)
		release()
		if err := wait(t, done); err != nil {
			t.Fatalf("queued reset failed: %v", err)
		}
		if h := passwordHash(t, principal); h != "test-only-reset-hash-bbbbbbbbbbbb" {
			t.Fatalf("password hash after queued reset = %q", h)
		}
		if active := activeVerifiers(t, principal); len(active) != len(resetCodes) {
			t.Fatalf("active set has %d codes, want the reset's %d", len(active), len(resetCodes))
		}
		if active := activeVerifiers(t, principal); active[competing[0]] {
			t.Fatal("competing rotation's codes remain active after the reset")
		}
	})

	t.Run("regeneration after completion is rejected as stale and keeps the reset", func(t *testing.T) {
		principal := newAccount(t)
		grantHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		resetCodes := codes(accountpolicy.RecoveryCodeCount)
		if err := repo.CompleteRecovery(ctx, grantHash, "test-only-reset-hash-cccccccccccc", resetCodes); err != nil {
			t.Fatal(err)
		}
		if err := repo.ReplaceRecoverySet(ctx, principal, 1, codes(2)); !errors.Is(err, service.ErrStaleCredential) {
			t.Fatalf("regeneration against the pre-reset version returned %v, want ErrStaleCredential", err)
		}
		if active := activeVerifiers(t, principal); len(active) != len(resetCodes) {
			t.Fatalf("reset set was replaced: %d codes active", len(active))
		}
	})

	t.Run("grant that expires while waiting for the account lock is rejected without changes", func(t *testing.T) {
		principal := newAccount(t)
		grantHash := newHex()
		expiresAt := time.Now().Add(1500 * time.Millisecond)
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, expiresAt); err != nil {
			t.Fatal(err)
		}
		_, release := holdLock(t, principal)
		wr, app := waiter(t)
		done := startCompletion(wr, grantHash, "test-only-reset-hash-dddddddddddd", codes(accountpolicy.RecoveryCodeCount))
		waitBlocked(t, app) // the grant was valid on arrival; now wait for it to expire while blocked
		waitDBTime(t, expiresAt)
		release()
		if err := wait(t, done); !errors.Is(err, service.ErrGrantUnusable) {
			t.Fatalf("expired-while-waiting completion returned %v, want ErrGrantUnusable", err)
		}
		if h := passwordHash(t, principal); h != "test-only-unused-password-hash-aaaaaaaa" {
			t.Fatalf("expired grant changed the password hash to %q", h)
		}
		var used bool
		if err := pool.QueryRow(ctx, `SELECT used_at IS NOT NULL FROM iam.recovery_grants WHERE token_hash = decode($1, 'hex')`, grantHash).Scan(&used); err != nil || used {
			t.Fatalf("expired grant was consumed (used=%v, err=%v)", used, err)
		}
	})

	t.Run("preflight is read-only and reports unusable and stale grants", func(t *testing.T) {
		principal := newAccount(t)
		grantHash, expiredHash := newHex(), newHex()
		now := time.Now()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", expiredHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		// Backdate both timestamps together so chk_grant_expiry (expires_at > created_at) still holds.
		if _, err := pool.Exec(ctx, `UPDATE iam.recovery_grants SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 minute' WHERE token_hash = decode($1, 'hex')`, expiredHash); err != nil {
			t.Fatal(err)
		}
		if err := repo.PreflightRecoveryGrant(ctx, grantHash, now); err != nil {
			t.Fatalf("usable grant: %v", err)
		}
		if err := repo.PreflightRecoveryGrant(ctx, expiredHash, now); !errors.Is(err, service.ErrGrantUnusable) {
			t.Fatalf("expired grant: %v", err)
		}
		if err := repo.PreflightRecoveryGrant(ctx, newHex(), now); !errors.Is(err, service.ErrGrantUnusable) {
			t.Fatalf("unknown grant: %v", err)
		}
		var used bool
		if err := pool.QueryRow(ctx, `SELECT used_at IS NOT NULL FROM iam.recovery_grants WHERE token_hash = decode($1, 'hex')`, grantHash).Scan(&used); err != nil || used {
			t.Fatalf("preflight consumed the grant (used=%v, err=%v)", used, err)
		}
		if _, err := pool.Exec(ctx, `UPDATE iam.accounts SET credential_version = credential_version + 1 WHERE principal_id = $1::uuid`, principal); err != nil {
			t.Fatal(err)
		}
		if err := repo.PreflightRecoveryGrant(ctx, grantHash, now); !errors.Is(err, service.ErrStaleCredential) {
			t.Fatalf("stale grant: %v", err)
		}
	})

	t.Run("session that expires while waiting for the account lock is not live after the lock", func(t *testing.T) {
		principal := newAccount(t)
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		sessionID := newHexUUID(t)
		sessionExpires := time.Now().Add(1500 * time.Millisecond)
		if err := repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: sessionID,
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: sessionExpires}); err != nil {
			t.Fatal(err)
		}
		_, release := holdLock(t, principal)
		wr, app := waiter(t)
		done := make(chan error, 1)
		go func() { done <- wr.RevokeAllSessions(ctx, principal, sessionID) }()
		waitBlocked(t, app) // session was live on arrival; wait for it to expire while blocked
		waitDBTime(t, sessionExpires)
		release()
		if err := wait(t, done); !errors.Is(err, service.ErrSessionNotActive) {
			t.Fatalf("RevokeAllSessions with a session expired during the lock wait returned %v, want ErrSessionNotActive", err)
		}
	})

	t.Run("revoked key code requires this device's recovery marker, not timing or account state", func(t *testing.T) {
		newKey := func() []byte {
			key, err := ecdh.X25519().GenerateKey(rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			return key.PublicKey().Bytes()
		}
		state := func(principal string) (int64, int) {
			var generation int64
			var version int
			if err := pool.QueryRow(ctx, `SELECT device_generation, credential_version FROM iam.accounts WHERE principal_id = $1::uuid`, principal).Scan(&generation, &version); err != nil {
				t.Fatal(err)
			}
			return generation, version
		}
		commit := func(principal string, pub []byte) error {
			generation, version := state(principal)
			return repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
				PublicKey: pub, ExpectedGeneration: generation, ExpectedCredentialVersion: version,
				RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour)})
		}
		recover := func(principal string) {
			_, version := state(principal)
			grantHash := newHex()
			if err := repo.CreateRecoveryGrant(ctx, principal, version, "email", grantHash, time.Now().Add(time.Hour)); err != nil {
				t.Fatal(err)
			}
			if err := repo.CompleteRecovery(ctx, grantHash, "test-only-reset-hash-"+newHex()[:12], codes(accountpolicy.RecoveryCodeCount)); err != nil {
				t.Fatal(err)
			}
		}
		generic := func(err error) bool {
			return errors.Is(err, service.ErrDeviceKeyTaken) && !errors.Is(err, service.ErrDeviceKeyRevoked)
		}

		t.Run("recovery reset gives the specific code", func(t *testing.T) {
			principal, key := newAccount(t), newKey()
			if err := commit(principal, key); err != nil {
				t.Fatal(err)
			}
			recover(principal)
			if err := commit(principal, key); !errors.Is(err, service.ErrDeviceKeyRevoked) {
				t.Fatalf("recovery-revoked key returned %v, want ErrDeviceKeyRevoked", err)
			}
		})
		t.Run("ordinary password change before activation gives the generic conflict", func(t *testing.T) {
			principal, key := newAccount(t), newKey()
			if err := commit(principal, key); err != nil {
				t.Fatal(err)
			}
			_, version := state(principal)
			if err := repo.ApplyCredentialChange(ctx, principal, version, "test-only-changed-password-hash-aaaaaaaa", true); err != nil {
				t.Fatal(err)
			}
			if err := commit(principal, key); !generic(err) {
				t.Fatalf("password-change-revoked key returned %v, want generic ErrDeviceKeyTaken", err)
			}
		})
		t.Run("first-time setup with a replaced key gives the generic conflict", func(t *testing.T) {
			principal, key := newAccount(t), newKey()
			if err := commit(principal, key); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE iam.devices SET revoked_at = GREATEST(created_at, clock_timestamp()) WHERE principal_id = $1::uuid`, principal); err != nil {
				t.Fatal(err)
			}
			if err := commit(principal, key); !generic(err) {
				t.Fatalf("unactivated first-time setup returned %v, want generic ErrDeviceKeyTaken", err)
			}
		})
		t.Run("activated account gives the generic conflict even with a marker", func(t *testing.T) {
			principal, key := newAccount(t), newKey()
			if err := commit(principal, key); err != nil {
				t.Fatal(err)
			}
			recover(principal)
			if _, err := pool.Exec(ctx, `UPDATE iam.accounts SET recovery_ack_at = NOW(), activated_at = NOW() WHERE principal_id = $1::uuid`, principal); err != nil {
				t.Fatal(err)
			}
			if err := commit(principal, key); !generic(err) {
				t.Fatalf("activated account returned %v, want generic ErrDeviceKeyTaken", err)
			}
		})
		t.Run("marker is per device: a later non-recovery revocation stays generic", func(t *testing.T) {
			principal, first, second := newAccount(t), newKey(), newKey()
			if err := commit(principal, first); err != nil {
				t.Fatal(err)
			}
			recover(principal)
			if err := commit(principal, second); err != nil {
				t.Fatal(err)
			}
			_, version := state(principal)
			if err := repo.ApplyCredentialChange(ctx, principal, version, "test-only-changed-password-hash-bbbbbbbb", true); err != nil {
				t.Fatal(err)
			}
			if err := commit(principal, second); !generic(err) {
				t.Fatalf("key revoked by a later password change returned %v, want generic ErrDeviceKeyTaken", err)
			}
			if err := commit(principal, first); !errors.Is(err, service.ErrDeviceKeyRevoked) {
				t.Fatalf("recovery-revoked first key returned %v, want ErrDeviceKeyRevoked", err)
			}
		})
	})
}
