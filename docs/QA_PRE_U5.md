# Pre-U5 audit and test plan

**Gate: cleared.** A1–A3, C1–C3, R1–R5 and L1–L3 passed. Findings F1–F4 are closed with the evidence and operator-approved verification scope below. The production restore restriction and U7 deferrals still apply.

## Roles

| Who | Does |
| --- | --- |
| Tester agent (OpenAI) | Audits source read-only, guides the tests, records results and findings here |
| Operator | Runs the device tests |
| Claude Code | Fixes open findings from the [findings table](#findings), then asks for a retest |

## Rules for the tester

- Follow `AGENTS.md`. Do not edit source, tests or scripts. Do not stage, commit, push or change history. The only file you edit is this one.
- Use only the disposable environment that `scripts/qa.ps1` creates. Never touch a host, shared or production database. Do not run migrations.
- Use throwaway accounts. Never record passwords, recovery codes, usernames, tokens, keys, IDs or raw request bodies. Record method, path, status and what the screen showed.
- `BLOCKED` and `NOT OBSERVED` are not passes. Do not infer a pass from source reading or from an older run.
- A failure gets a row in [findings](#findings). Keep what was observed separate from your hypothesis about the cause.

## Setup

See the [QA flow guide](voice-architecture/qa-flow.md) for prerequisites. Run from the repository root in PowerShell. Each run has a new database and address, so create new accounts, and remove only saved profiles you know are disposable.

| Group | Command |
| --- | --- |
| A: automated | `.\scripts\qa.ps1 auto` |
| C: cross-device | `.\scripts\qa.ps1 -Target both -Native always -SkipAutomated -Checklist hold` |
| R: regressions | `.\scripts\qa.ps1 -Target usb -SkipAutomated -Checklist hold` |
| R5: purge off | `.\scripts\qa.ps1 -Target usb -SkipAutomated -PurgeOff -Checklist hold` |
| L: lost responses | `.\scripts\qa.ps1 -Target usb -SkipAutomated -Faults -Checklist hold` |

A2 hangs if the shell leaves stdin open, as agent shells can; run it through `cmd /c "powershell -NoProfile -ExecutionPolicy Bypass -File scripts\qa\tests\qa.Tests.ps1 < NUL"`. It takes several minutes.

Use `-Native always` on the first device run. `-Target emulator` works for R and L if there is no phone, but record it as emulator evidence. The `HOLD` step only keeps the environment running; its `PASS` in the run report means nothing about these tests. `.\scripts\qa.ps1 logs` reopens the log window.

## Tests

Result is one of `PASS`, `FAIL`, `BLOCKED`, `NOT OBSERVED`. All paths below start with `/api/v2`.

### A. Automated baseline

| ID | Check | Expected | Result | Evidence |
| --- | --- | --- | --- | --- |
| A1 | `.\scripts\qa.ps1 auto` | typecheck, jest, go-test, go-vet and integration pass; integration `selected` equals `passed` | PASS | `.qa/runs/20261226-151944/report.md`: 5/5 checks, Jest 409/409 across 29 suites, integration `selected=10 passed=10`. Exact-project container, network and volume checks were empty after teardown. |
| A2 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\qa\tests\qa.Tests.ps1` | All offline QA script tests pass | PASS | Run with stdin redirected from `NUL`; all fake-tool assertions passed. |
| A3 | `node --test scripts/qa/tests/fault-proxy.test.mjs` | 6 pass | PASS | Node test runner: 6/6 passed. |

### C. Cross-device (phone and emulator)

**C1. A second device takes over.**
1. Create an account on the first device and finish recovery setup, reaching Call.
2. Sign in to the same account on the second device.
3. Return to the first device (bring it to the foreground, open Settings).

Expected: the second device reaches Call. The first loses protected screens and shows sign-in.

Result: PASS · Actual: After setup on the USB phone, signing in on the emulator reached Call and signed out the phone, which showed Sign in. · Evidence: operator observation on both devices.

**C2. The first device cannot restore.** After C1, force-stop the app on the first device and reopen it.

Expected: sign-in screen, never Call, without clearing app data. The second device stays signed in.

Result: PASS · Actual: After force-stop and reopen, the USB phone still showed Sign in. The emulator remained on Call. · Evidence: operator observation on both devices.

**C3. The first device can sign in again.** Sign in on the first device with the password.

Expected: it reaches Call without removing the saved profile, and the second device now loses access.

Result: PASS · Actual: The operator signed in on the USB phone using the existing profile and reached Call. The emulator signed out and showed Sign in. · Evidence: operator observation on both devices.

### R. Regressions

**R1. Password change.** Settings → Change password. Submit once with a wrong current password, then with the correct one. Afterwards try the old password, then the new one.

Expected: the wrong current password changes nothing and keeps the session. The correct one gives `POST /account/password` success and **Password changed**. The old password is refused; the new one reaches Call.

Result: PASS · Actual: The wrong current password was rejected; the operator could retry in the same session. The correct password produced Password changed and returned the phone to Sign in. The old password was rejected, and the new password reached Call. · Evidence: operator observation and `POST /api/v2/account/password` `204` in run `20261226-153644`.

**R2. Recovery-code replacement.** Settings → Recovery codes. Try **Generate new codes** with a wrong password, then the correct one. Save the new set. Sign out, choose **Forgot password?** and try one code from the old set, then one from the new set. Stop at **Choose a new password**.

Expected: the wrong password generates nothing. The old code is refused at `POST /recovery/prove`; the new code returns `200` and opens the new-password form without signing in.

Result: PASS · Actual: Wrong password was rejected, then the current password generated a replacement set. The old code was rejected and a new code opened the password form. The operator continued past the planned stop: reset succeeded and returned to Sign in. · Evidence: operator observation plus run `20261226-153644` API statuses: `/account/reauth` `403` then `200`, `/account/recovery-codes` `200`, `/recovery/prove` `403` then `200`, `/recovery/complete` `200`. The normal reset does not verify L1 response loss or R3 exact setup-code reuse.

**R3. The code used to finish setup still works for recovery.** Create a new account and note privately which code you enter to finish setup. Sign out, choose **Forgot password?** and use that same code.

Expected: `POST /recovery/prove` `200` and **Choose a new password**. If you are not certain it was the same code, record `NOT OBSERVED`.

Result: PASS · Actual: Operator confirmed using the exact same code for setup and for Forgot password on a fresh throwaway account. Choose a new password opened; no reset was submitted. · Evidence: operator observation of exact-code reuse and run `20261226-153644` API statuses: `/auth/setup/activate` `204`, `/recovery/prove` `200`.

**R4. A retired username stays retired.** Schedule deletion on a throwaway account. In a second terminal run `.\scripts\qa.ps1 expire <username>`, wait about two minutes, then `.\scripts\qa.ps1 purge-status <username>`. Remove that disposable profile from the device, choose **Create account**, check the same username, then submit it anyway.

Expected: `account_removed=true name_retired=true`. The check says unavailable and `POST /auth/registered/begin` returns `409`. No account is created.

Result: PASS · Actual: `expire` updated one row. Initial false/false became `account_removed=true name_retired=true` after the worker ran. After disposable profile removal, the username showed unavailable and a signup submission was rejected. · Evidence: operator observation and run `20261226-153644` backend log (deletion `200`, worker completion, `POST /auth/registered/begin` `409`).

**R5. Deletion is refused while purge is off.** Run with `-PurgeOff`. On a new account, Settings → Delete account, enter the password and confirm.

Expected: `POST /account/reauth` `200`, `POST /account/deletion` `409`. The app says deletion is unavailable and nothing changed, and stays signed in. The run report shows `account purge: off`.

Result: PASS · Actual: App showed deletion unavailable and said the account did not change; the operator confirmed the phone stayed signed in. · Evidence: operator observation and run `20261226-160701` backend log: reauth `200`, deletion `409`. Report shows account purge off and clean teardown.

### L. Lost responses

Run with `-Faults`. Before the step named in each test, run `.\scripts\qa.ps1 fault <name>` in a second terminal. The `fault-proxy` log must show `WITHHELD ... api_status=2xx`; without that line the test is `NOT OBSERVED`. A request the API rejects leaves the fault armed. Run L1 → L2 → L3 on one account. The app may wait up to about two minutes before reacting.

**L1. Reset reply lost** (`fault reset`). Sign out, **Forgot password?**, prove one code, arm, then submit the new password once.

Expected: the app says the result is uncertain and the password may have changed, offers sign-in, does not repeat `POST /recovery/complete` and creates no session. The new password signs in and opens **Set up account recovery**, not Call.

Result: PASS · Actual: Operator confirmed the uncertainty warning appeared, then signed in with the new password and reached recovery setup rather than Call. · Evidence: operator observation and run `20261226-161123` show one `/recovery/complete` `200` and `fault=reset WITHHELD`.

**L2. Activation reply lost** (`fault activate`). From the setup screen reached in L1, generate a replacement set (you did not receive one in L1), save it, arm, then tap **Finish setup** once.

Expected: one `POST /auth/setup/activate` (`204` at the API). The app checks `GET /auth/bootstrap` and reaches Call, at once or after **Retry activation**, without a second code set or another recovery.

Result: PASS · Actual: After saving a replacement set and tapping Finish setup, the phone reached Call. · Evidence: operator observation and run `20261226-161123`: `fault=activate WITHHELD` for activation `204`, followed by bootstrap `200` with no second activation after the withheld reply.

**L3. Token refresh reply lost** (`fault refresh`). Signed in from L2, arm, wait at least 16 minutes for the access token to expire, then bring the app to the foreground and open Settings → Session.

Expected: one `POST /auth/refresh`, never replayed with the same token. The app does not show protected data as current; it asks you to sign in again. Password sign-in then restores Call without removing the profile.

Result: PASS · Actual: On foreground the phone initially showed Call; after opening Settings → Session it signed out and asked for sign-in. Password sign-in using the existing profile restored Call. · Evidence: operator observation and run `20261226-161123`: exactly one `/auth/refresh` `200` with `fault=refresh WITHHELD`, no repeat observed through sign-in.

### S. Source audit (read-only)

Check each item against current source. Verdict: `FIXED`, `PRESENT` or `ACCEPTED` (a documented limitation). Add a finding for anything `PRESENT` that should be fixed. Also review the U1–U4 changes for new issues; history is in `docs/CURRENT_TASK.md` and [evidence](voice-architecture/user-management-evidence.md), and its older findings may already be fixed.

| ID | Item | Verdict | Notes |
| --- | --- | --- | --- |
| S1 | Restored database brings back backup-era passwords and recovery codes (`voice-architecture/deployment.md`, account purge) | PRESENT | Restore invalidates sessions, grants, tickets and challenges, but does not reconcile passwords or code sets. See F1; this is a production restore risk, not a failed disposable test. |
| S2 | Pausing purge can miss the promised deletion time for accounts already pending; UI and docs wording | PRESENT | Maintenance-only pause is the agreed operating constraint. The runbook describes delayed purge, but the request screen does not distinguish the cancellation deadline from actual worker completion. See F2. |
| S3 | Setup returned to sign-in after switching apps during recovery setup (seen once, not reproduced) | ACCEPTED | Historical symptom remains unisolated, not proven fixed. `auth/api.ts:473–480` leaves in-progress setup alone on foreground; `setupRestore.test.ts` and `lifecycle.test.ts` pass (63 total), covering mocked expiry/restore and the replacement deadline. No new physical reproduction attempted. |
| S4 | Concurrent email proofs can issue several grants (deferred to U2B; confirm it is unreachable from Expo) | ACCEPTED | Backend still saves challenge state separately from grant issuance (`account_security.go:373–396`). The Expo recovery flow defaults to saved codes and no shipped screen calls `setMethod('email')`; this is a UI reachability finding, not a claim that the backend route is disabled. Existing U2B deferral stands. |
| S5 | `recovery_device_revoked` marker lives in the audit table: retention is documented and no cleanup removes it | FIXED | Recovery writes the marker in the revocation transaction (`repo.go:397`); enrollment reads it (`enroll.go:184`). No audit deletion/TTL was found in the checked repository or migration paths; `security.md:176` explicitly requires retention. |
| S6 | Files over the size guideline in auth and enrollment code (hygiene) | PRESENT | `auth/api.ts` is 545 lines; `accountsec/enrollment_integration_test.go` is 868 and `accountsec/enroll.go` is 347. See F3. |

## Deferred to U7: do not run

Record these as unverified; they are not blockers for U5.

- Secure storage temporarily unavailable.
- Restored installation without its device key.
- Restore drill against a real database, including Redis and stopping writers.

## Findings

Severity: `Critical`, `High`, `Medium`, `Low`. Status: `open` → `fixed` (Claude Code) → `retested` (tester), or `deferred` (operator).

| ID | Test | Severity | File and line | Expected | Actual | Status |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | S1 | High | `docs/voice-architecture/deployment.md:140–159` | Keep restored production traffic offline unless credential currency is established or an approved fail-closed reset is completed. | Authorization is invalidated but backup-era passwords and recovery codes can still be accepted after restore; user notification alone is not preventive. | retested (runbook only) |
| F2 | S2 | Low | `frontend/src/pages/DeleteAccountPage.tsx:43,52`; `docs/voice-architecture/deployment.md:77` | Distinguish the cancellation deadline from when the worker completes permanent deletion, including maintenance delays. | Scheduled accounts can stay pending past the deadline when purge is off; the confirmation copy only says permanent deletion follows seven days. | closed (copy reviewed; repeat USB waived) |
| F3 | S6 | Low | `frontend/src/modules/auth/api.ts`; `backend/internal/repository/accountsec/{enroll.go,enrollment_integration_test.go}` | Split by responsibility in a separately scoped change with regression coverage. | The cited files exceed the 150–250-line guideline; no behavioral failure was established by file size. | retested (automated; repeat USB waived) |
| F4 | U1 signup audit | Medium | `frontend/src/modules/auth/enrollment.ts:84–98`; `frontend/src/pages/RegisterPage.tsx:128–143`; `backend/internal/service/auth_v2.go:215` | Once registered begin succeeds, direct the user to sign in to resume if later enrollment fails. Add a mocked regression for successful begin followed by a challenge `429`. | The account is already created before the rate-limited challenge. The generic `429` path does not offer the sign-in recovery action; a repeat signup can return a username conflict. Source finding only, not observed in QA. | closed (mocked coverage accepted) |

### Retests (2026-12-26 fixes)

F1 is documentation only: read the Backup restore section of `voice-architecture/deployment.md`. F2 and F4 use the R group command.

**T2 (F2).** Settings → Delete account, enter any text as the password, tap **Delete account**, read the screen and the confirmation, then cancel. Expected: both say you have 7 days to cancel and that the deletion itself can finish later.

**T4 (F4).** Sign out, remove the saved profile if it is disposable, choose **Create account** and fill in a new username and password. In a second terminal run the line below, then tap **Create Account** within the same clock minute:

```powershell
1..30 | ForEach-Object { curl.exe -s -o NUL -w "%{http_code} " -X POST http://127.0.0.1:8080/api/v2/auth/enroll/challenge }
```

Expected: the loop ends in `429`; `POST /auth/registered/begin` succeeds and the challenge gets `429`; the app says the account was created but setup did not finish, **Create Account** is disabled and **Sign in to reconcile** is shown. After a minute, signing in with that password continues to recovery setup. If the challenge succeeds, record `NOT OBSERVED`.

**T3 (F3).** A move-only split: `modules/auth/api.ts` now re-exports from smaller modules, and the `accountsec` enrollment code and integration tests are spread over more files. Run `.\scripts\qa.ps1 auto` (integration must report `selected=10 passed=10`), then on the phone: create an account through recovery setup, force-stop and reopen (stays signed in), change the password, sign in, **Log out**.

| ID | Result | Actual | Evidence |
| --- | --- | --- | --- |
| T3 | PASS (automated); repeat USB waived by operator | The three original files are now 7, 136 and 221 lines; new split files are below 250 lines. The operator reran `qa.ps1 auto` with the split in place: 5/5 checks passed, including disposable integration 10/10. | `.qa/runs/20261226-172416/report.md`: typecheck, 412 Jest tests, Go test, Go vet, integration `selected=10 passed=10`, clean teardown. No repeat USB smoke run. |
| F1 | PASS (documentation) | The restore runbook gates traffic on both deletion reconciliation and credential currency or an approved fail-closed reset. Neither credential procedure exists yet, so production restores currently stay offline. | Read-only review of `deployment.md`, `security.md`, and `decisions.md`. No restore executed. |
| T2 | Repeat USB waived by operator | Operator said the wording was tested before. Source review confirms the seven-day cancellation window and possible later completion. | Operator report and source review; no new device run. Existing deletion-page and pending-modal suites passed but do not assert the new wording. |
| T4 | PASS (mocked; operator accepted) | Successful begin followed by a mocked challenge `429` takes the sign-in recovery path; before-begin conflict and resume are distinguished. | `enrollment.test.ts` and `RegisterPage.test.tsx` passed. Operator waived the device retest; Android behavior under this condition was not verified. |

## Run log

| Date | Run ID (`.qa/runs/…`) | Group | Devices | Result summary |
| --- | --- | --- | --- | --- |
| 2026-12-26 | `20261226-151944` (A1; A2–A3 ran separately) | A | None | A1–A3 passed. Two-device preflight passed. |
| 2026-12-26 | `20261226-152258` | C | USB phone + emulator | C1–C3 passed by operator observation. Report confirms APK build, both native instrumentation checks, and clean teardown. HOLD is not a test result. |
| 2026-12-26 | `20261226-153644` | R1–R4 | USB phone | R1–R4 passed; report confirms clean teardown. |
| 2026-12-26 | `20261226-160701` | R5 | USB phone | Passed; account purge off and teardown clean. |
| 2026-12-26 | `20261226-161123` | L | USB phone | L1–L3 passed; report confirms purge on and clean teardown. Exact-project Docker resource checks were empty. |
| 2026-12-26 | — | S1–S6 | None | Read-only audit; focused mocked Expo checks passed 63/63. See findings for remaining dispositions. |
| 2026-12-26 | — | F1–F4 initial re-review | None | F1 documentation verified, F2 copy reviewed and F4 mocked regressions passed. Expo typecheck and 109/109 focused tests passed. |
| 2026-12-26 | `20261226-172416` | T3 automated rerun | None | All 5 automated checks passed, including 412 Jest tests and 10/10 disposable integration. Launcher report confirms clean teardown. |
