//go:build integration

package accountsec

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/repository"
	"ipv6ftp/internal/service"
)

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
