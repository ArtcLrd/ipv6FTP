package accountsec

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"ipv6ftp/internal/accountpolicy"
)

// purgeTimeout bounds each account's transaction so one stuck account cannot starve the rest.
const purgeTimeout = 10 * time.Second

// PurgeExpired permanently deletes up to limit accounts whose deletion deadline has passed, oldest
// first. Each account is purged in its own transaction; failures are joined and do not stop the
// batch. The next call resumes after the last account attempted and wraps at the end, so rows that
// keep failing or stay locked cannot starve newer ones. It returns how many accounts were purged.
func (r *Repo) PurgeExpired(ctx context.Context, limit int) (int, error) {
	r.purgeMu.Lock()
	defer r.purgeMu.Unlock()
	batch, err := r.expiredDeletions(ctx, r.purgeAfter, limit)
	if err == nil && len(batch) == 0 && r.purgeAfter != nil {
		r.purgeAfter = nil
		batch, err = r.expiredDeletions(ctx, nil, limit)
	}
	if err != nil {
		return 0, err
	}
	purged, attempted := 0, 0
	var failures []error
	for i := range batch {
		if ctx.Err() != nil {
			break
		}
		done, err := r.purgeAccount(ctx, batch[i].id)
		r.purgeAfter, attempted = &batch[i], attempted+1
		if err != nil {
			failures = append(failures, fmt.Errorf("purge account %s: %w", batch[i].id, err))
		} else if done {
			purged++
		}
	}
	if attempted == len(batch) && len(batch) < limit {
		r.purgeAfter = nil
	}
	return purged, errors.Join(failures...)
}

type expiredDeletion struct {
	id       string
	deadline time.Time
}

func (r *Repo) expiredDeletions(ctx context.Context, after *expiredDeletion, limit int) ([]expiredDeletion, error) {
	ctx, cancel := context.WithTimeout(ctx, purgeTimeout)
	defer cancel()
	var afterDeadline *time.Time
	var afterID *string
	if after != nil {
		afterDeadline, afterID = &after.deadline, &after.id
	}
	rows, err := r.pool.Query(ctx, `
		SELECT principal_id::text, deletion_deadline FROM iam.accounts
		 WHERE deletion_deadline <= clock_timestamp()
		   AND ($1::timestamptz IS NULL OR (deletion_deadline, principal_id) > ($1::timestamptz, $2::uuid))
		 ORDER BY deletion_deadline, principal_id
		 LIMIT $3`, afterDeadline, afterID, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (expiredDeletion, error) {
		var e expiredDeletion
		err := row.Scan(&e.id, &e.deadline)
		return e, err
	})
}

// purgeAccount reports false when the account was cancelled, already purged or is locked elsewhere.
func (r *Repo) purgeAccount(ctx context.Context, principalID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, purgeTimeout)
	defer cancel()
	done := false
	err := r.withTx(ctx, func(tx pgx.Tx) error {
		var username string
		err := tx.QueryRow(ctx, `
			SELECT LOWER(username) FROM iam.accounts WHERE principal_id = $1::uuid FOR UPDATE SKIP LOCKED`, principalID).Scan(&username)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		// Recheck under the lock: a cancellation may have committed since the batch was read.
		var deadline *time.Time
		var now time.Time
		if err := tx.QueryRow(ctx, `SELECT deletion_deadline, clock_timestamp() FROM iam.accounts WHERE principal_id = $1::uuid`, principalID).Scan(&deadline, &now); err != nil {
			return err
		}
		if deadline == nil || accountpolicy.DeletionCancelable(*deadline, now) {
			return nil
		}
		if err := retireUsernames(ctx, tx, principalID, username); err != nil {
			return err
		}
		if err := eraseAccountData(ctx, tx, principalID); err != nil {
			return err
		}
		done = true
		return nil
	})
	return done && err == nil, err
}

// retireUsernames blocks the current and every former name permanently, with no owner link.
// Lock order matches ChangeUsername: the account first, then the names.
func retireUsernames(ctx context.Context, tx pgx.Tx, principalID, current string) error {
	rows, err := tx.Query(ctx, `SELECT canonical FROM iam.username_reservations WHERE principal_id = $1::uuid`, principalID)
	if err != nil {
		return err
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	if err := lockUsernames(ctx, tx, append(names, current)...); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE iam.username_reservations SET kind = 'retired', principal_id = NULL WHERE principal_id = $1::uuid`, principalID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO iam.username_reservations(canonical, principal_id, kind) VALUES ($1, NULL, 'retired')
		ON CONFLICT (canonical) DO UPDATE SET kind = 'retired', principal_id = NULL`, current)
	return err
}

// The principal row is kept as a pseudonymous placeholder for call records and audit, so nothing
// cascades from it: every table is cleared explicitly, in dependency order. A new account-owned
// table must be added here.
var erasePurgedAccount = []string{
	// Queued notices carry an address but no account link, so match them before the address goes.
	`DELETE FROM iam.email_outbox WHERE challenge_id IS NULL AND recipient_canonical IN
	   (SELECT email_canonical FROM iam.recovery_emails WHERE principal_id = $1::uuid)`,
	`DELETE FROM iam.email_challenges WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.recovery_emails WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.recovery_grants WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.recovery_code_sets WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.account_event_tickets WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.auth_sessions WHERE device_id IN (SELECT id FROM iam.devices WHERE principal_id = $1::uuid)`,
	`DELETE FROM iam.enrollment_challenges WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.activation_operations WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.account_events WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.account_event_sequences WHERE principal_id = $1::uuid`,
	`DELETE FROM catalog.plan_assignments WHERE principal_id = $1::uuid`,
	`DELETE FROM communication.active_calls WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.devices d WHERE d.principal_id = $1::uuid
	   AND NOT EXISTS (SELECT 1 FROM communication.call_participants c WHERE c.device_id = d.id)`,
	// Call history keeps the remaining devices; drop their real keys so a phone can enroll again.
	`UPDATE iam.devices SET revoked_at = COALESCE(revoked_at, GREATEST(clock_timestamp(), created_at)),
	        noise_static_public_key = decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex')
	  WHERE principal_id = $1::uuid`,
	`DELETE FROM iam.accounts WHERE principal_id = $1::uuid`,
	`UPDATE iam.principals SET disabled_at = COALESCE(disabled_at, GREATEST(clock_timestamp(), created_at)) WHERE id = $1::uuid`,
	`SELECT iam.record_account_operation($1::uuid, 'account_purged', NULL)`,
}

func eraseAccountData(ctx context.Context, tx pgx.Tx, principalID string) error {
	for step, statement := range erasePurgedAccount {
		if _, err := tx.Exec(ctx, statement, principalID); err != nil {
			return fmt.Errorf("erase step %d: %w", step+1, err)
		}
	}
	return nil
}
