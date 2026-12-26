package accountsec

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/service"
)

func (r *Repo) Activate(ctx context.Context, principalID, sessionID, deviceID string, generation int, operationKey string) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, principalID); err != nil {
			return err
		}
		var valid bool
		err := tx.QueryRow(ctx, `
			SELECT true FROM iam.accounts a
			JOIN iam.devices d ON d.principal_id = a.principal_id
			JOIN iam.auth_sessions s ON s.device_id = d.id
			WHERE a.principal_id = $1::uuid AND a.deletion_deadline IS NULL
			  AND a.device_generation > 0 AND a.device_generation = $4
			  AND d.id = $3::uuid AND d.revoked_at IS NULL
			  AND s.id = $2::uuid AND s.revoked_at IS NULL AND s.expires_at > NOW()
			FOR UPDATE OF d, s`, principalID, sessionID, deviceID, generation).Scan(&valid)
		if errors.Is(err, pgx.ErrNoRows) {
			return service.ErrSessionNotActive
		}
		if err != nil {
			return err
		}
		if !valid {
			return service.ErrSessionNotActive
		}
		if operationKey != "" {
			if _, err := tx.Exec(ctx, `
				DELETE FROM iam.activation_operations WHERE (principal_id, operation_key) IN (
					SELECT principal_id, operation_key FROM iam.activation_operations
					WHERE expires_at <= now() ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
				)`); err != nil {
				return err
			}
			fingerprint := accountpolicy.Fingerprint(principalID, "activation", []byte(sessionID))
			var stored string
			err := tx.QueryRow(ctx, `
				INSERT INTO iam.activation_operations(principal_id, operation_key, fingerprint, expires_at)
				VALUES ($1::uuid, $2, $3, now() + interval '24 hours')
				ON CONFLICT (principal_id, operation_key) DO UPDATE
				SET fingerprint = EXCLUDED.fingerprint, expires_at = EXCLUDED.expires_at
				WHERE iam.activation_operations.expires_at <= now()
				RETURNING fingerprint`, principalID, operationKey, fingerprint).Scan(&stored)
			if errors.Is(err, pgx.ErrNoRows) {
				err = tx.QueryRow(ctx, `SELECT fingerprint FROM iam.activation_operations
					WHERE principal_id = $1::uuid AND operation_key = $2`, principalID, operationKey).Scan(&stored)
				if err != nil {
					return err
				}
				if stored != fingerprint {
					return accountpolicy.ErrOperationConflict
				}
				return nil
			}
			if err != nil {
				return err
			}
		}
		var acked bool
		if err := tx.QueryRow(ctx, `SELECT recovery_ack_at IS NOT NULL FROM iam.accounts WHERE principal_id = $1::uuid`, principalID).Scan(&acked); err != nil {
			return err
		}
		if !acked {
			return service.ErrNotAcknowledged
		}
		result, err := tx.Exec(ctx, `
			UPDATE iam.accounts SET activated_at = NOW(), profile_revision = profile_revision + 1
			 WHERE principal_id = $1::uuid AND activated_at IS NULL`, principalID)
		if err != nil || result.RowsAffected() == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `SELECT iam.record_account_operation($1::uuid, 'activation', $2::uuid)`, principalID, sessionID)
		return err
	})
}

func (r *Repo) Snapshot(ctx context.Context, principalID, sessionID, deviceID string) (service.SnapshotData, error) {
	var d service.SnapshotData
	var valid bool
	err := r.pool.QueryRow(ctx, `
		SELECT a.username, a.profile_revision, a.device_generation, a.deletion_deadline IS NOT NULL, a.activated_at IS NOT NULL,
		       s.expires_at > NOW() AND s.revoked_at IS NULL AND dv.revoked_at IS NULL, dv.noise_static_public_key,
		       COALESCE((SELECT last_sequence FROM iam.account_event_sequences WHERE principal_id = a.principal_id), 0)
		  FROM iam.accounts a
		  JOIN iam.principals pr ON pr.id = a.principal_id
		  JOIN iam.devices dv ON dv.principal_id = a.principal_id AND dv.id = $3::uuid
		  JOIN iam.auth_sessions s ON s.device_id = dv.id AND s.id = $2::uuid
		 WHERE a.principal_id = $1::uuid AND pr.disabled_at IS NULL`, principalID, sessionID, deviceID).
		Scan(&d.Username, &d.Revision, &d.Generation, &d.PendingDeletion, &d.Activated, &valid, &d.DevicePublicKey, &d.EventSequence)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, service.ErrAccountNotFound
	}
	if err != nil {
		return d, err
	}
	if !valid {
		return d, service.ErrSessionNotActive
	}
	return d, nil
}
