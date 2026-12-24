//go:build integration

package accountsec

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"ipv6ftp/internal/service"
	"ipv6ftp/internal/testutil"
)

// Creates and removes its own accounts and a temporary trigger on an explicitly supplied,
// migrated, disposable PostgreSQL target. PurgeExpired acts on every expired account there.
func TestPostgresExpiredAccountPurge(t *testing.T) {
	if os.Getenv("IPV6FTP_ISOLATED_TEST_DATABASE_URL") == "" {
		t.Skip("requires an explicitly configured isolated PostgreSQL target")
	}
	dsn := testutil.RequirePostgresDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("could not initialize test database pool")
	}
	t.Cleanup(pool.Close)
	repo := New(pool)

	randomBytes := func(n int) []byte {
		t.Helper()
		b := make([]byte, n)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return b
	}
	randomHex := func(n int) string { return fmt.Sprintf("%x", randomBytes(n)) }
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatalf("%v\n%s", err, query)
		}
	}
	count := func(query string, args ...any) (n int) {
		t.Helper()
		if err := pool.QueryRow(ctx, query, args...).Scan(&n); err != nil {
			t.Fatalf("%v\n%s", err, query)
		}
		return n
	}
	const hash = "test-only-unused-password-hash-aaaaaaaa"
	type account struct {
		id, name, device, session string
		names                     []string
		key                       []byte
	}
	var created []*account
	var calls []string
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 20*time.Second)
		defer stop()
		drop := func(query string, arg any) {
			if _, err := pool.Exec(cleanup, query, arg); err != nil {
				t.Errorf("test cleanup failed: %v", err)
			}
		}
		for _, id := range calls {
			drop(`DELETE FROM communication.call_sessions WHERE id = $1::uuid`, id)
		}
		for _, a := range created {
			drop(`DELETE FROM iam.username_reservations WHERE principal_id = $1::uuid`, a.id)
			drop(`DELETE FROM iam.principals WHERE id = $1::uuid`, a.id)
			for _, name := range a.names {
				drop(`DELETE FROM iam.username_reservations WHERE canonical = $1`, name)
			}
		}
	})
	enroll := func(a *account, key []byte) error {
		var generation int64
		var version int
		if err := pool.QueryRow(ctx, `SELECT device_generation, credential_version FROM iam.accounts WHERE principal_id = $1::uuid`, a.id).Scan(&generation, &version); err != nil {
			return err
		}
		a.session, a.device, a.key = newHexUUID(t), newHexUUID(t), key
		return repo.CommitEnrollment(ctx, service.EnrollCommit{PrincipalID: a.id, DeviceID: a.device, SessionID: a.session,
			PublicKey: key, ExpectedGeneration: generation, ExpectedCredentialVersion: version,
			RefreshHash: randomHex(32), SessionExpires: time.Now().Add(time.Hour)})
	}
	newKey := func() []byte {
		key, err := ecdh.X25519().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		return key.PublicKey().Bytes()
	}
	newAccount := func() *account {
		t.Helper()
		a := &account{name: "pur_" + randomHex(8)}
		a.names = []string{a.name}
		a.id, err = repo.CreatePendingAccount(ctx, a.name, hash)
		if err != nil {
			t.Fatal(err)
		}
		created = append(created, a)
		if err := enroll(a, newKey()); err != nil {
			t.Fatal(err)
		}
		return a
	}
	version := func(a *account) int {
		return count(`SELECT credential_version FROM iam.accounts WHERE principal_id = $1::uuid`, a.id)
	}
	requestDeletion := func(a *account) {
		t.Helper()
		if _, err := repo.RequestDeletion(ctx, a.id, a.session, version(a)); err != nil {
			t.Fatal(err)
		}
	}
	deadlineIn := func(a *account, offset string) {
		t.Helper()
		exec(`UPDATE iam.accounts SET deletion_requested_at = clock_timestamp() - INTERVAL '7 days',
		      deletion_deadline = clock_timestamp() + $2::interval WHERE principal_id = $1::uuid`, a.id, offset)
	}
	exists := func(a *account) bool {
		return count(`SELECT COUNT(*) FROM iam.accounts WHERE principal_id = $1::uuid`, a.id) == 1
	}
	purge := func() int {
		t.Helper()
		n, err := repo.PurgeExpired(ctx, 100)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}

	victim, survivor, waiting := newAccount(), newAccount(), newAccount()

	// The victim has a former name, a row in every account-owned table and a call with the survivor.
	former := victim.name
	victim.name = "pur_" + randomHex(8)
	victim.names = append(victim.names, victim.name)
	if err := repo.ChangeUsername(ctx, victim.id, victim.session, victim.name, version(victim), time.Now()); err != nil {
		t.Fatal(err)
	}
	mail := victim.name + "@example.invalid"
	exec(`INSERT INTO iam.recovery_emails(principal_id, email_canonical) VALUES ($1::uuid, $2)`, victim.id, mail)
	var challenge string
	if err := pool.QueryRow(ctx, `INSERT INTO iam.email_challenges(purpose, principal_id, email_canonical, address_version, verifier, expires_at)
		VALUES ('recover_account', $1::uuid, $2, 1, $3, NOW() + INTERVAL '1 hour') RETURNING id::text`, victim.id, mail, randomBytes(32)).Scan(&challenge); err != nil {
		t.Fatal(err)
	}
	for _, id := range []any{challenge, nil} {
		exec(`INSERT INTO iam.email_outbox(challenge_id, recipient_canonical, template, payload_ciphertext, key_version, expires_at)
		      VALUES ($1::uuid, $2, 'email_removed', '\x00', 1, NOW() + INTERVAL '1 hour')`, id, mail)
	}
	var codeSet string
	if err := pool.QueryRow(ctx, `INSERT INTO iam.recovery_code_sets(principal_id) VALUES ($1::uuid) RETURNING id::text`, victim.id).Scan(&codeSet); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO iam.recovery_codes(set_id, verifier) VALUES ($1::uuid, $2)`, codeSet, randomBytes(32))
	exec(`INSERT INTO iam.enrollment_challenges(principal_id, nonce, expires_at) VALUES ($1::uuid, $2, NOW() + INTERVAL '1 hour')`, victim.id, randomBytes(32))
	exec(`INSERT INTO iam.activation_operations(principal_id, operation_key, fingerprint, expires_at) VALUES ($1::uuid, 'purge-test', 'x', NOW() + INTERVAL '1 hour')`, victim.id)
	exec(`INSERT INTO iam.account_event_tickets(token_hash, principal_id, session_id, device_id, auth_version, expires_at)
	      VALUES ($1, $2::uuid, $3::uuid, $4::uuid, 1, NOW() + INTERVAL '1 hour')`, randomBytes(32), victim.id, victim.session, victim.device)
	spareDevice := newHexUUID(t)
	exec(`INSERT INTO iam.devices(id, principal_id, noise_static_public_key, revoked_at) VALUES ($1::uuid, $2::uuid, $3, NOW())`, spareDevice, victim.id, newKey())
	var call string
	if err := pool.QueryRow(ctx, `INSERT INTO communication.call_sessions(creator_principal_id) VALUES ($1::uuid) RETURNING id::text`, victim.id).Scan(&call); err != nil {
		t.Fatal(err)
	}
	calls = append(calls, call)
	for _, a := range []*account{victim, survivor} {
		exec(`INSERT INTO communication.call_participants(call_session_id, principal_id, device_id, call_policy_id)
		      SELECT $1::uuid, $2::uuid, $3::uuid, id FROM catalog.call_policies LIMIT 1`, call, a.id, a.device)
		exec(`INSERT INTO communication.active_calls(principal_id, call_session_id) VALUES ($1::uuid, $2::uuid)`, a.id, call)
	}

	requestDeletion(victim)
	if err := repo.CreateRecoveryGrant(ctx, victim.id, version(victim), "saved_code", randomHex(32), time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	requestDeletion(waiting)

	owned := []string{
		`iam.accounts WHERE principal_id`, `iam.recovery_emails WHERE principal_id`, `iam.email_challenges WHERE principal_id`,
		`iam.recovery_grants WHERE principal_id`, `iam.recovery_code_sets WHERE principal_id`, `iam.account_event_tickets WHERE principal_id`,
		`iam.enrollment_challenges WHERE principal_id`, `iam.activation_operations WHERE principal_id`, `iam.account_events WHERE principal_id`,
		`iam.account_event_sequences WHERE principal_id`, `catalog.plan_assignments WHERE principal_id`, `communication.active_calls WHERE principal_id`,
		`iam.username_reservations WHERE principal_id`,
	}
	for _, table := range owned {
		if count(`SELECT COUNT(*) FROM `+table+` = $1::uuid`, victim.id) == 0 {
			t.Fatalf("fixture has no row in %s", table)
		}
	}

	// Before the deadline nothing is purged, including through the per-account path.
	if n := purge(); n != 0 || !exists(victim) || !exists(waiting) {
		t.Fatalf("purged before the deadline: %d", n)
	}
	if done, err := repo.purgeAccount(ctx, waiting.id); err != nil || done {
		t.Fatalf("recheck under the lock: %v %v", done, err)
	}

	// A failure rolls one account back completely and does not block another.
	blocked := newAccount()
	requestDeletion(blocked)
	deadlineIn(victim, "-1 second")
	deadlineIn(blocked, "-1 minute")
	trigger := "purge_test_" + randomHex(6)
	exec(fmt.Sprintf(`CREATE FUNCTION public.%s() RETURNS trigger LANGUAGE plpgsql AS
		$f$ BEGIN IF OLD.principal_id = '%s'::uuid THEN RAISE EXCEPTION 'injected purge failure'; END IF; RETURN OLD; END $f$`, trigger, blocked.id))
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		if _, err := pool.Exec(cleanup, fmt.Sprintf(`DROP FUNCTION IF EXISTS public.%s() CASCADE`, trigger)); err != nil {
			t.Errorf("trigger cleanup failed: %v", err)
		}
	})
	exec(fmt.Sprintf(`CREATE TRIGGER %s BEFORE DELETE ON iam.accounts FOR EACH ROW EXECUTE FUNCTION public.%s()`, trigger, trigger))
	if n, err := repo.PurgeExpired(ctx, 100); err == nil || n != 1 {
		t.Fatalf("batch with one failure: %d %v", n, err)
	}
	if !exists(blocked) || count(`SELECT COUNT(*) FROM iam.devices WHERE principal_id = $1::uuid`, blocked.id) != 1 ||
		count(`SELECT COUNT(*) FROM iam.username_reservations WHERE canonical = $1`, blocked.name) != 0 ||
		count(`SELECT COUNT(*) FROM iam.principals WHERE id = $1::uuid AND disabled_at IS NULL`, blocked.id) != 1 {
		t.Fatal("failed purge left partial changes")
	}
	exec(fmt.Sprintf(`DROP TRIGGER %s ON iam.accounts`, trigger))
	if n := purge(); n != 1 || exists(blocked) {
		t.Fatalf("retry after failure: %d", n)
	}
	if n := purge(); n != 0 {
		t.Fatalf("second run purged %d", n)
	}

	// Nothing personal remains; the placeholder, audit and call records do.
	for _, table := range owned {
		if count(`SELECT COUNT(*) FROM `+table+` = $1::uuid`, victim.id) != 0 {
			t.Errorf("rows left in %s", table)
		}
	}
	for name, query := range map[string]string{
		"outbox":         `SELECT COUNT(*) FROM iam.email_outbox WHERE recipient_canonical = $1`,
		"challenge mail": `SELECT COUNT(*) FROM iam.email_challenges WHERE email_canonical = $1`,
	} {
		if count(query, mail) != 0 {
			t.Errorf("%s kept the address", name)
		}
	}
	if count(`SELECT COUNT(*) FROM iam.recovery_codes WHERE set_id = $1::uuid`, codeSet) != 0 ||
		count(`SELECT COUNT(*) FROM iam.auth_sessions WHERE id = $1::uuid`, victim.session) != 0 ||
		count(`SELECT COUNT(*) FROM iam.devices WHERE id = $1::uuid`, spareDevice) != 0 {
		t.Error("recovery codes, sessions or an unused device survived")
	}
	if count(`SELECT COUNT(*) FROM iam.principals WHERE id = $1::uuid AND disabled_at IS NOT NULL`, victim.id) != 1 {
		t.Error("placeholder principal missing")
	}
	if count(`SELECT COUNT(*) FROM iam.account_audit WHERE principal_id = $1::uuid AND operation = 'account_purged'`, victim.id) != 1 {
		t.Error("purge was not audited once")
	}
	if count(`SELECT COUNT(*) FROM communication.call_participants WHERE call_session_id = $1::uuid`, call) != 2 || !exists(survivor) ||
		count(`SELECT COUNT(*) FROM communication.active_calls WHERE principal_id = $1::uuid`, survivor.id) != 1 {
		t.Error("another account's records changed")
	}
	var kept []byte
	if err := pool.QueryRow(ctx, `SELECT noise_static_public_key FROM iam.devices WHERE id = $1::uuid AND revoked_at IS NOT NULL`, victim.device).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(kept, victim.key) {
		t.Error("referenced device kept its real key")
	}
	if err := repo.CancelDeletion(ctx, victim.id, 1); !errors.Is(err, service.ErrAccountNotFound) {
		t.Errorf("cancel after purge: %v", err)
	}

	// Both names are retired for signup and rename.
	for _, name := range []string{former, victim.name} {
		if available, err := repo.UsernameAvailable(ctx, name); err != nil || available {
			t.Errorf("retired name reported available: %v %v", available, err)
		}
		if _, err := repo.CreatePendingAccount(ctx, name, hash); !errors.Is(err, service.ErrUsernameTaken) {
			t.Errorf("signup with a retired name: %v", err)
		}
		if err := repo.ChangeUsername(ctx, survivor.id, survivor.session, name, version(survivor), time.Now()); !errors.Is(err, service.ErrUsernameTaken) {
			t.Errorf("rename to a retired name: %v", err)
		}
	}

	// The same phone key can register a new account.
	successor := newAccount()
	if err := enroll(successor, victim.key); err != nil {
		t.Errorf("phone key was not freed: %v", err)
	}

	// An account locked by another transaction is skipped, then purged once released.
	deadlineIn(waiting, "-1 second")
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := lockAccount(ctx, tx, waiting.id); err != nil {
		t.Fatal(err)
	}
	if n := purge(); n != 0 {
		t.Fatalf("purged a locked account: %d", n)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if n := purge(); n != 1 || exists(waiting) {
		t.Fatalf("released account: %d", n)
	}

	// Stuck rows at the front of the queue do not starve newer ones beyond one batch.
	first, second, third := newAccount(), newAccount(), newAccount()
	for offset, a := range map[string]*account{"-3 minutes": first, "-2 minutes": second, "-1 minute": third} {
		requestDeletion(a)
		deadlineIn(a, offset)
	}
	hold, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = hold.Rollback(ctx) }()
	for _, a := range []*account{first, second} {
		if _, err := lockAccount(ctx, hold, a.id); err != nil {
			t.Fatal(err)
		}
	}
	batch := func(want int) {
		t.Helper()
		if n, err := repo.PurgeExpired(ctx, 2); err != nil || n != want {
			t.Fatalf("small batch purged %d, want %d: %v", n, want, err)
		}
	}
	batch(0)
	batch(1)
	if exists(third) {
		t.Fatal("newer account starved behind a full batch of locked rows")
	}
	if err := hold.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	batch(2)

	// Cancellation racing the purge at the deadline: never both.
	for i := range 8 {
		racer := newAccount()
		requestDeletion(racer)
		v := version(racer)
		deadlineIn(racer, "150 milliseconds")
		time.Sleep(time.Duration(125+i*7) * time.Millisecond)
		var cancelErr, purgeErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); cancelErr = repo.CancelDeletion(ctx, racer.id, v) }()
		go func() { defer wg.Done(); _, purgeErr = repo.PurgeExpired(ctx, 100) }()
		wg.Wait()
		if purgeErr != nil {
			t.Fatal(purgeErr)
		}
		if cancelErr == nil {
			if !exists(racer) {
				t.Fatal("a cancelled account was purged")
			}
			continue
		}
		if !errors.Is(cancelErr, service.ErrDeletionExpired) && !errors.Is(cancelErr, service.ErrAccountNotFound) {
			t.Fatalf("losing cancel: %v", cancelErr)
		}
		// The purge may have skipped the row while cancel held it; the next tick takes it.
		purge()
		if exists(racer) {
			t.Fatal("expired account survived the next run")
		}
	}
}
