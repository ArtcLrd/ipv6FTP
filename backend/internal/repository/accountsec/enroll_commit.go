package accountsec

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"ipv6ftp/internal/service"
)

func (r *Repo) CommitEnrollment(ctx context.Context, c service.EnrollCommit) error {
	refresh, err := unhex(c.RefreshHash)
	if err != nil {
		return err
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		version, err := lockAccount(ctx, tx, c.PrincipalID)
		if err != nil {
			return err
		}
		var generation int64
		var pending, activated bool
		if err := tx.QueryRow(ctx, `
			SELECT device_generation, deletion_deadline IS NOT NULL, activated_at IS NOT NULL FROM iam.accounts WHERE principal_id = $1::uuid`, c.PrincipalID).
			Scan(&generation, &pending, &activated); err != nil {
			return err
		}
		if pending {
			return service.ErrPendingDeletion
		}
		if generation != c.ExpectedGeneration || version != c.ExpectedCredentialVersion {
			return service.ErrEnrollRaced
		}

		var existingID, existingOwner string
		var revokedAt *time.Time
		err = tx.QueryRow(ctx, `
			SELECT id::text, principal_id::text, revoked_at FROM iam.devices WHERE noise_static_public_key = $1 FOR UPDATE`, c.PublicKey).
			Scan(&existingID, &existingOwner, &revokedAt)
		switch {
		case err == nil:
			if existingOwner != c.PrincipalID {
				return service.ErrDeviceKeyTaken
			}
			if revokedAt != nil {
				// The specific code is limited to the recovery-reset contract. CompleteRecovery writes a
				// per-device marker (recoveryDeviceMarker) in the same transaction that revokes the key, so
				// the match is on this exact device row and needs no timestamp comparison. Ordinary
				// credential changes, replaced phones and first-time setup carry no marker and get the
				// generic conflict, as do accounts that have since been activated.
				if activated {
					return service.ErrDeviceKeyTaken
				}
				var recovered bool
				if err := tx.QueryRow(ctx, `
					SELECT EXISTS (SELECT 1 FROM iam.account_audit au
					                WHERE au.principal_id = $1::uuid AND au.operation = $2)`,
					c.PrincipalID, recoveryDeviceMarker(existingID)).Scan(&recovered); err != nil {
					return err
				}
				if !recovered {
					return service.ErrDeviceKeyTaken
				}
				return service.ErrDeviceKeyRevoked
			}
			if existingID != c.DeviceID {
				return service.ErrEnrollRaced
			}
		case errors.Is(err, pgx.ErrNoRows):
			if _, err := tx.Exec(ctx, `
				INSERT INTO iam.devices(id, principal_id, noise_static_public_key) VALUES ($1::uuid, $2::uuid, $3)`,
				c.DeviceID, c.PrincipalID, c.PublicKey); err != nil {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) && pgErr.Code == uniqueViolation {
					return service.ErrEnrollRaced
				}
				return err
			}
		default:
			return err
		}

		// Single active phone: every earlier session ends and every other device is revoked.
		// Sessions must be revoked before the new one exists.
		if _, err := tx.Exec(ctx, `
			UPDATE iam.auth_sessions s SET revoked_at = COALESCE(s.revoked_at, NOW())
			  FROM iam.devices d WHERE d.id = s.device_id AND d.principal_id = $1::uuid`, c.PrincipalID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE iam.devices SET revoked_at = COALESCE(revoked_at, NOW())
			 WHERE principal_id = $1::uuid AND id <> $2::uuid AND revoked_at IS NULL`, c.PrincipalID, c.DeviceID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO iam.auth_sessions(id, device_id, expires_at) VALUES ($1::uuid, $2::uuid, $3)`,
			c.SessionID, c.DeviceID, c.SessionExpires); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO iam.refresh_tokens(token_hash, auth_session_id, expires_at) VALUES ($1, $2::uuid, $3)`,
			refresh, c.SessionID, c.SessionExpires); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			UPDATE iam.accounts SET device_generation = device_generation + 1, profile_revision = profile_revision + 1
			 WHERE principal_id = $1::uuid`, c.PrincipalID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `SELECT iam.record_account_operation($1::uuid, 'enrollment', $2::uuid)`, c.PrincipalID, c.SessionID)
		return err
	})
}

// recoveryDeviceMarker is the account_audit operation CompleteRecovery records for each phone key it
// revokes. The operation column is free text, so no schema change is needed.
func recoveryDeviceMarker(deviceID string) string {
	return "recovery_device_revoked:" + deviceID
}
