//go:build integration

package accountsec

import (
	"testing"
	"time"

	"ipv6ftp/internal/accountpolicy"
)

func testRecoveryRollback(t *testing.T, f recoveryFixture) {
	ctx, pool, repo, newHex, newAccount, codes, addSession := f.ctx, f.pool, f.repo, f.newHex, f.newAccount, f.codes, f.addSession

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
}
