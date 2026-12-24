//go:build integration

package accountsec

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/accountpolicy"
	appErrors "ipv6ftp/internal/errors"
	"ipv6ftp/internal/repository"
	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
	"ipv6ftp/internal/transport/http/contracts"
)

// This test creates and removes its own accounts on an explicitly supplied,
// migrated, disposable PostgreSQL target.
type integrationFreshAuth struct{}

func (integrationFreshAuth) RequireFreshAuth(context.Context, string, string, string) error {
	return nil
}

func (integrationFreshAuth) FreshAuthVersion(context.Context, string, string, string) (int, error) {
	return 1, nil
}

func TestPostgresRegisteredEnrollment(t *testing.T) {
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("could not initialize test database pool")
	}
	defer pool.Close()
	repo := New(pool)
	commit := func(principal string, generation int64) service.EnrollCommit {
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		random := make([]byte, 32)
		if _, err := rand.Read(random); err != nil {
			t.Fatal(err)
		}
		uuid := func() string {
			var b [16]byte
			if _, err := rand.Read(b[:]); err != nil {
				t.Fatal(err)
			}
			hex := fmt.Sprintf("%x", b)
			return fmt.Sprintf("%s-%s-%s-%s-%s", hex[:8], hex[8:12], hex[12:16], hex[16:20], hex[20:])
		}
		return service.EnrollCommit{PrincipalID: principal, DeviceID: uuid(), SessionID: uuid(),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: generation, ExpectedCredentialVersion: 1,
			RefreshHash: fmt.Sprintf("%x", random), SessionExpires: time.Now().Add(time.Hour)}
	}
	const hash = "test-only-unused-password-hash-aaaaaaaa"
	for _, scenario := range []string{"competing", "password_change", "recovery", "logout", "legacy_cutover"} {
		t.Run(scenario, func(t *testing.T) {
			var nonce [10]byte
			if _, err := rand.Read(nonce[:]); err != nil {
				t.Fatal(err)
			}
			principal, err := repo.CreatePendingAccount(ctx, fmt.Sprintf("it_%x", nonce), hash)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
				defer stop()
				if _, err := pool.Exec(cleanup, "DELETE FROM iam.principals WHERE id = $1::uuid", principal); err != nil {
					t.Error("test account cleanup failed")
				}
			})
			generation := int64(1)
			if scenario == "legacy_cutover" {
				legacyCommit := commit(principal, 0)
				newHash := fmt.Sprintf("%x", sha256.Sum256([]byte(legacyCommit.RefreshHash)))
				testLegacyCutover(ctx, t, pool, legacyCommit, newHash)
				return
			}
			var oldSession string
			if scenario == "logout" {
				initial := commit(principal, generation)
				if err := repo.CommitEnrollment(ctx, initial); err != nil {
					t.Fatal(err)
				}
				oldSession = initial.SessionID
				generation++
			}
			left, right := commit(principal, generation), commit(principal, generation)
			result := make(chan error, 2)
			go func() { result <- repo.CommitEnrollment(ctx, left) }()
			if scenario == "competing" {
				go func() { result <- repo.CommitEnrollment(ctx, right) }()
			} else if scenario == "logout" {
				identity := &repository.PgIdentityRepo{Pool: pool}
				go func() { result <- identity.RevokeSession(ctx, principal, oldSession) }()
			} else {
				go func() { result <- repo.ApplyCredentialChange(ctx, principal, 1, hash, scenario == "recovery") }()
			}
			successes, conflicts := 0, 0
			for i := 0; i < 2; i++ {
				err := <-result
				switch {
				case err == nil:
					successes++
				case errors.Is(err, service.ErrEnrollRaced):
					conflicts++
				default:
					t.Fatal(err)
				}
			}
			var authorized int
			err = pool.QueryRow(ctx, `
				SELECT count(*) FROM iam.auth_sessions s JOIN iam.devices d ON d.id = s.device_id
				WHERE d.principal_id = $1::uuid AND d.revoked_at IS NULL AND s.revoked_at IS NULL
			`, principal).Scan(&authorized)
			if err != nil {
				t.Fatal(err)
			}
			if scenario == "competing" {
				if successes != 1 || conflicts != 1 || authorized != 1 {
					t.Fatalf("competing enrollment produced %d successes, %d conflicts and %d active sessions", successes, conflicts, authorized)
				}
			} else if scenario == "logout" {
				if successes != 2 || authorized != 1 {
					t.Fatalf("logout during replacement produced %d successes and %d active sessions", successes, authorized)
				}
			} else if authorized != 0 {
				t.Fatal("credential change left an authorized session")
			}
			if scenario == "logout" {
				identity := &repository.PgIdentityRepo{Pool: pool}
				if _, err := pool.Exec(ctx, `UPDATE iam.accounts SET recovery_ack_at = now()
					WHERE principal_id = $1::uuid`, principal); err != nil {
					t.Fatal(err)
				}
				for i := 0; i < 2; i++ {
					if err := repo.Activate(ctx, principal, left.SessionID, left.DeviceID, 3, "test-activation"); err != nil {
						t.Fatal(err)
					}
				}
				next := commit(principal, 3)
				if err := repo.CommitEnrollment(ctx, next); err != nil {
					t.Fatal(err)
				}
				if err := repo.Activate(ctx, principal, next.SessionID, next.DeviceID, 4, "test-activation"); !errors.Is(err, accountpolicy.ErrOperationConflict) {
					t.Fatalf("operation key allowed reuse across sessions: %v", err)
				}
				if _, err := pool.Exec(ctx, `UPDATE iam.activation_operations SET expires_at = now() - interval '1 second'
					WHERE principal_id = $1::uuid`, principal); err != nil {
					t.Fatal(err)
				}
				if err := repo.Activate(ctx, principal, next.SessionID, next.DeviceID, 4, "test-activation"); err != nil {
					t.Fatal(err)
				}
				// Enrollment can revoke the old session before logout acquires
				// its lock, so a racing logout may have no event to record.
				if err := identity.RevokeSession(ctx, principal, next.SessionID); err != nil {
					t.Fatal(err)
				}
				if err := identity.RevokeSession(ctx, principal, next.SessionID); err != nil {
					t.Fatal(err)
				}
				var events, outbox int
				err := pool.QueryRow(ctx, `
					SELECT count(*), count(o.audit_id)
					FROM iam.account_audit a LEFT JOIN iam.account_outbox o ON o.audit_id = a.id
					WHERE a.principal_id = $1::uuid AND a.operation = 'session_revoked' AND a.session_id = $2::uuid
				`, principal, next.SessionID).Scan(&events, &outbox)
				if err != nil || events != 1 || outbox != 1 {
					t.Fatalf("first revocation has %d audits and %d outbox entries: %v", events, outbox, err)
				}
				var before, after int64
				if err := pool.QueryRow(ctx, "SELECT profile_revision FROM iam.accounts WHERE principal_id = $1::uuid", principal).Scan(&before); err != nil {
					t.Fatal(err)
				}
				var auditID int64
				rollback := errors.New("test rollback")
				err = repo.withTx(ctx, func(tx pgx.Tx) error {
					if _, err := tx.Exec(ctx, "UPDATE iam.accounts SET profile_revision = profile_revision + 1 WHERE principal_id = $1::uuid", principal); err != nil {
						return err
					}
					if _, err := tx.Exec(ctx, "SELECT iam.record_account_operation($1::uuid, 'test_rollback', NULL)", principal); err != nil {
						return err
					}
					if err := tx.QueryRow(ctx, `
						SELECT a.id FROM iam.account_audit a JOIN iam.account_outbox o ON o.audit_id = a.id
						WHERE a.principal_id = $1::uuid AND a.operation = 'test_rollback'
					`, principal).Scan(&auditID); err != nil {
						return err
					}
					return rollback
				})
				if !errors.Is(err, rollback) {
					t.Fatal(err)
				}
				err = pool.QueryRow(ctx, `
					SELECT profile_revision,
					       (SELECT count(*) FROM iam.account_audit WHERE id = $2),
					       (SELECT count(*) FROM iam.account_outbox WHERE audit_id = $2)
					FROM iam.accounts WHERE principal_id = $1::uuid
				`, principal, auditID).Scan(&after, &events, &outbox)
				if err != nil || after != before || events != 0 || outbox != 0 {
					t.Fatalf("rollback left revision %d (was %d), %d audit records and %d outbox records: %v", after, before, events, outbox, err)
				}
			}
		})
	}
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

	t.Run("revoked device key cannot be re-enrolled or change authorization state", func(t *testing.T) {
		principal := newAccount(t)
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		initial := service.EnrollCommit{
			PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, initial); err != nil {
			t.Fatalf("initial enrollment failed: %v", err)
		}
		// A real recovery reset revokes the device and writes the per-device recovery marker; direct SQL
		// revocation would not, and is covered by the generic-conflict case below.
		recoveryGrant := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", recoveryGrant, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := repo.CompleteRecovery(ctx, recoveryGrant, "test-only-reset-hash-"+newHex()[:12], codes(accountpolicy.RecoveryCodeCount)); err != nil {
			t.Fatal(err)
		}

		type authState struct {
			generation int64
			devices    int
			active     int
			sessions   int
			refresh    int
		}
		readState := func() authState {
			t.Helper()
			var state authState
			err := pool.QueryRow(ctx, `
				SELECT a.device_generation,
				       (SELECT count(*) FROM iam.devices WHERE principal_id = $1::uuid),
				       (SELECT count(*) FROM iam.devices WHERE principal_id = $1::uuid AND revoked_at IS NULL),
				       (SELECT count(*) FROM iam.auth_sessions s JOIN iam.devices d ON d.id = s.device_id WHERE d.principal_id = $1::uuid),
				       (SELECT count(*) FROM iam.refresh_tokens r JOIN iam.auth_sessions s ON s.id = r.auth_session_id
				          JOIN iam.devices d ON d.id = s.device_id WHERE d.principal_id = $1::uuid)
				  FROM iam.accounts a WHERE a.principal_id = $1::uuid`, principal).
				Scan(&state.generation, &state.devices, &state.active, &state.sessions, &state.refresh)
			if err != nil {
				t.Fatal(err)
			}
			return state
		}
		before := readState()
		var credentialVersion int
		if err := pool.QueryRow(ctx, `SELECT credential_version FROM iam.accounts WHERE principal_id = $1::uuid`, principal).Scan(&credentialVersion); err != nil {
			t.Fatal(err)
		}
		attempt := service.EnrollCommit{
			PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: before.generation, ExpectedCredentialVersion: credentialVersion,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, attempt); !errors.Is(err, service.ErrDeviceKeyRevoked) {
			t.Fatalf("same-principal enrollment with a revoked key returned %v, want ErrDeviceKeyRevoked", err)
		}
		after := readState()
		if after != before {
			t.Fatalf("rejected enrollment changed authorization state: before=%+v after=%+v", before, after)
		}
		var attemptedDevice, attemptedSession, attemptedRefresh int
		if err := pool.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM iam.devices WHERE id = $1::uuid),
			       (SELECT count(*) FROM iam.auth_sessions WHERE id = $2::uuid),
			       (SELECT count(*) FROM iam.refresh_tokens WHERE token_hash = decode($3, 'hex'))`,
			attempt.DeviceID, attempt.SessionID, attempt.RefreshHash).
			Scan(&attemptedDevice, &attemptedSession, &attemptedRefresh); err != nil {
			t.Fatal(err)
		}
		if attemptedDevice != 0 || attemptedSession != 0 || attemptedRefresh != 0 {
			t.Fatalf("rejected enrollment persisted device=%d session=%d refresh token=%d", attemptedDevice, attemptedSession, attemptedRefresh)
		}
	})

	t.Run("directly revoked key without a recovery marker returns generic taken conflict", func(t *testing.T) {
		principal := newAccount(t)
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		initial := service.EnrollCommit{
			PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, initial); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE iam.devices
			SET revoked_at = GREATEST(created_at, clock_timestamp())
			WHERE id = $1::uuid AND principal_id = $2::uuid`, initial.DeviceID, principal); err != nil {
			t.Fatal(err)
		}
		var generation int64
		if err := pool.QueryRow(ctx, `SELECT device_generation FROM iam.accounts WHERE principal_id = $1::uuid`, principal).Scan(&generation); err != nil {
			t.Fatal(err)
		}
		attempt := service.EnrollCommit{
			PrincipalID: principal, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: generation, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, attempt); !errors.Is(err, service.ErrDeviceKeyTaken) || errors.Is(err, service.ErrDeviceKeyRevoked) {
			t.Fatalf("directly revoked key returned %v, want generic ErrDeviceKeyTaken", err)
		}
	})

	t.Run("revoked key owned by another principal returns generic taken conflict", func(t *testing.T) {
		owner, contender := newAccount(t), newAccount(t)
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		owned := service.EnrollCommit{
			PrincipalID: owner, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, owned); err != nil {
			t.Fatalf("owner enrollment failed: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE iam.devices
			SET revoked_at = GREATEST(created_at, clock_timestamp())
			WHERE id = $1::uuid AND principal_id = $2::uuid`, owned.DeviceID, owner); err != nil {
			t.Fatal(err)
		}
		attempt := service.EnrollCommit{
			PrincipalID: contender, DeviceID: newHexUUID(t), SessionID: newHexUUID(t),
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 1, ExpectedCredentialVersion: 1,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour),
		}
		if err := repo.CommitEnrollment(ctx, attempt); !errors.Is(err, service.ErrDeviceKeyTaken) || errors.Is(err, service.ErrDeviceKeyRevoked) {
			t.Fatalf("foreign-owner enrollment returned %v, want generic ErrDeviceKeyTaken", err)
		}
	})

	t.Run("saved code remains usable when grant insert rolls back", func(t *testing.T) {
		principal := newAccount(t)
		verifier := newHex()
		if err := repo.ReplaceRecoverySet(ctx, principal, 1, []string{verifier}); err != nil {
			t.Fatal(err)
		}
		duplicateHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", duplicateHash, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := repo.CreateRecoveryGrantWithVerifier(ctx, principal, 1, verifier, duplicateHash, time.Now().Add(time.Hour)); err == nil {
			t.Fatal("duplicate token hash unexpectedly created a grant")
		}
		var consumed bool
		var grants int
		if err := pool.QueryRow(ctx, `
			SELECT c.consumed_at IS NOT NULL,
			       (SELECT count(*) FROM iam.recovery_grants WHERE principal_id = $2::uuid)
			  FROM iam.recovery_codes c
			  JOIN iam.recovery_code_sets s ON s.id = c.set_id
			 WHERE s.principal_id = $2::uuid AND s.retired_at IS NULL AND c.verifier = decode($1, 'hex')`,
			verifier, principal).Scan(&consumed, &grants); err != nil {
			t.Fatal(err)
		}
		if consumed || grants != 1 {
			t.Fatalf("failed grant insert left code consumed=%v and grant count=%d", consumed, grants)
		}
		if err := repo.CreateRecoveryGrantWithVerifier(ctx, principal, 1, verifier, newHex(), time.Now().Add(time.Hour)); err != nil {
			t.Fatalf("saved code was not usable after rollback: %v", err)
		}
	})

	t.Run("completion rotates and revokes account security state atomically", func(t *testing.T) {
		principal := newAccount(t)
		deviceID, sessionID := addSession(t, principal)
		oldCodes := codes(2)
		if err := repo.ReplaceRecoverySet(ctx, principal, 1, oldCodes); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE iam.accounts SET recovery_ack_at = NOW(), activated_at = NOW() WHERE principal_id = $1::uuid`, principal); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		grantHash, otherGrantHash := newHex(), newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "saved_code", otherGrantHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		newCodes := codes(accountpolicy.RecoveryCodeCount)
		newPasswordHash := "test-only-recovered-password-hash-bbbbbbbb"
		if err := repo.CompleteRecovery(ctx, grantHash, newPasswordHash, newCodes); err != nil {
			t.Fatal(err)
		}

		var passwordHash string
		var version int
		var acked, activated bool
		if err := pool.QueryRow(ctx, `SELECT password_hash, credential_version, recovery_ack_at IS NOT NULL, activated_at IS NOT NULL FROM iam.accounts WHERE principal_id = $1::uuid`, principal).
			Scan(&passwordHash, &version, &acked, &activated); err != nil {
			t.Fatal(err)
		}
		if passwordHash != newPasswordHash || version != 2 || acked || activated {
			t.Fatalf("recovery account state = hash %q, version %d, acknowledged %v, activated %v", passwordHash, version, acked, activated)
		}
		var sessions, devices, targetUsed, otherRevoked int
		if err := pool.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM iam.auth_sessions s JOIN iam.devices d ON d.id = s.device_id
			         WHERE d.principal_id = $1::uuid AND s.revoked_at IS NULL),
			       (SELECT count(*) FROM iam.devices WHERE principal_id = $1::uuid AND revoked_at IS NULL),
			       (SELECT count(*) FROM iam.recovery_grants WHERE token_hash = decode($2, 'hex') AND used_at IS NOT NULL),
			       (SELECT count(*) FROM iam.recovery_grants WHERE token_hash = decode($3, 'hex') AND revoked_at IS NOT NULL)`,
			principal, grantHash, otherGrantHash).Scan(&sessions, &devices, &targetUsed, &otherRevoked); err != nil {
			t.Fatal(err)
		}
		if sessions != 0 || devices != 0 || targetUsed != 1 || otherRevoked != 1 {
			t.Fatalf("recovery revocation: active sessions=%d, active devices=%d, target grants used=%d, other grants revoked=%d", sessions, devices, targetUsed, otherRevoked)
		}
		var oldRetired, activeSets, activeCodes int
		if err := pool.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM iam.recovery_code_sets WHERE principal_id = $1::uuid AND retired_at IS NOT NULL),
			       (SELECT count(*) FROM iam.recovery_code_sets WHERE principal_id = $1::uuid AND retired_at IS NULL),
			       (SELECT count(*) FROM iam.recovery_codes c JOIN iam.recovery_code_sets s ON s.id = c.set_id
			         WHERE s.principal_id = $1::uuid AND s.retired_at IS NULL)`, principal).
			Scan(&oldRetired, &activeSets, &activeCodes); err != nil {
			t.Fatal(err)
		}
		if oldRetired != 1 || activeSets != 1 || activeCodes != accountpolicy.RecoveryCodeCount {
			t.Fatalf("recovery code sets: retired=%d active=%d active codes=%d", oldRetired, activeSets, activeCodes)
		}
		var oldSessionRevoked, oldDeviceRevoked int
		if err := pool.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM iam.auth_sessions WHERE id = $1::uuid AND revoked_at IS NOT NULL),
			       (SELECT count(*) FROM iam.devices WHERE id = $2::uuid AND revoked_at IS NOT NULL)`, sessionID, deviceID).
			Scan(&oldSessionRevoked, &oldDeviceRevoked); err != nil {
			t.Fatal(err)
		}
		if oldSessionRevoked != 1 || oldDeviceRevoked != 1 {
			t.Fatalf("prior authorization was not revoked: session=%d device=%d", oldSessionRevoked, oldDeviceRevoked)
		}
		var freshCodeCount int
		if err := pool.QueryRow(ctx, `
			SELECT count(*) FROM iam.recovery_codes c JOIN iam.recovery_code_sets s ON s.id = c.set_id
			 WHERE s.principal_id = $1::uuid AND s.retired_at IS NULL AND c.consumed_at IS NULL`, principal).Scan(&freshCodeCount); err != nil {
			t.Fatal(err)
		}
		if freshCodeCount != accountpolicy.RecoveryCodeCount {
			t.Fatalf("new recovery codes are not all unacknowledged/usable: %d", freshCodeCount)
		}

		// Recovery leaves the replacement set unacknowledged. Enrollment after
		// reset uses the new credential version and current generation.
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		deviceID, sessionID = newHexUUID(t), newHexUUID(t)
		commit := service.EnrollCommit{PrincipalID: principal, DeviceID: deviceID, SessionID: sessionID,
			PublicKey: key.PublicKey().Bytes(), ExpectedGeneration: 2, ExpectedCredentialVersion: 2,
			RefreshHash: newHex(), SessionExpires: time.Now().Add(time.Hour)}
		if err := repo.CommitEnrollment(ctx, commit); err != nil {
			t.Fatalf("post-reset enrollment failed: %v", err)
		}

		if err := repo.Activate(ctx, principal, sessionID, deviceID, 3, "post-reset-activation"); !errors.Is(err, service.ErrNotAcknowledged) {
			t.Fatalf("activation before replacement-set acknowledgement returned %v, want ErrNotAcknowledged", err)
		}
		if err := repo.AckRecoverySet(ctx, principal, newHex()); !errors.Is(err, service.ErrAccountNotFound) {
			t.Fatalf("wrong recovery code acknowledged replacement set: %v", err)
		}
		if err := repo.AckRecoverySet(ctx, principal, oldCodes[0]); !errors.Is(err, service.ErrAccountNotFound) {
			t.Fatalf("retired recovery code acknowledged replacement set: %v", err)
		}
		if err := repo.AckRecoverySet(ctx, principal, newCodes[0]); err != nil {
			t.Fatalf("current recovery code did not acknowledge replacement set: %v", err)
		}

		var setID string
		var codeUnconsumed, replacementAcked bool
		if err := pool.QueryRow(ctx, `
			SELECT s.id::text, c.consumed_at IS NULL, a.recovery_ack_at IS NOT NULL
			  FROM iam.recovery_code_sets s
		  JOIN iam.recovery_codes c ON c.set_id = s.id
		  JOIN iam.accounts a ON a.principal_id = s.principal_id
		 WHERE s.principal_id = $1::uuid AND s.retired_at IS NULL
		   AND c.verifier = decode($2, 'hex')`, principal, newCodes[0]).
			Scan(&setID, &codeUnconsumed, &replacementAcked); err != nil {
			t.Fatal(err)
		}
		if !codeUnconsumed || !replacementAcked {
			t.Fatalf("acknowledgement consumed code or failed to acknowledge set: unconsumed=%v acknowledged=%v", codeUnconsumed, replacementAcked)
		}
		if err := repo.Activate(ctx, principal, sessionID, deviceID, 3, "post-reset-activation"); err != nil {
			t.Fatalf("activation after replacement-set acknowledgement failed: %v", err)
		}
		if err := repo.Activate(ctx, principal, sessionID, deviceID, 3, "post-reset-activation"); err != nil {
			t.Fatalf("repeated activation was not idempotent: %v", err)
		}

		var activeSetID string
		if err := pool.QueryRow(ctx, `SELECT id::text FROM iam.recovery_code_sets
			WHERE principal_id = $1::uuid AND retired_at IS NULL`, principal).Scan(&activeSetID); err != nil {
			t.Fatal(err)
		}
		if activeSetID != setID {
			t.Fatalf("activation replaced acknowledged recovery set %q with %q", setID, activeSetID)
		}
		if err := repo.CreateRecoveryGrantWithVerifier(ctx, principal, 2, newCodes[0], newHex(), time.Now().Add(time.Hour)); err != nil {
			t.Fatalf("acknowledged set code was not usable after activation: %v", err)
		}
	})

	t.Run("failed completion rolls back all security state and can be retried", func(t *testing.T) {
		principal := newAccount(t)
		deviceID, sessionID := addSession(t, principal)
		oldCodes := codes(2)
		if err := repo.ReplaceRecoverySet(ctx, principal, 1, oldCodes); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		grantHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}

		newPasswordHash := "test-only-recovery-retry-password-hash-eeeeeeee"
		duplicateCodes := codes(accountpolicy.RecoveryCodeCount)
		duplicateCodes[1] = duplicateCodes[0]
		if err := repo.CompleteRecovery(ctx, grantHash, newPasswordHash, duplicateCodes); err == nil {
			t.Fatal("duplicate replacement verifiers unexpectedly completed recovery")
		}

		var grantUsed bool
		var passwordHash string
		var credentialVersion int
		var activeSessions, activeDevices, retiredSets, currentSets, currentCodes int
		if err := pool.QueryRow(ctx, `
			SELECT g.used_at IS NOT NULL,
			       a.password_hash, a.credential_version,
			       (SELECT count(*) FROM iam.auth_sessions s JOIN iam.devices d ON d.id = s.device_id
			         WHERE d.principal_id = $1::uuid AND s.revoked_at IS NULL AND d.revoked_at IS NULL),
			       (SELECT count(*) FROM iam.devices WHERE principal_id = $1::uuid AND revoked_at IS NULL),
			       (SELECT count(*) FROM iam.recovery_code_sets WHERE principal_id = $1::uuid AND retired_at IS NOT NULL),
			       (SELECT count(*) FROM iam.recovery_code_sets WHERE principal_id = $1::uuid AND retired_at IS NULL),
			       (SELECT count(*) FROM iam.recovery_codes c JOIN iam.recovery_code_sets s ON s.id = c.set_id
		         WHERE s.principal_id = $1::uuid AND s.retired_at IS NULL AND c.consumed_at IS NULL)
			  FROM iam.recovery_grants g JOIN iam.accounts a ON a.principal_id = g.principal_id
			 WHERE g.principal_id = $1::uuid AND g.token_hash = decode($2, 'hex')`, principal, grantHash).
			Scan(&grantUsed, &passwordHash, &credentialVersion, &activeSessions, &activeDevices,
				&retiredSets, &currentSets, &currentCodes); err != nil {
			t.Fatal(err)
		}
		if grantUsed || passwordHash != "test-only-unused-password-hash-aaaaaaaa" || credentialVersion != 1 ||
			activeSessions != 1 || activeDevices != 1 || retiredSets != 0 || currentSets != 1 || currentCodes != len(oldCodes) {
			t.Fatalf("failed completion changed state: grant used=%v, password hash=%q, version=%d, active sessions=%d, active devices=%d, retired sets=%d, current sets=%d, current codes=%d",
				grantUsed, passwordHash, credentialVersion, activeSessions, activeDevices, retiredSets, currentSets, currentCodes)
		}
		var priorSessionRevoked, priorDeviceRevoked int
		if err := pool.QueryRow(ctx, `
			SELECT (SELECT count(*) FROM iam.auth_sessions WHERE id = $1::uuid AND revoked_at IS NOT NULL),
			       (SELECT count(*) FROM iam.devices WHERE id = $2::uuid AND revoked_at IS NOT NULL)`, sessionID, deviceID).
			Scan(&priorSessionRevoked, &priorDeviceRevoked); err != nil {
			t.Fatal(err)
		}
		if priorSessionRevoked != 0 || priorDeviceRevoked != 0 {
			t.Fatalf("failed completion revoked prior authorization: session=%d device=%d", priorSessionRevoked, priorDeviceRevoked)
		}
		activeVerifiers, err := repo.ActiveRecoveryVerifiers(ctx, principal)
		if err != nil {
			t.Fatal(err)
		}
		if len(activeVerifiers) != len(oldCodes) {
			t.Fatalf("failed completion replaced the old recovery set: got %d verifiers", len(activeVerifiers))
		}
		gotVerifiers := make(map[string]bool, len(activeVerifiers))
		for _, verifier := range activeVerifiers {
			gotVerifiers[verifier] = true
		}
		for _, verifier := range oldCodes {
			if !gotVerifiers[verifier] {
				t.Fatalf("failed completion changed the current recovery set; missing verifier %q", verifier)
			}
		}

		newCodes := codes(accountpolicy.RecoveryCodeCount)
		if err := repo.CompleteRecovery(ctx, grantHash, newPasswordHash, newCodes); err != nil {
			t.Fatalf("valid retry after rollback did not complete: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT password_hash, credential_version FROM iam.accounts WHERE principal_id = $1::uuid`, principal).
			Scan(&passwordHash, &credentialVersion); err != nil {
			t.Fatal(err)
		}
		if passwordHash != newPasswordHash || credentialVersion != 2 {
			t.Fatalf("retry completion left password hash %q and credential version %d", passwordHash, credentialVersion)
		}
	})

	t.Run("concurrent completion has one winner", func(t *testing.T) {
		principal := newAccount(t)
		now := time.Now()
		grantHash := newHex()
		if err := repo.CreateRecoveryGrant(ctx, principal, 1, "email", grantHash, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		newCodes := codes(accountpolicy.RecoveryCodeCount)
		start := make(chan struct{})
		results := make(chan error, 2)
		for i := 0; i < 2; i++ {
			go func() {
				<-start
				results <- repo.CompleteRecovery(ctx, grantHash, "test-only-concurrent-password-hash-cccccccc", newCodes)
			}()
		}
		close(start)
		successes, conflicts := 0, 0
		for i := 0; i < 2; i++ {
			err := <-results
			switch {
			case err == nil:
				successes++
			case errors.Is(err, service.ErrGrantUnusable), errors.Is(err, service.ErrStaleCredential):
				conflicts++
			default:
				t.Fatalf("unexpected concurrent completion error: %v", err)
			}
		}
		if successes != 1 || conflicts != 1 {
			t.Fatalf("concurrent completion produced %d successes and %d conflicts", successes, conflicts)
		}
	})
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

func TestPostgresUsernameAvailabilityAndRegistrationRace(t *testing.T) {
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
	serverKey, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth, err := service.NewAuthV2Service(repo, &repository.PgIdentityRepo{Pool: pool}, service.AuthV2Config{
		Pepper: []byte("integration-test-pepper"), JWTSecret: []byte("integration-test-jwt-secret"), ServerKey: serverKey, KeyID: "integration-test",
	})
	if err != nil {
		t.Fatal(err)
	}
	lifecycle, err := service.NewAccountLifecycleService(repo, integrationFreshAuth{}, true)
	if err != nil {
		t.Fatal(err)
	}
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal(err)
	}
	username := fmt.Sprintf("u1_claim_%x", suffix)
	reserved := fmt.Sprintf("u1_retired_%x", suffix)
	createdPrincipals := make([]string, 0, 1)
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		for _, principal := range createdPrincipals {
			if _, err := pool.Exec(cleanup, "DELETE FROM iam.principals WHERE id = $1::uuid", principal); err != nil {
				t.Errorf("test account cleanup failed: %v", err)
			}
		}
		if _, err := pool.Exec(cleanup, "DELETE FROM iam.username_reservations WHERE canonical = $1 AND kind = 'retired'", reserved); err != nil {
			t.Errorf("test reservation cleanup failed: %v", err)
		}
	})

	if available, err := lifecycle.UsernameAvailable(ctx, username); err != nil || !available {
		t.Fatalf("new username should be available: %v %v", available, err)
	}
	first, err := auth.BeginRegistered(ctx, username, "correct horse battery staple")
	if err != nil || first.SetupGrant == "" {
		t.Fatalf("initial registered begin failed: %v", err)
	}
	principal, _, _, err := repo.FindEnrollmentLogin(ctx, username)
	if err != nil {
		t.Fatal(err)
	}
	createdPrincipals = append(createdPrincipals, principal)

	if available, err := lifecycle.UsernameAvailable(ctx, strings.ToUpper(username)); err != nil || available {
		t.Fatalf("current username should be unavailable after claim: %v %v", available, err)
	}
	resumed, err := auth.ResumeSetup(ctx, username, "correct horse battery staple")
	if err != nil || resumed.SetupGrant == "" {
		t.Fatalf("registered setup did not resume: %v", err)
	}
	if _, err := auth.BeginRegistered(ctx, username, "correct horse battery staple"); err == nil {
		t.Fatal("authoritative registered begin accepted a name claimed after availability check")
	} else {
		var appErr *appErrors.AppError
		if !errors.As(err, &appErr) || appErr.Code != contracts.CodeConflict {
			t.Fatalf("duplicate registered begin did not return conflict: %v", err)
		}
	}

	if _, err := pool.Exec(ctx, "INSERT INTO iam.username_reservations(canonical, kind) VALUES ($1, 'retired')", reserved); err != nil {
		t.Fatal(err)
	}
	if available, err := lifecycle.UsernameAvailable(ctx, reserved); err != nil || available {
		t.Fatalf("retired username should be unavailable: %v %v", available, err)
	}
	if _, err := auth.BeginRegistered(ctx, reserved, "correct horse battery staple"); err == nil {
		t.Fatal("authoritative registered begin accepted a retired username")
	}
}

func testLegacyCutover(ctx context.Context, t *testing.T, pool *pgxpool.Pool, c service.EnrollCommit, newHash string) {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Model a generation-zero session already issued by a legacy replica.
	if _, err := tx.Exec(ctx, "UPDATE iam.accounts SET device_generation = 0 WHERE principal_id = $1::uuid", c.PrincipalID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "INSERT INTO iam.devices(id, principal_id, noise_static_public_key) VALUES ($1::uuid, $2::uuid, $3)", c.DeviceID, c.PrincipalID, c.PublicKey); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "INSERT INTO iam.auth_sessions(id, device_id, expires_at) VALUES ($1::uuid, $2::uuid, $3)", c.SessionID, c.DeviceID, c.SessionExpires); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "INSERT INTO iam.refresh_tokens(token_hash, auth_session_id, expires_at) VALUES (decode($1, 'hex'), $2::uuid, $3)", c.RefreshHash, c.SessionID, c.SessionExpires); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	legacy := &repository.PgIdentityRepo{Pool: pool}
	if err := legacy.ValidateSession(ctx, c.PrincipalID, c.SessionID, c.DeviceID, 1); err != nil {
		t.Fatalf("legacy session rejected before cutover: %v", err)
	}
	_, sessionID, err := legacy.RotateLegacyRefreshToken(ctx, c.RefreshHash, newHash, "", "", "", c.SessionExpires)
	if err != nil {
		t.Fatalf("legacy refresh failed before cutover: %v", err)
	}
	if sessionID != c.SessionID {
		t.Fatalf("legacy refresh returned session ID %q, want %q", sessionID, c.SessionID)
	}
	// Use the rollout statement with a principal filter to protect other fixtures.
	result, err := pool.Exec(ctx, `
		UPDATE iam.auth_sessions s SET revoked_at = now()
		FROM iam.devices d JOIN iam.accounts a ON a.principal_id = d.principal_id
		WHERE s.device_id = d.id AND a.device_generation = 0 AND s.revoked_at IS NULL
		  AND a.principal_id = $1::uuid`, c.PrincipalID)
	if err != nil || result.RowsAffected() != 1 {
		t.Fatalf("expected one retired legacy session: %v", err)
	}
	if err := legacy.ValidateSession(ctx, c.PrincipalID, c.SessionID, c.DeviceID, 1); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("staging accepted retired access session or returned unexpected error: %v", err)
	}
	if _, _, err := legacy.RotateLegacyRefreshToken(ctx, newHash, c.RefreshHash, "", "", "", c.SessionExpires); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("staging accepted retired refresh token or returned unexpected error: %v", err)
	}
}
