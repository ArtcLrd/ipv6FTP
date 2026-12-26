package accountsec

// PostgreSQL implementation of service.EnrollmentRepo against migrations 014–018.
//
// STATUS: written against the migration SQL and statically checked against it
// (schema_test.go). It has NOT been run against a database.

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"ipv6ftp/internal/service"
)

var _ service.EnrollmentRepo = (*Repo)(nil)

func (r *Repo) CreatePendingAccount(ctx context.Context, username, passwordHash string) (string, error) {
	var principalID string
	err := r.withTx(ctx, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO iam.principals DEFAULT VALUES RETURNING id::text`).Scan(&principalID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO iam.accounts(principal_id, username, password_hash, device_generation) VALUES ($1::uuid, $2, $3, 1)`, principalID, username, passwordHash); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO catalog.plan_assignments(principal_id, plan_version_id)
			SELECT $1::uuid, id FROM catalog.plan_versions WHERE code = 'registered_free' ORDER BY revision DESC LIMIT 1`, principalID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `SELECT iam.record_account_operation($1::uuid, 'registration', NULL)`, principalID)
		return err
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == uniqueViolation {
		return "", service.ErrUsernameTaken
	}
	return principalID, err
}

func (r *Repo) FindEnrollmentLogin(ctx context.Context, username string) (string, string, service.EnrollmentBinding, error) {
	var principalID, passwordHash string
	var binding service.EnrollmentBinding
	// Past-deadline accounts awaiting purge are indistinguishable from unknown ones.
	var pending bool
	err := r.pool.QueryRow(ctx, `
		SELECT a.principal_id::text, a.password_hash, a.credential_version, a.device_generation, a.deletion_deadline IS NOT NULL
		FROM iam.accounts a JOIN iam.principals p ON p.id = a.principal_id
		WHERE LOWER(a.username) = LOWER(BTRIM($1)) AND p.disabled_at IS NULL
		  AND (a.deletion_deadline IS NULL OR a.deletion_deadline > clock_timestamp())
	`, username).Scan(&principalID, &passwordHash, &binding.CredentialVersion, &binding.Generation, &pending)
	if errors.Is(err, pgx.ErrNoRows) {
		err = service.ErrAccountNotFound
	} else if err == nil && pending {
		err = service.ErrPendingDeletion
	}
	return principalID, passwordHash, binding, err
}

func (r *Repo) StoreChallenge(ctx context.Context, id string, c service.EnrollmentChallenge, expires time.Time) error {
	principalID := c.PrincipalID
	// Prune a bounded batch during issuance, outside the account transaction.
	// Skipping locked rows lets an in-flight challenge finish independently.
	if _, err := r.pool.Exec(ctx, `
		WITH expired AS (
			SELECT id FROM iam.enrollment_challenges
			WHERE expires_at <= NOW()
			ORDER BY expires_at, id LIMIT 32 FOR UPDATE SKIP LOCKED
		)
		DELETE FROM iam.enrollment_challenges c USING expired WHERE c.id = expired.id`); err != nil {
		return err
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		version, err := lockAccount(ctx, tx, principalID)
		if err != nil {
			return err
		}
		var generation int64
		var pending bool
		if err := tx.QueryRow(ctx, `SELECT device_generation, deletion_deadline IS NOT NULL FROM iam.accounts WHERE principal_id = $1::uuid`,
			principalID).Scan(&generation, &pending); err != nil {
			return err
		}
		if pending {
			return service.ErrPendingDeletion
		}
		if version != c.Binding.CredentialVersion || generation != c.Binding.Generation {
			return service.ErrEnrollRaced
		}
		if _, err := tx.Exec(ctx, `
			UPDATE iam.enrollment_challenges SET consumed_at = NOW()
			 WHERE principal_id = $1::uuid AND consumed_at IS NULL`, principalID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO iam.enrollment_challenges(id, principal_id, nonce, expires_at, credential_version, device_generation, server_key_id, rotation_supported)
			VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)`,
			id, principalID, c.Nonce, expires, c.Binding.CredentialVersion, c.Binding.Generation, c.ServerKeyID, c.RotationSupported)
		return err
	})
}

func (r *Repo) ConsumeChallenge(ctx context.Context, id string, now time.Time) (service.EnrollmentChallenge, error) {
	var c service.EnrollmentChallenge
	err := r.pool.QueryRow(ctx, `
		UPDATE iam.enrollment_challenges SET consumed_at = $2
		 WHERE id = $1::uuid AND consumed_at IS NULL AND expires_at > $2
		  AND server_key_id IS NOT NULL
		RETURNING principal_id::text, nonce, credential_version, device_generation, server_key_id, rotation_supported`, id, now).
		Scan(&c.PrincipalID, &c.Nonce, &c.Binding.CredentialVersion, &c.Binding.Generation, &c.ServerKeyID, &c.RotationSupported)
	if errors.Is(err, pgx.ErrNoRows) {
		return service.EnrollmentChallenge{}, service.ErrChallengeUnusable
	}
	return c, err
}

func (r *Repo) PlanEnrollment(ctx context.Context, principalID string, publicKey []byte) (service.EnrollPlan, error) {
	var p service.EnrollPlan
	err := r.pool.QueryRow(ctx, `
		SELECT a.username, a.device_generation, a.deletion_deadline IS NOT NULL, a.activated_at IS NOT NULL,
		       COALESCE((SELECT d.id::text FROM iam.devices d
		                  WHERE d.noise_static_public_key = $2 AND d.principal_id = a.principal_id AND d.revoked_at IS NULL), '')
		  FROM iam.accounts a
		  JOIN iam.principals pr ON pr.id = a.principal_id
		 WHERE a.principal_id = $1::uuid AND pr.disabled_at IS NULL`, principalID, publicKey).
		Scan(&p.Username, &p.Generation, &p.PendingDeletion, &p.Activated, &p.ExistingDeviceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, service.ErrAccountNotFound
	}
	return p, err
}
