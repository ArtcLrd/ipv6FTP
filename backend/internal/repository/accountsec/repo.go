// Package accountsec is the PostgreSQL implementation of service.AccountSecurityRepo
// against the schema from migrations 014 and 016. It lives in its own package
// because it needs service types and service already imports repository.
//
// STATUS: written against the migration SQL and statically checked against it
// (see schema_test.go). It has NOT been run against a database.
package accountsec

import (
	"context"
	"encoding/hex"
	"errors"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/accountpolicy"
	"ipv6ftp/internal/service"
)

// Repo implements service.AccountSecurityRepo.
type Repo struct {
	pool *pgxpool.Pool

	// purgeAfter is the last account the purge attempted; nil starts from the oldest.
	purgeMu    sync.Mutex
	purgeAfter *expiredDeletion
}

var _ service.AccountSecurityRepo = (*Repo)(nil)

func New(pool *pgxpool.Pool) *Repo { return &Repo{pool: pool} }

const uniqueViolation = "23505"

func unhex(s string) ([]byte, error) {
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != 32 {
		return nil, errors.New("verifier must be 32 bytes of hex")
	}
	return b, nil
}

// withTx runs fn in a transaction and always rolls back on error.
func (r *Repo) withTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := r.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// lockAccount serialises concurrent security changes for one account and
// reports ErrAccountNotFound for unknown or disabled principals.
func lockAccount(ctx context.Context, tx pgx.Tx, principalID string) (version int, err error) {
	err = tx.QueryRow(ctx, `
		SELECT a.credential_version
		  FROM iam.accounts a
		  JOIN iam.principals p ON p.id = a.principal_id
		 WHERE a.principal_id = $1::uuid AND p.disabled_at IS NULL
		   FOR UPDATE OF a`, principalID).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, service.ErrAccountNotFound
	}
	return version, err
}

func (r *Repo) GetCredential(ctx context.Context, principalID string) (service.AccountCredential, error) {
	var c service.AccountCredential
	err := r.pool.QueryRow(ctx, `
		SELECT a.password_hash, a.credential_version, a.recovery_ack_at IS NOT NULL
		  FROM iam.accounts a
		  JOIN iam.principals p ON p.id = a.principal_id
		 WHERE a.principal_id = $1::uuid AND p.disabled_at IS NULL`, principalID).
		Scan(&c.PasswordHash, &c.Version, &c.RecoveryAcked)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, service.ErrAccountNotFound
	}
	return c, err
}

func (r *Repo) FindPrincipalByUsername(ctx context.Context, username string) (string, error) {
	var id string
	err := r.pool.QueryRow(ctx, `
		SELECT a.principal_id::text
		  FROM iam.accounts a
		  JOIN iam.principals p ON p.id = a.principal_id
		 WHERE LOWER(a.username) = LOWER($1) AND p.disabled_at IS NULL`, username).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", service.ErrAccountNotFound
	}
	return id, err
}

func (r *Repo) FindPrincipalByVerifiedEmail(ctx context.Context, email string) (string, error) {
	var id string
	err := r.pool.QueryRow(ctx, `
		SELECT e.principal_id::text
		  FROM iam.recovery_emails e
		  JOIN iam.principals p ON p.id = e.principal_id
		 WHERE e.email_canonical = $1 AND p.disabled_at IS NULL`, email).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", service.ErrAccountNotFound
	}
	return id, err
}

func (r *Repo) ReplaceRecoverySet(ctx context.Context, principalID string, expectedVersion int, verifiers []string) error {
	decoded := make([][]byte, len(verifiers))
	for i, v := range verifiers {
		b, err := unhex(v)
		if err != nil {
			return err
		}
		decoded[i] = b
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		version, err := lockAccount(ctx, tx, principalID)
		if err != nil {
			return err
		}
		if version != expectedVersion {
			return service.ErrStaleCredential
		}
		if _, err := tx.Exec(ctx, `
			UPDATE iam.recovery_code_sets SET retired_at = NOW()
			 WHERE principal_id = $1::uuid AND retired_at IS NULL`, principalID); err != nil {
			return err
		}
		var setID string
		if err := tx.QueryRow(ctx, `
			INSERT INTO iam.recovery_code_sets (principal_id) VALUES ($1::uuid) RETURNING id::text`, principalID).Scan(&setID); err != nil {
			return err
		}
		for _, v := range decoded {
			if _, err := tx.Exec(ctx, `INSERT INTO iam.recovery_codes (set_id, verifier) VALUES ($1::uuid, $2)`, setID, v); err != nil {
				return err
			}
		}
		// A new set must be acknowledged again.
		_, err = tx.Exec(ctx, `UPDATE iam.accounts SET recovery_ack_at = NULL WHERE principal_id = $1::uuid`, principalID)
		return err
	})
}

func (r *Repo) AckRecoverySet(ctx context.Context, principalID, verifier string) error {
	decoded, err := unhex(verifier)
	if err != nil {
		return err
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, principalID); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `
		UPDATE iam.accounts a SET recovery_ack_at = COALESCE(a.recovery_ack_at, NOW())
		 WHERE a.principal_id = $1::uuid
		   AND EXISTS (SELECT 1 FROM iam.recovery_code_sets s JOIN iam.recovery_codes c ON c.set_id = s.id
		                WHERE s.principal_id = a.principal_id AND s.retired_at IS NULL
		                  AND c.verifier = $2 AND c.consumed_at IS NULL)`, principalID, decoded)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return service.ErrAccountNotFound
		}
		return nil
	})
}

func (r *Repo) ActiveRecoveryVerifiers(ctx context.Context, principalID string) ([]string, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT encode(c.verifier, 'hex')
		  FROM iam.recovery_codes c
		  JOIN iam.recovery_code_sets s ON s.id = c.set_id
		 WHERE s.principal_id = $1::uuid AND s.retired_at IS NULL AND c.consumed_at IS NULL`, principalID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (r *Repo) ConsumeRecoveryVerifier(ctx context.Context, principalID, verifier string) (bool, error) {
	b, err := unhex(verifier)
	if err != nil {
		return false, err
	}
	tag, err := r.pool.Exec(ctx, `
		UPDATE iam.recovery_codes c SET consumed_at = NOW()
		  FROM iam.recovery_code_sets s
		 WHERE c.set_id = s.id AND s.principal_id = $1::uuid AND s.retired_at IS NULL
		   AND c.verifier = $2 AND c.consumed_at IS NULL`, principalID, b)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}

func (r *Repo) CreateRecoveryGrant(ctx context.Context, principalID string, credentialVersion int, method, tokenHash string, expires time.Time) error {
	b, err := unhex(tokenHash)
	if err != nil {
		return err
	}
	_, err = r.pool.Exec(ctx, `
		INSERT INTO iam.recovery_grants (principal_id, credential_version, method, token_hash, expires_at)
		VALUES ($1::uuid, $2, $3, $4, $5)`, principalID, credentialVersion, method, b, expires)
	return err
}

// CreateRecoveryGrantWithVerifier spends a saved code only if the scoped grant
// can be inserted; transaction rollback preserves the code on any insert error.
func (r *Repo) CreateRecoveryGrantWithVerifier(ctx context.Context, principalID string, credentialVersion int, verifier, tokenHash string, expires time.Time) error {
	code, err := unhex(verifier)
	if err != nil {
		return err
	}
	grant, err := unhex(tokenHash)
	if err != nil {
		return err
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		version, err := lockAccount(ctx, tx, principalID)
		if err != nil {
			return err
		}
		if version != credentialVersion {
			return service.ErrStaleCredential
		}
		tag, err := tx.Exec(ctx, `
			UPDATE iam.recovery_codes c SET consumed_at = NOW()
			  FROM iam.recovery_code_sets s
			 WHERE c.set_id = s.id AND s.principal_id = $1::uuid AND s.retired_at IS NULL
			   AND c.verifier = $2 AND c.consumed_at IS NULL`, principalID, code)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return service.ErrGrantUnusable
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO iam.recovery_grants (principal_id, credential_version, method, token_hash, expires_at)
			VALUES ($1::uuid, $2, 'saved_code', $3, $4)`, principalID, credentialVersion, grant, expires)
		return err
	})
}

func (r *Repo) ConsumeRecoveryGrant(ctx context.Context, tokenHash string, now time.Time) (string, int, error) {
	b, err := unhex(tokenHash)
	if err != nil {
		return "", 0, service.ErrGrantUnusable
	}
	var pid string
	var version int
	err = r.pool.QueryRow(ctx, `
		UPDATE iam.recovery_grants SET used_at = $2
		 WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
		RETURNING principal_id::text, credential_version`, b, now).Scan(&pid, &version)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, service.ErrGrantUnusable
	}
	return pid, version, err
}

func (r *Repo) ApplyCredentialChange(ctx context.Context, principalID string, expectedVersion int, newHash string, revokeDevices bool) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		current, err := lockAccount(ctx, tx, principalID)
		if err != nil {
			return err
		}
		if current != expectedVersion {
			return service.ErrStaleCredential
		}
		return applyCredentialChangeTx(ctx, tx, principalID, newHash, revokeDevices)
	})
}

func applyCredentialChangeTx(ctx context.Context, tx pgx.Tx, principalID, newHash string, revokeDevices bool) error {
	if _, err := tx.Exec(ctx, `
		UPDATE iam.accounts SET password_hash = $2, credential_version = credential_version + 1
		 WHERE principal_id = $1::uuid`, principalID, newHash); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE iam.auth_sessions s
		   SET revoked_at = GREATEST(s.issued_at, clock_timestamp())
		 WHERE s.revoked_at IS NULL
		   AND device_id IN (SELECT id FROM iam.devices WHERE principal_id = $1::uuid)`, principalID); err != nil {
		return err
	}
	if revokeDevices {
		if _, err := tx.Exec(ctx, `
			UPDATE iam.devices d
		   SET revoked_at = GREATEST(d.created_at, clock_timestamp())
		 WHERE d.principal_id = $1::uuid AND d.revoked_at IS NULL`, principalID); err != nil {
			return err
		}
	}
	_, err := tx.Exec(ctx, `
		UPDATE iam.recovery_grants SET revoked_at = clock_timestamp()
		 WHERE principal_id = $1::uuid AND used_at IS NULL AND revoked_at IS NULL`, principalID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `SELECT iam.record_account_operation($1::uuid, 'credentials_changed', NULL), iam.append_account_event($1::uuid, 'credentials_changed', '{}'::jsonb)`, principalID)
	return err
}

// CompleteRecovery consumes the grant, rotates credentials and authorization,
// and replaces recovery codes under the same account-locked transaction.
// Expiry and state timestamps come from the database clock read after the
// account lock is held, so waiting for the lock cannot leave a stale "now".
func (r *Repo) CompleteRecovery(ctx context.Context, tokenHash string, newHash string, verifiers []string) error {
	grant, err := unhex(tokenHash)
	if err != nil {
		return service.ErrGrantUnusable
	}
	decoded := make([][]byte, len(verifiers))
	for i, verifier := range verifiers {
		b, err := unhex(verifier)
		if err != nil {
			return err
		}
		decoded[i] = b
	}
	return r.withTx(ctx, func(tx pgx.Tx) error {
		var principalID string
		var expectedVersion int
		if err := tx.QueryRow(ctx, `
			SELECT principal_id::text, credential_version FROM iam.recovery_grants
			 WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL`, grant).
			Scan(&principalID, &expectedVersion); errors.Is(err, pgx.ErrNoRows) {
			return service.ErrGrantUnusable
		} else if err != nil {
			return err
		}
		current, err := lockAccount(ctx, tx, principalID)
		if err != nil {
			return err
		}
		var now time.Time
		if err := tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&now); err != nil {
			return err
		}
		if current != expectedVersion {
			return service.ErrStaleCredential
		}
		tag, err := tx.Exec(ctx, `
			UPDATE iam.recovery_grants SET used_at = $2
			 WHERE token_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`, grant, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return service.ErrGrantUnusable
		}
		revokedRows, err := tx.Query(ctx, `
			SELECT id::text FROM iam.devices WHERE principal_id = $1::uuid AND revoked_at IS NULL`, principalID)
		if err != nil {
			return err
		}
		var revokedDevices []string
		for revokedRows.Next() {
			var id string
			if err := revokedRows.Scan(&id); err != nil {
				revokedRows.Close()
				return err
			}
			revokedDevices = append(revokedDevices, id)
		}
		revokedRows.Close()
		if err := revokedRows.Err(); err != nil {
			return err
		}
		if err := applyCredentialChangeTx(ctx, tx, principalID, newHash, true); err != nil {
			return err
		}
		// Per-device marker, written with the revocation, lets CommitEnrollment tell a recovery reset
		// from an ordinary credential change without comparing timestamps.
		for _, id := range revokedDevices {
			if _, err := tx.Exec(ctx, `
				INSERT INTO iam.account_audit(principal_id, operation) VALUES ($1::uuid, $2)`,
				principalID, recoveryDeviceMarker(id)); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `
			UPDATE iam.recovery_code_sets SET retired_at = $2
			 WHERE principal_id = $1::uuid AND retired_at IS NULL`, principalID, now); err != nil {
			return err
		}
		var setID string
		if err := tx.QueryRow(ctx, `
			INSERT INTO iam.recovery_code_sets (principal_id) VALUES ($1::uuid) RETURNING id::text`, principalID).Scan(&setID); err != nil {
			return err
		}
		for _, verifier := range decoded {
			if _, err := tx.Exec(ctx, `INSERT INTO iam.recovery_codes (set_id, verifier) VALUES ($1::uuid, $2)`, setID, verifier); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE iam.accounts SET recovery_ack_at = NULL, activated_at = NULL WHERE principal_id = $1::uuid`, principalID)
		return err
	})
}

func (r *Repo) SupersedeAndStoreChallenge(ctx context.Context, c service.Challenge, item service.OutboxItem) (string, error) {
	verifier, err := unhex(c.State.Verifier)
	if err != nil {
		return "", err
	}
	var id string
	err = r.withTx(ctx, func(tx pgx.Tx) error {
		// Serialise issues for one account so the one-active-challenge index cannot race.
		if _, err := lockAccount(ctx, tx, c.PrincipalID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE iam.email_challenges SET superseded_at = NOW()
			 WHERE purpose = $1 AND principal_id = $2::uuid AND address_version = $3
			   AND consumed_at IS NULL AND superseded_at IS NULL`, c.Purpose, c.PrincipalID, c.AddressVersion); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `
			INSERT INTO iam.email_challenges (purpose, principal_id, email_canonical, address_version, verifier, attempts, expires_at)
			VALUES ($1, $2::uuid, $3, $4, $5, $6, $7) RETURNING id::text`,
			c.Purpose, c.PrincipalID, c.Email, c.AddressVersion, verifier, c.State.Attempts, c.State.ExpiresAt).Scan(&id); err != nil {
			return err
		}
		// A bounced or complained-about address gets no mail, but the caller cannot tell.
		_, err := tx.Exec(ctx, `
			INSERT INTO iam.email_outbox (challenge_id, recipient_canonical, template, payload_ciphertext, key_version, expires_at)
			SELECT $1::uuid, $2, $3, $4, $5, $6
			 WHERE NOT EXISTS (SELECT 1 FROM iam.email_suppressions WHERE email_canonical = $2)`,
			id, item.Recipient, item.Template, item.Ciphertext, item.KeyVersion, item.ExpiresAt)
		return err
	})
	return id, err
}

func (r *Repo) RecentChallengeIssues(ctx context.Context, purpose, principalID string, since time.Time) ([]time.Time, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT created_at FROM iam.email_challenges
		 WHERE purpose = $1 AND principal_id = $2::uuid AND created_at >= $3`, purpose, principalID, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []time.Time
	for rows.Next() {
		var t time.Time
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (r *Repo) GetChallenge(ctx context.Context, id string) (service.Challenge, error) {
	var c service.Challenge
	var attempts int16
	err := r.pool.QueryRow(ctx, `
		SELECT id::text, purpose, COALESCE(principal_id::text, ''), email_canonical, address_version,
		       encode(verifier, 'hex'), attempts, expires_at
		  FROM iam.email_challenges
		 WHERE id = $1::uuid AND consumed_at IS NULL AND superseded_at IS NULL`, id).
		Scan(&c.ID, &c.Purpose, &c.PrincipalID, &c.Email, &c.AddressVersion, &c.State.Verifier, &attempts, &c.State.ExpiresAt)
	if err != nil {
		// A malformed id (22P02) is treated the same as a missing row.
		var pgErr *pgconn.PgError
		if errors.Is(err, pgx.ErrNoRows) || (errors.As(err, &pgErr) && pgErr.Code == "22P02") {
			return service.Challenge{}, service.ErrAccountNotFound
		}
		return service.Challenge{}, err
	}
	c.State.Attempts = int(attempts)
	return c, nil
}

func (r *Repo) SaveChallengeState(ctx context.Context, id string, state accountpolicy.EmailChallenge, consumed bool) error {
	_, err := r.pool.Exec(ctx, `
		UPDATE iam.email_challenges
		   SET attempts = $2, consumed_at = CASE WHEN $3 THEN NOW() ELSE consumed_at END
		 WHERE id = $1::uuid AND consumed_at IS NULL`, id, state.Attempts, consumed)
	return err
}

func (r *Repo) AssignVerifiedEmail(ctx context.Context, principalID, email string) error {
	return r.withTx(ctx, func(tx pgx.Tx) error {
		if _, err := lockAccount(ctx, tx, principalID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO iam.recovery_emails (principal_id, email_canonical) VALUES ($1::uuid, $2)
			ON CONFLICT (principal_id) DO UPDATE
			   SET email_canonical = EXCLUDED.email_canonical,
			       address_version = iam.recovery_emails.address_version + 1,
			       verified_at = NOW()`, principalID, email)
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == uniqueViolation {
			return service.ErrEmailTaken
		}
		return err
	})
}

// PreflightRecoveryGrant is a read-only usability check run before expensive
// password hashing. CompleteRecovery remains the authoritative atomic check.
func (r *Repo) PreflightRecoveryGrant(ctx context.Context, tokenHash string, now time.Time) error {
	grant, err := unhex(tokenHash)
	if err != nil {
		return service.ErrGrantUnusable
	}
	var grantVersion, current int
	err = r.pool.QueryRow(ctx, `
		SELECT g.credential_version, a.credential_version
		  FROM iam.recovery_grants g
		  JOIN iam.accounts a ON a.principal_id = g.principal_id
		  JOIN iam.principals p ON p.id = a.principal_id AND p.disabled_at IS NULL
		 WHERE g.token_hash = $1 AND g.used_at IS NULL AND g.revoked_at IS NULL AND g.expires_at > $2`, grant, now).
		Scan(&grantVersion, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return service.ErrGrantUnusable
	}
	if err != nil {
		return err
	}
	if grantVersion != current {
		return service.ErrStaleCredential
	}
	return nil
}
