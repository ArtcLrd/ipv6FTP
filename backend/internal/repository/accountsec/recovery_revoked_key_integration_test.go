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

func testRecoveryRevokedKeys(t *testing.T, f recoveryFixture) {
	ctx, pool, repo, newHex, newAccount, codes := f.ctx, f.pool, f.repo, f.newHex, f.newAccount, f.codes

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
}
