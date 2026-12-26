# User-management implementation evidence

## U4 deletion request and cancel checkpoint (2026-12-24): source and mocks

Go tests for the internal packages passed, the integration-tagged packages vet, the Expo typecheck passed and Jest passed (29 suites / 406 tests). The disposable Docker harness (project `ipv6ftp-it-40ff7acb6af76fe7`) passed all nine selected Critical/High tests (`selected=9 passed=9`), including `TestPostgresAccountDeletionRequestAndCancel`; its containers, network and volumes were removed. No shared database was used. No Android run. Purge and username retirement are not implemented.

## U1 registered entry checkpoint — source and mocks only

Expo source now has separate explicit registered sign-in and signup paths. Login performs no username-availability probe or automatic signup routing, so existing historical names are not screened by the new-account grammar. Signup exposes a manual advisory check through the existing public `GET /api/v2/usernames/availability`, parses only `{available: boolean}`, ignores/aborts stale checks after username edits, and leaves registration submit authoritative. Pre-finish cancellation aborts local enrollment work and returns to sign-in with resume guidance because registered-begin may already have committed. Once finish dispatches, entry/back navigation is blocked while a 20-second bounded result is pending; timeout/lost outcome is treated as uncertain, fenced from late activation, and reconciled through password sign-in.

The modified Expo page/auth tests cover explicit entry and historical-name sign-in, advisory success/failure and stale response behavior, submit-time name conflict, pre-finish cancellation, post-finish navigation lock/deadline guidance, and enrollment proof cleanup/late-result fencing. Existing Go handler tests cover the public GET contract with fakes. `TestPostgresUsernameAvailabilityAndRegistrationRace` is prepared to verify the authoritative concurrent-claim behavior against explicitly configured isolated PostgreSQL, but has not been run. No U1 installed-app Android acceptance has been recorded; mocked/source tests do not establish native proof behavior, process interruption, durable storage, or end-to-end server acceptance. Tests were not run for this documentation-only update.

## Disposable integration rerun (2026-12-21)

The approved Docker harness replayed migrations 001–020 in fresh project `ipv6ftp-it-3acc5fc440152cd8` and passed all eight selected Critical/High tests (`selected=8 passed=8`). This includes recovery atomicity and post-lock timing, revoked-device classification, profile/session lifecycle, and logout-all caller revalidation under the account lock. The initial run exposed three invalid fixture inputs in the post-lock test (initial enrollment generation and two undersized hash placeholders); only test inputs were corrected before the clean rerun. Exact-project container, network, and volume checks were empty after teardown. No shared or production database was used. In the operator's targeted physical Android rerun, Back did not dismiss recovery during reset or before saving the replacement codes; **Go to sign in** worked. Same-phone enrollment followed finish `409` → fresh challenge `200` → finish `200`; setup was still usable about 70 seconds later. Acknowledgement and activation each returned `204`, bootstrap returned `200`, and the operator reports reaching Call. This covers the retry deadline and Back guards in the tested journey. The operator subsequently reported the current native `module-tests` run passed all 9 connected tests on OnePlus A6010 (Android 11), `BUILD SUCCESSFUL in 5m 22s`. The SDK XML version and Gradle deprecation warnings did not block the run. The separate pre-marker fallback and previously documented blocked/deferred cases remain unverified.

## U3 profile and session checkpoint (2026-12-20): source and mocks

Expo gains Change username and Session screens over the existing V2 routes; rename now rechecks session and credential version inside its transaction. The full Expo suite passed (26 suites / 380 tests) with typecheck, after updating a `RecoveryCodesPage` test matcher left stale by the U2 whole-set text block. Go service, HTTP and contract tests passed; the tagged repository package compiles and vets. At that checkpoint, `TestPostgresProfileAndSessionLifecycle` was registered High but had not run; it passed in the disposable rerun above. No Android run was performed at that checkpoint.

The U2 setup-resume signal (sign-in page after backgrounding) was not reproduced: a setup-session restore with an expired access token stays in `setup` through the real client and refresh interceptor. The operator's follow-up phone run returned to restricted setup after about 30 seconds in another app, but the log excerpt did not establish that enrollment took the replacement retry path. Temporary `[AuthDebug]` logging was removed after the diagnostic run.

## U2A saved-code recovery checkpoint — source and focused mocks

The Expo recovery flow fences late responses after restart or unmount and suppresses duplicate submissions. It classifies potentially dispatched proof/reset requests with uncertain outcomes, clears one-time context and directs the user to restart with another unused code or reconcile by password sign-in. Reset success presents replacement codes and routes to sign-in without creating a session. After password sign-in and fresh enrollment, setup accepts one code from that recovery-issued set to acknowledge it without regenerating; password-gated regeneration is available as an explicit lost-code fallback. Activation retry after a successful acknowledgement does not repeat acknowledgement. Sign-out clears setup-held codes/passwords, and uncertain reset completion clears password fields. The Expo recovery screen hides the email entry while delivery is deferred; backend routes are unchanged. Codes, grants, identifiers and passwords remain in memory only. The Go service issues authenticated opaque recovery IDs with uniform-length claims for UUID-shaped known/unknown principals; saved-code consumption/grant issuance and grant consumption/credential-version change/session-device-grant revocation/code replacement are transactional.

Focused Expo verification passed: 5 suites, 50 tests covering account API/recovery, recovery setup, recovery screen, password change and recovery-code management; `npm run typecheck` passed. Focused Go recovery service and handler tests passed. `GOTOOLCHAIN=local go test -tags=integration ./internal/repository/accountsec -run '^$'` compile-checked the opt-in PostgreSQL package; `gofmt -d` reported no changes. On 2026-12-03, the disposable Docker integration harness applied the ordered migrations to a fresh PostgreSQL container, selected all 5 Critical/High tests, and passed all 5 (`selected=5 passed=5`), including `TestPostgresAccountRecoveryAtomicity` and its proof/completion rollback, rotation/revocation/concurrency, and post-reset acknowledgement cases. Compose cleanup removed the project resources; exact-label container/network/volume checks found no leftovers. This was a fresh disposable fixture only, not a shared or production database. On 2026-12-05, the operator ran `sh scripts/android-device.sh module-tests`; all 9 connected Android instrumentation tests passed on a OnePlus A6010 running Android 11 (`BUILD SUCCESSFUL`). Gradle warned that `sdk.dir` in `local.properties` points to a missing directory, but the test run completed. In the operator-reported recovery journey against a disposable API, logs showed recovery begin/prove/complete and password resume succeeded; same-phone enrollment finish returned 409, then a fresh challenge and enrollment finish succeeded. Acknowledgement using retired Set A returned 409; subsequent Set B acknowledgement and activation returned 204, bootstrap returned 200, and an event ticket was issued. The operator reports that only the unused Set B code succeeded. The operator reports that the retired Set A attempt displayed an error; after minimizing the app and switching to another app to copy Set B, returning showed the sign-in page and required sign-in again. Logs show no bootstrap between the Set A acknowledgement 409 and the next explicit setup-resume/enrollment sequence. This signals a setup foreground/restart-resumption issue, but the cause is not confirmed. Source `reconcileSession()` does not reconcile the `setup` state on foreground; that omission alone does not explain why sign-in appeared. Treat setup resumption as pending/unisolated. App build, exact API level, migration version, and disposable Compose project identifier were not supplied. Android instrumentation is now complete; recovery lost-response/regeneration, reuse of the acknowledged Set B code for proof, password-change/code-management, and deferred U1 device scenarios remain pending. The installed Expo/Jest runtime emits the existing warning that `EXPO_OS` is not defined during tests. Independent audit identified a medium issue in deferred email proof: concurrent valid email proofs may issue multiple grants because challenge consumption/grant creation are non-atomic and affected-row/error handling is ignored. This remains a U2B blocker; email recovery is not verified. U1 acceptance remains incomplete and its deferred Android checks must be batched with U2A acceptance.

Feature 6 mocked checks cover an inaccessible retained-profile record and a sign-in that begins while removal reads that record. The installed-app shared-phone handoff remains pending. No Android device or `adb` was available on the current PATH during this check.

Feature 7: Go service, router, handler and bootstrap suites pass without database integration. Expo typechecking and the focused event-consumer tests pass, including duplicate delivery, gaps, an event arriving during an older snapshot, reconnect bounds and a late event after logout. Opt-in PostgreSQL tests for event isolation and rollback and for ticket replay, recipient isolation through the stream and cursor expiry are prepared but not run. Concurrent event production, retention cleanup, load and installed-device reconnect behavior also need execution against authorized targets. No database migration was run.

The full Expo Jest run passes: 22 suites and 296 tests. The existing `LoginPage` profile-removal retry test uses a 20-second timeout because its asynchronous screen rendering exceeded Jest's default five seconds in this environment. The account-security repository's static schema checks include migration 019 and pass with database integration disabled.

Feature 5 mocked tests cover typed bootstrap upgrade guidance and resumption from restricted, pending-deletion, and quota-gated states. Feature 7 source now populates the bootstrap event cursor. Deletion deadline belongs to Feature 13, and eligibility, reset, and reminders to Feature 14.

Feature 6 retains a profile record across logout and checks the challenge principal before native proof. Android shared-phone handoff and process interruption require device evidence.

Migration 018, enrollment fencing, device-key fingerprint comparison, local profile removal, rotation, and account transaction records are present in source. The migration and cutover SQL await review and execution. Android interoperability, process death, backup behavior, and PostgreSQL race and failure scenarios still require target verification.

Features 1–4 reconcile registered sessions through authenticated bootstrap on startup, foreground return, and network reconnection. Feature 7 adds transactional account events, an authorized snapshot cursor and a ticketed recipient stream in source. Mocked checks cover duplicate and gap handling and late events after logout. PostgreSQL recipient isolation, rollback, retention, reconnect bursts and actual device delivery remain unverified; migrations 019 and 020 are prepared only.

Feature 5 edge-case checks cover repeated stale snapshots through foreground recovery, an activation followed by a mismatched binding, sign-out from guarded states, and credential-cleanup failure. These use mocked Expo storage and transport. Database and device execution remain separate evidence.

## Registered foundations acceptance scenarios

Use a development build and a separately authorized isolated PostgreSQL target. Record the build, Android API level, migration versions, and observed result for each case.

Expo typechecking and 231 Jest tests passed, including real Axios request-interceptor coverage for the bootstrap fingerprint opt-in during setup and restore. The Go account-security repository, service, and HTTP suites passed with database integration disabled.

The opt-in Go test uses `IPV6FTP_ISOLATED_TEST_DATABASE_URL` and skips when it is unset. It exercises competing enrollment, password change, recovery, logout, transaction rollback, and durable generation-zero retirement after a return to staging mode. These cases still require an authorized isolated database.

Android instrumentation reads the same Noise IK reference vector as Go and includes cases for a missing wrapping key, concurrent key creation, legacy identity and peer trust continuity, scoped removal, and signed rotation with invalid metadata, cancellation, and epoch rollback. Expo autolinking resolved the module as `:ipv6ftp-voice-engine`. Verified on 2026-11-14 with JDK 17, Gradle 8.14.3 and Android SDK 36: `assembleDebug` and `assembleDebugAndroidTest` succeeded, and `connectedDebugAndroidTest` ran 5 tests on a USB-connected physical Android device (Android 11, API 30) and passed (`BUILD SUCCESSFUL`). An API 29 run and the installed-app checks (process interruption, inaccessible storage, backup restore) remain pending. On Windows, set `GRADLE_USER_HOME` to a short path such as `C:\g` to avoid the 260-character limit in the expo-modules-core CMake build.

On a provisioned Android build host, run the following from `frontend/android`. Connect an API 29 or later device or emulator before running the second command. The module's instrumentation tests use local fixtures and Keystore. Record startup, process interruption, and backup behavior separately using an installed development build.

```powershell
.\gradlew.bat :ipv6ftp-voice-engine:assembleDebug :ipv6ftp-voice-engine:assembleDebugAndroidTest
.\gradlew.bat :ipv6ftp-voice-engine:connectedDebugAndroidTest
```

| Scenario | Expected result |
|---|---|
| Interrupt signup after registration or enrollment commits, then restart and sign in with the same password | One principal exists. A new proof resumes setup and supersedes any unconfirmed session. |
| Drop the activation response after commit | Authorized bootstrap reports active. Retrying the same operation returns 204 and leaves one activation audit event. |
| Restore an authenticated backup on a device missing the Keystore key | Protected UI requires sign-in. Unlock and retry if storage is temporarily inaccessible. |
| Interrupt profile removal after credential clearing | Relaunch finishes deleting the scoped key, linked legacy key, and peer trust before opening sign-in. |
| Replace the enrollment key after learning the signer, with one pending challenge under the prior key | The prior challenge can finish during overlap. A valid signed higher epoch works on the next enrollment. A bad signature or older epoch leaves the pin unchanged. |
| Race two enrollment commits from the same generation | At most one commit succeeds. Only its session is authorized. |
| Race enrollment against password change or recovery | If the credential mutation holds the account lock first, the old challenge cannot create a session. |
| Race logout of the old session against successful replacement | The replacement session remains authorized. Repeating logout records the old session's revocation at most once. |
| Roll back a transaction after inserting an audit or outbox row | The mutation and both records are absent. |
| Repeat activation with the same key and session, then with a different authorized session | Same session returns 204. Different session returns 409 until expiry and still requires current authorization. |
| Retire legacy sessions, then return issuance mode to staging | Retired access and refresh tokens fail. |

The pre-change baseline passed Go internal tests and Expo typechecking. Full Jest recorded 164 passing and 28 failing tests across 15 suites. All failures were missing Expo V2 enrollment and session schemas. After adding those schemas and the public recovery request coverage, full Jest passed all 193 tests and Expo typechecking passed. The host uses Go 1.26.1 with the repository's Go 1.25.0 directive, Node 22.23.1 and npm 10.9.8.

Partial source means an implementation exists for part of the flow. Mocked evidence describes the covered layer. PostgreSQL and physical Android remain pending until evidence from the named test environment is recorded.

The enrollment proof update passed all 196 Jest tests and Expo typechecking. The native bridge is covered by mocked orchestration tests, including a superseded identity and a mismatched principal. The Gradle 8.14.3 distribution was unavailable in the local wrapper cache.

Expo registration and sign-in invoke v2 enrollment, persist the session binding, verify the native key and bootstrap snapshot, and gate activation on saved-code acknowledgement. Recovery completion atomically replaces the code set, clears `recovery_ack_at` and `activated_at`, and revokes prior sessions/devices/grants. Acknowledgement validates an unused code from the current set without consuming or rotating it. On 2026-12-05 the fresh disposable Docker harness selected five Critical/High tests and passed all five, including `TestPostgresAccountRecoveryAtomicity`; this covers reset rollback/concurrency, post-reset activation gating, acknowledgement and revoked-key repository conflict behavior, not the full account flow. Focused Expo tests passed (6 suites / 91 tests) and typecheck passed. The earlier Android instrumentation run passed 9/9 and the operator recorded same-phone recovery and activation on a disposable API; those results predate the latest fixes. Final-candidate device acceptance, including the separate pre-marker fallback, remains pending. Use a disposable API and an Android-trusted HTTPS origin.

| # | Flow or gate | Source | Mocked tests | PostgreSQL | Physical Android |
|---|---|---|---|---|---|
| 1 | Registered begin | Partial | V2 service / handler fakes | Pending | Pending |
| 2 | Setup resume | Partial | V2 service / handler fakes | Pending | Pending |
| 3 | Enrollment challenge | Go route, bounded pruning and Expo orchestration | Go fakes, shared fixtures and mocked bridge | Pending | Pending |
| 4 | Enrollment finish | Go route, Android Noise IK bridge and Expo session wiring | Go Noise proof, shared fixtures and mocked bridge | Passed (fresh disposable harness, 2026-12-05): same-principal revoked key rejected without authorization-state changes; foreign-owner key remains generic (`TestPostgresAccountRecoveryAtomicity`) | Pending |
| 5 | Activate account | Expo setup screen and Go route | V2 service / handler fakes and mocked screen | Passed (fresh disposable harness, 2026-12-05): pre-ack activation rejected; post-ack activation and repeated activation succeed without replacing the set (`TestPostgresAccountRecoveryAtomicity`) | Operator-reported phone run: Set B acknowledgement and activation returned 204; bootstrap returned 200 and event ticket issued. Build/API/migration metadata not recorded; remaining U2/U1 journeys pending. |
| 6 | Acknowledge recovery codes | Current-set acknowledgement under account lock | V2 service / handler fakes and mocked screen | Passed (fresh disposable harness, 2026-12-05): wrong/retired codes rejected; unused current-set code acknowledges without consumption (`TestPostgresAccountRecoveryAtomicity`) | Operator-reported phone run: retired Set A acknowledgement returned 409; unused Set B code succeeded (204). After backgrounding to another app, return showed sign-in and required sign-in again; no bootstrap was logged before explicit setup resume. Setup resumption remains pending/unisolated. Android instrumentation passed 9/9; other U2/U1 journeys pending. |
| 7 | Bootstrap | Registered snapshot at startup, foreground return and reconnect. Unknown version/type requires an app update. | V2 service / handler fakes and Expo restore tests | Pending | Operator-reported phone log: bootstrap returned 200 after activation and event ticket was issued. Build/API/migration metadata and broader bootstrap acceptance remain pending. |
| 8 | Refresh | Generation-scoped rotation, durable replacement, cancellable waiters and one read replay | V2 service and handler fakes plus Expo retry, storage and cancellation tests | Pending | Pending |
| 9 | Logout | Current-session revocation, bounded local shutdown, resumable credential cleanup and scoped server retry | V2 service and handler fakes plus Expo cleanup, deadline and retry tests | Pending | Pending |
| 10 | Change password | Settings screen, credential-version-bound backend and uncertain-result handling | Service / handler fakes and mocked Expo flows | Pending | Pending |
| 11 | Issue or regenerate recovery codes | Partial | Service / handler fakes | Pending | Pending |
| 12 | Email challenge | Partial | Service / handler fakes | Pending | Pending |
| 13 | Verify email | Partial | Service / handler fakes | Pending | Pending |
| 14 | Recovery begin | Partial | Service / handler fakes | Pending | Pending |
| 15 | Recovery prove | Partial | Service / handler fakes | Pending | Pending |
| 16 | Recovery complete | Recovery reset, credential rotation and code-set replacement | Service / handler fakes | Passed (fresh disposable harness, 2026-12-05): atomic completion, rollback/retry, one concurrent winner, activation/ack marker reset and prior authorization revocation (`TestPostgresAccountRecoveryAtomicity`) | Pending |
| 17 | Fresh authentication | Partial | Service / handler fakes | Pending | Pending |
| 18 | Profile | Existing Go route; strict Expo contract and next-change display | Shared fixtures and mocked page/client | Pending (`TestPostgresProfileAndSessionLifecycle` prepared) | Pending |
| 19 | Username availability | Existing Go GET contract; Expo advisory invocation and authoritative-submit UX in source | Go handler fakes and mocked Expo client/page coverage | Pending (`TestPostgresUsernameAvailabilityAndRegistrationRace` prepared) | Pending |
| 20 | Change username | Go route with in-transaction session and credential checks; Expo rename screen | Go service/handler fakes and mocked Expo page | Pending (`TestPostgresProfileAndSessionLifecycle` prepared) | Pending |
| 21 | Request deletion | Partial | Service / handler fakes | Pending | Pending |
| 22 | Deletion status | Partial | Service / handler fakes | Pending | Pending |
| 23 | Cancel deletion | Partial | Service / handler fakes | Pending | Pending |
| 24 | List sessions | Go route; Expo shows the current session only | Shared fixtures and mocked page | Pending | Pending |
| 25 | Revoke session | Partial | Service / handler fakes | Pending | Pending |
| 26 | Logout all | Go route; Expo Sign out everywhere | Go fakes and mocked Expo finalizer/page | Pending (`TestPostgresProfileAndSessionLifecycle` prepared) | Pending |
| 27 | Guest begin | Pending | Pending | Pending | Pending |
| 28 | Remove recovery email | Pending | Pending | Pending | Pending |
| 29 | Exact lookup | Pending | Pending | Pending | Pending |
| 30 | List contacts | Pending | Pending | Pending | Pending |
| 31 | Add contact | Pending | Pending | Pending | Pending |
| 32 | Remove contact | Pending | Pending | Pending | Pending |
| 33 | List blocks | Pending | Pending | Pending | Pending |
| 34 | Block caller | Pending | Pending | Pending | Pending |
| 35 | Unblock caller | Pending | Pending | Pending | Pending |
| 36 | List unknown caller requests | Pending | Pending | Pending | Pending |
| 37 | Accept unknown caller request | Pending | Pending | Pending | Pending |
| 38 | Block unknown caller request | Pending | Pending | Pending | Pending |
| 39 | Report caller | Pending | Pending | Pending | Pending |
| 40 | Eligibility snapshot | Pending | Pending | Pending | Pending |
| 41 | Acknowledge reminder | Pending | Pending | Pending | Pending |
| 42 | List history | Pending | Pending | Pending | Pending |
| 43 | Clear history | Pending | Pending | Pending | Pending |
| 44 | Event snapshot and resume | Pending | Pending | Pending | Pending |
| 45 | Resend webhook | Pending | Pending | Pending | Pending |
| — | Release gate — authorization and cutover | Partial | Pending | Pending | Pending |
| — | Release gate — native enrollment and key rotation | Partial | Pending | Pending | Pending |
| — | Release gate — deletion and email workers | Partial | Pending | Pending | Pending |
| — | Release gate — session-bound calling and settlement | Partial | Pending | Pending | Pending |
| — | Release gate — restore drill and security review | Partial | Pending | Pending | Pending |
| — | Release gate — 100-call control profile | Partial | Pending | Pending | Pending |


## Historical contract implementation notes

This snapshot records what was known when each contract was documented. Later source notes and verification evidence above supersede its dated status claims.

## Account API V2

## Implementation evidence

Enrollment challenge and encrypted session grant responses now include `principal_id`. Expo checks their equality before handing the grant to a future session coordinator. The Android bridge implements the initiator and first-use pin persistence. A changed pin fails closed pending authenticated rotation. Challenge issuance prunes at most 32 expired challenges per request. The login UI and durable activation flow remain pending.

Expo now includes the enrollment and session fixture schemas. The three public recovery POST routes explicitly omit credentials. V2 setup authorization and staged v1 issuance are enforced by the server. See the [evidence matrix](user-management-evidence.md) for the distinction between source, mocks, and integration results.

| Item | State |
| --- | --- |
| `backend/internal/accountpolicy` (password and username rules, recovery codes, email challenges and resend limits, idempotency fingerprints, fresh-auth, username cooldown, deletion window, history retention) | Implemented and unit tested (pure logic, no I/O). Not yet wired into any handler, service or migration. |
| `backend/internal/transport/http/contracts` (strict decoder: 16 KiB limit, unknown fields, trailing data, method check; error codes and status map; request types for fresh-auth, password change, recovery begin/prove/complete, email challenge/verify, username change, deletion; bootstrap snapshot) | Implemented and unit tested. Not yet routed. |
| `frontend/src/core/api/contractsV2.ts` (strict Zod mirrors) | Implemented. Both sides pass the shared fixtures in `backend/testdata/contracts/v2` (10 valid, 16 invalid). The common-password fixture is server-only because the client has no blocklist. |
| `backend/internal/service/account_security.go` (recovery-code issue/ack/regeneration, password change, saved-code and email recovery begin/prove/complete, recovery-email verification, AES-GCM encrypted outbox payloads) behind an `AccountSecurityRepo` interface | Implemented; 14 tests against an in-memory fake that models the required atomicity. No PostgreSQL repository, handlers, routes, delivery worker or Resend adapter exist yet. |
| `backend/migrations/016_account_security.sql` plus [review note](../../sql/migrations/016_review.sql) | Applied by the user to local dev database `ipv6ftp` on 2026-11-01 (after 014). Verification SQL pending; no repository code or tests have exercised these tables yet. |
| `frontend/src/modules/account` (strict-contract API client, recovery reducer/hook), `RecoveryPage`, `RecoveryCodesPanel`, "Forgot password?" link and `Recovery` route | Implemented; 27 mocked tests (client validation, idempotency headers, malformed responses, generic errors, double-submit guard, full page walkthrough). Calls fail until `/api/v2` exists. Response contracts (recovery, codes, fresh-auth, email challenge) share the fixtures above. |
| `backend/internal/repository/accountsec` (PostgreSQL `AccountSecurityRepo`), `handlers/account_security_handler.go`, `bootstrap/account_security.go`, nine `/api/v2` routes in `router.go` (recovery begin/prove/complete public; reauth, password, recovery-codes, email challenge/verify, ack-recovery-codes authenticated) | Written; compiles; `go vet` and `go test ./internal/...` pass using mocks/fakes and a static schema check against migrations 014/016. **The repository has never run against a real database.** Routes fail closed (503 `unavailable`) unless `RECOVERY_PEPPER` and `EMAIL_PAYLOAD_KEY` are set. Not implemented: email delivery worker/Resend adapter, per-route rate limits, server-side idempotency store (migration 015), post-login recovery-code acknowledgement gate. Authentication failures on v2 routes still use the v1 middleware error shape. |
| Profile lifecycle (M4 part): `service/account_lifecycle.go`, `accountsec/lifecycle.go`, `handlers/account_lifecycle_handler.go`, [migration 017](../../sql/migrations/017_review.sql), nine routes: `GET /api/v2/account/profile`, `GET /api/v2/usernames/availability`, `POST /api/v2/account/username`, `POST /api/v2/account/deletion`, `POST /api/v2/account/deletion/status` and `/cancel` (credentialed, because requesting deletion revokes every session), `GET /api/v2/account/sessions`, `POST /api/v2/account/sessions/revoke`, `POST /api/v2/auth/logout-all` | Written; `go vet` and tests pass with fakes (service rules, handler contracts, router wiring, static schema check). **Migration 017 is prepared but NOT applied, and the repository has never run against a database.** The v1 login/profile queries now also require `deletion_deadline IS NULL`, so 017 must be applied before this build is deployed. Routes are disabled (503) unless account security is configured. Not implemented: purge worker and username retirement, call/invitation fencing on deletion, Expo screens and Zod mirrors for these contracts, per-route rate limits on the credentialed endpoints. |
| `backend/internal/noiseik` (Noise IK responder/initiator, prologue builder) + `backend/testdata/noise` | Implemented. Reproduces the official noise-c `Noise_IK_25519_ChaChaPoly_SHA256` vector byte for byte (both handshake messages, handshake hash and four transport messages); negative tests cover every bit flip of message 1, prologue/purpose/replay binding, wrong server key, malformed lengths, low-order keys, step ordering and poisoning, forged/replayed transport frames, nonce exhaustion. **Not yet wired to any route**, and not yet run against `noise-java` on a device. |
| Enrollment, activation, bootstrap, refresh, logout (M2 part): `service/auth_v2.go`, `accountsec/{enroll,enroll_commit,activate}.go`, `handlers/auth_v2_handler.go`, `contracts/contracts_auth.go` (+ 11 valid and 14 invalid shared fixtures), [migration 015](../../sql/migrations/015_review.sql); routes `POST /api/v2/auth/registered/begin`, `/setup/resume`, `/enroll/challenge`, `/enroll/finish`, `/setup/activate`, `/refresh`, `/logout` and `GET /api/v2/auth/server-key`, `/bootstrap` | Written; `go vet` and tests pass with fakes. The service tests drive a real Noise IK initiator through begin, challenge and finish and cover tampering, challenge reuse/expiry/supersession, cross-challenge replay, grant forgery/expiry/credential-version invalidation, new-phone replacement, same-phone restore, foreign and revoked device keys, pending deletion, races, activation gating, refresh rotation/reuse/uncertain commit and idempotent logout. **Migration 015 is prepared but NOT applied, the repository has never run against a database, and no phone has run the handshake.** Disabled (503) unless `NOISE_STATIC_KEY`/`NOISE_KEY_ID` are set. **Remaining:** guest begin (M5), server-key rotation, Expo setup screens and durable session activation, and cutover after PostgreSQL and Android verification. Staging preserves v1 issuance for generation-zero accounts. |
| Everything else in this document | Proposed only. |

Contract change from the draft: `recovery_id` is an opaque server-signed token (16-512 characters), not a UUID, so unknown and known accounts return indistinguishable responses.

## Source implementation checkpoints

These notes record incremental source changes. Later checkpoints supersede earlier gaps as described above. For binding target requirements see [system architecture](system.md).

Foreground and reconnect reconciliation includes restricted, pending-deletion, and quota-gated sessions. A typed bootstrap `upgrade_required` response routes to update guidance. Quota-gated entry offers a sign-out path to registered account entry.

Feature 7 source provides account-scoped, transactionally sequenced invalidations. The opted-in bootstrap cursor is read in the same database statement as the authorized snapshot. An authenticated session obtains a one-use, 30-second ticket for a recipient-only WebSocket; the server revalidates the session, reads the retained event log in bounded batches and requests resynchronization when retention or gaps prevent resume. Expo treats messages as invalidations and reconciles a verified snapshot, discards duplicates and stops on identity changes. Ticket and event retention cleanup is bounded. PostgreSQL and installed-app verification remain pending, and migrations 019 and 020 require separate review and execution.

The Expo client records the enrolled principal and native scope in SecureStore before beginning native enrollment proof. Ordinary logout retains this record. A new challenge must identify the same principal until explicit local profile removal completes. Removal intent and the retained record survive interrupted cleanup.

The V2 bootstrap contract includes optional eligibility, reset, reminder, deletion deadline and event cursor fields behind the `snapshot=extended` request opt-in. The event cursor is populated by Feature 7; the other fields remain with their owning features. Expo recognizes restricted, pending-deletion and quota-gated snapshots and blocks ordinary protected navigation in those states.

Logout fences the local identity, initiates native shutdown, and records a signed-out marker before deleting legacy credentials. Startup completes interrupted credential cleanup from the marker. Server revocation retries use the captured authorization for that session, and their results apply only while the same logout warning is active.

Expo refresh shares one rotation per identity generation and publishes the new credential version after SecureStore commits. A caller can cancel its wait independently of the shared rotation. Eligible reads replay once after refresh. A secure-storage failure before dispatch blocks access and exposes storage retry.

Expo revalidates the registered V2 bootstrap snapshot when the app returns to the foreground or reconnects while active. Concurrent checks share one restore per identity generation. A changed username invalidates old account work and private caches. An unsupported snapshot version or account type blocks protected access and shows update guidance.

Registered setup grants carry the credential version and ownership generation from the authenticated account snapshot. Challenge creation and enrollment commit recheck both values under the account lock. Migration 018 stores these values and the selected server key ID. Android learns a P-256 signer through the authenticated enrollment finish and validates signed X25519 key changes. Account registration, enrollment, activation, and first session revocation write audit and outbox records in the mutation transaction. Expo requests the enrolled device-key fingerprint in its bootstrap snapshot and compares it with the fingerprint derived from the existing Android private key before publishing the profile. A missing or unusable identity requires password sign-in and a fresh enrollment challenge before generating a replacement. A temporary storage failure remains retryable. Local profile removal persists its intent before key cleanup.

The Expo interceptor treats the V2 `session_invalid` error envelope as a rejected session and requires sign-in. Mocked tests cover the activation response path.

Account activation rechecks the authenticated session, device and ownership generation while holding the account and session locks. The change has mocked coverage and requires database concurrency verification.

When an activation request has an uncertain result, the Expo client reconciles the existing authorized session through the bootstrap snapshot. An active snapshot completes setup, and a recovery-setup snapshot leaves activation available for retry. This client behavior has mocked coverage; database and Android verification remain pending.

The Expo settings flow supports password changes using a fresh-authentication grant. Before dispatch, the app fences older identity work, stops local calling and persists a credential-uncertainty marker. A confirmed change clears local credentials and requires sign-in. An unconfirmed result also requires sign-in, while a definite rejection restores the prior local session. The backend binds the password update to the credential version authorized by the grant. This flow has mocked coverage; PostgreSQL and device verification remain pending.

The Android UDP receiver authenticates a datagram before placing its decoded packet in the bounded reorder queue or advancing its receive sequence. Negative sequences and the maximum signed sequence are rejected. This source change has not yet been validated with a native build or device tests; the planned V2 replay window remains unfinished.

The Android bridge has a separate Noise IK enrollment initiator. Expo registration and sign-in orchestrate the HTTPS proof exchange, persist the resulting session with principal, device, session and generation references, and validate these against the v2 bootstrap snapshot. Native enrollment stores the local key under a principal scope and links an existing legacy key only after proof. The bridge pins the proven server key per backend origin. Existing v1 credentials retain their staged restore path. Android build, PostgreSQL integration and interoperability evidence remain pending.

The new account remains in recovery setup until the user saves recovery codes and explicitly acknowledges the current set. The acknowledgement contains one code and the backend checks its verifier against the active set under the account lock. The device checks for the enrolled native key when restoring and uses the principal scope for calls. The caller path and complete setup remain unverified on physical devices.

V2-managed accounts carry a positive device generation and remain restricted until activation. The session lookup checks the current generation and account lifecycle state. Setup routes have an explicit authorization exception, with fresh authentication limited to recovery-code setup. Staged v1 issuance and rotation require generation zero under an account lock. The v1 cutover setting can disable legacy issuance and rotation entirely. Expo signed-out recovery uses an exact public route allowlist with no bearer credentials. [Verification matrix](user-management-evidence.md)

> The HTTP client tracks a process-local credential version to recognize expired responses from before a completed rotation. Eligible reads wait for any active refresh and retry with the persisted replacement rather than rotating a second time; identity-generation fencing still applies.

> Confirmed session invalidation or a dispatched refresh with an uncertain result advances the local identity generation before entering recovery, so other in-flight work cannot republish the former account. Credential clearing on a confirmed rejection is fenced to the new generation.

> Authentication middleware distinguishes an expired access-purpose token from wrong-purpose or otherwise invalid bearer credentials before indicating that refresh is eligible.

> Call signaling ignores callbacks from a socket that has been disconnected or replaced. Disconnect also rejects outstanding socket waits and cancels their timers; mocked tests cover late callbacks and timer cleanup.

> The shared HTTP client captures identity generation at its public request boundary and combines caller cancellation with identity cancellation. Tests cover work queued immediately before an identity switch and in-flight requests with their own abort signal. Native and database integration validation remains separate.

> Registered-account creation reports distinct username and device-key uniqueness conflicts. Device enrollment and proof of ownership remain later work; these error codes do not imply that enrollment is complete.

> Refresh rotation distinguishes confirmed token rejection from a failure after the rotation has committed. Post-commit profile failures propagate as server errors, preserving the client's uncertain-refresh state. Rotation checks the refresh-token and session expiry as well as device revocation and principal disablement. Login also distinguishes a missing identity from an infrastructure failure. These database-backed changes require later deployment and database integration validation.

> Current registered login and registration require an explicit signed-out state and clear private query, user and prompt projections before publishing the account. A rejected refresh blocks the authenticated UI immediately, even if credential cleanup is delayed. Guest conversion remains a separate unimplemented flow.

> Partial credential-storage implementation: Expo stores credentials in one versioned SecureStore record and records signed-out intent before deleting legacy tokens. Legacy refresh-only credentials can be migrated and explicitly refreshed. The client persists uncertain-refresh state before dispatch and presents retry, storage-unavailable or reauthentication states during restoration. Generation checks fence auth responses and credential writes; logout reports local clearing failure and unconfirmed server revocation. Complete request cancellation and full race coverage remain outstanding. The complete login/logout plan is not verified.

> Partial client implementation: the shared HTTP client's generic network/5xx retry policy now allows only GET, HEAD and OPTIONS. Mutation-specific idempotency remains future work. Authentication-refresh retry/fencing is separate and remains incomplete.

> Partial session-end hardening: the client blocks protected requests while authorization is not established. Android voice events carry a call ID and a random per-preparation attempt ID, and the coordinator rejects events that do not match its current authenticated call and attempt. Native transport and audio callbacks are fenced by their captured attempt. The coordinator dispatches shutdown immediately, stops again after an overlapping preparation settles, and prevents a new preparation until teardown completes. Logout reports unconfirmed local shutdown after five seconds and offers retry; it does not claim the native operation was cancelled. A stalled native operation continues to block later preparations. Deferred-promise tests cover the JavaScript ordering; native changes have not been built or validated on a device.

> Partial implementation: protected HTTP middleware emits `ACCESS_EXPIRED`, `SESSION_INVALID` and `AUTH_UNAVAILABLE`, and the identity repository preserves session/refresh database errors. The client coordinates refresh for expired credentials and presents outage or recovery states at startup. This is not completion or runtime verification of the session lifecycle.

Visible-history retention and the control-backend load-test target below are changeable initial defaults: 90 days through authorized, versioned backend policy; 100 calls/200 participants through versioned test-run configuration. Follow the [plan's transition and validation rules](flows.md). Retention increases cannot restore erased history, and changing a test target does not establish capacity or change security limits.

U4 slice A audit fixes (2026-12-25): the app no longer promises purge or erasure that slice A does not perform; cancellation is no longer hidden by the phone clock; signed-out status is bound to the verified credential version. Offline: Go internal tests, tagged vet, Expo typecheck and 407 Jest tests in 29 suites passed. A fresh disposable PostgreSQL run on the fixed source (`ipv6ftp-it-64b7cabef515191d`) passed `selected=9 passed=9`, including the status version check, with no containers, networks or volumes left. The earlier emulator journeys predate these fixes and were not repeated. The operator then reported that the two targeted emulator checks passed: the corrected wording, and cancellation with the emulator clock 8 days ahead. This is emulator evidence, not physical-device acceptance.

U4 slice B (2026-12-25), source complete: purge of expired accounts with permanent username retirement, `ACCOUNT_PURGE_DISABLED` pause switch (later replaced by opt-in `ACCOUNT_PURGE_ENABLED`) and restored deletion wording. Offline: Go internal tests, tagged vet, Expo typecheck and 407 Jest tests in 29 suites passed. At that checkpoint the purge test had not been run.

U4 slice B audit fixes (2026-12-25): purge made opt-in (`ACCOUNT_PURGE_ENABLED`, on in the disposable device fixture), moved to its own loop with a 45-second pass budget, resumes after the last account tried, and restore reconciliation documented. Go internal tests and tagged vet passed; disposable integration passed 10/10 (`ipv6ftp-it-b27a011f011cdb67`), containers and network removed. Operator-reported before these fixes: deletion wording and one end-to-end purge passed on an emulator; old-name rejection and same-device signup partly verified. The restore procedure has not been drilled.

Second audit fixes (2026-12-25): new deletion requests are refused while purge is off, and restore requires a final source export. Go internal tests, tagged vet, typecheck and Jest 409/409 passed; the disposable integration rerun on this candidate passed 10/10 (`ipv6ftp-it-b4709bb932b526f0`), containers and network removed.

Restore drill (2026-12-25): after the restore procedure was changed to revoke all authorization, its SQL ran unmodified from `deployment.md` against a throwaway PostgreSQL 18.4 (migrations applied by `cmd/migrate`, five synthetic accounts, `pg_dump`/`pg_restore`). The raw restore revived a revoked session; afterwards every restored session and refresh token was rejected, a new sign-in and refresh worked, the pending dates matched the source, and the purged account and name stayed gone. The driver was a temporary test, removed afterwards.
