//go:build integration

package accountsec

import (
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/service"
)

func testRecoveryCompletion(t *testing.T, f recoveryFixture) {
	ctx, pool, repo, newHex, newAccount, codes, addSession := f.ctx, f.pool, f.repo, f.newHex, f.newAccount, f.codes, f.addSession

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
