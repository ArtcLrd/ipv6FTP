# One-command QA flow

`scripts/qa.ps1` runs the automated checks, starts a disposable environment, walks you through the manual checks, tears everything down and writes a report. It coordinates the existing harness scripts described in the [testing runbook](testing-runbook.md).

**Status:** implemented and tested offline with fake tools. One real emulator run with `-SkipAutomated` completed on 2026-12-25 (run `20261225-202102`: S1–S3 passed, S4 skipped, teardown clean). A real `auto` run passed all five checks, with integration 10/10 (run `20261225-202958`). A real `usb -Native always` run built, installed and passed 9/9 native tests on an Android 11 phone, with S1–S3 passing (run `20261225-204534`). Cleanup after Ctrl+C was verified (run `20261225-205831`). A real `both -SkipAutomated -Native always` run on 2026-12-26 built and installed on the emulator and phone, passed the native tests on each and S1–S4, with a clean teardown (run `20261226-120400`).

## Contents

1. [Before the first run](#before-the-first-run)
2. [Quick start](#quick-start)
3. [Commands and options](#commands-and-options)
4. [What happens in a run](#what-happens-in-a-run)
5. [The manual checklist](#the-manual-checklist)
6. [Results and what they mean](#results-and-what-they-mean)
7. [Console messages](#console-messages)
8. [Logs and sharing](#logs-and-sharing)
9. [Problems and fixes](#problems-and-fixes)
10. [Safety and limits](#safety-and-limits)

## Before the first run

| Needed | Notes |
| --- | --- |
| Docker Desktop, running | Runs the disposable database and API |
| Git for Windows | The script uses its `sh.exe`. Plain `bash` on Windows is often WSL and is not used |
| Node/npm and `frontend\node_modules` | Restore with `npm ci` in `frontend\` |
| Go | `GOTOOLCHAIN=local` is set, so nothing is downloaded as a toolchain |
| `cloudflared` | Creates the temporary HTTPS address. Enrollment requires HTTPS |
| JDK 17 (`JAVA_HOME`) | For the native build |
| `E:\AndroidEnv` | Its `env.ps1` provides `adb`, the emulator and the SDK. Use `-AndroidEnv <folder>` if it moves |
| `frontend\android` | The generated native project |
| A phone (only for `usb`/`both`) | USB debugging on, unlocked. It may ask you to allow this computer again, because the isolated environment uses its own `adb` key |

## Quick start

From the repository root, in PowerShell:

```powershell
.\scripts\qa.ps1 preflight          # only check the prerequisites
.\scripts\qa.ps1                    # full run on the emulator
.\scripts\qa.ps1 -Target usb        # full run on the phone
.\scripts\qa.ps1 -Target both       # one backend, both devices
```

If PowerShell refuses to run scripts, use `powershell -ExecutionPolicy Bypass -File scripts\qa.ps1`.

## Commands and options

| Command | What it does |
| --- | --- |
| `run` (default) | Preflight, automated checks, environment, checklist, teardown, report |
| `preflight` | Lists missing prerequisites. Starts nothing except the `adb` server |
| `auto` | Preflight and automated checks only; no devices |
| `logs` | Follows the latest run's logs |
| `share` | Builds one redacted file from the latest run and copies it |
| `down` | Cleans up after a closed window or crash |
| `expire <username>` | During a run: moves a disposable account's pending deletion past its deadline |
| `purge-status <username>` | During a run: shows whether that account was purged |
| `fault <reset\|activate\|refresh>` | During a `-Faults` run: the next successful request of that kind reaches the API and its reply is withheld once |
| `help` | Prints this document |

| Option | Values | Meaning |
| --- | --- | --- |
| `-Target` | `emulator` (default), `usb`, `both` | Which devices to use |
| `-Checklist` | name or file path; default `smoke` | Manual steps to walk through |
| `-Native` | `auto` (default), `always`, `skip` | Native build, install and instrumentation |
| `-SkipAutomated` | switch | Go straight to the environment |
| `-SkipManual` | switch | No checklist; the environment is torn down as soon as the app opens |
| `-Faults` | switch | Puts `scripts/qa/fault-proxy.mjs` (port 8090) between the tunnel and the API, for lost-response tests |
| `-PurgeOff` | switch | Starts the disposable API with account purge off, so deletion requests are refused |
| `-NoLogWindow` | switch | Do not open the second window |
| `-Hide a,b` | words | Extra words to remove from shared text, such as usernames |
| `-Avd` | default `test_pixel` | Emulator to start |

`-Native auto` installs the app only where it is missing. If `frontend/modules`, `frontend/app.json` or `frontend/package.json` have **uncommitted** changes, it also rebuilds, reinstalls and runs instrumentation. It cannot tell that the installed app is older than a **committed** native change: use `-Native always` then. JavaScript changes never need a rebuild, because Metro serves them.

## What happens in a run

| # | Stage | Details | If it fails |
| --- | --- | --- | --- |
| 1 | Preflight | All problems are listed together | Nothing is started |
| 2 | Automated checks | `typecheck`, `jest`, `go-test`, `go-vet`, `integration` (disposable Docker) | Stops at the first failure; no environment is started |
| 3 | Devices | Starts the emulator if none is running; checks the phone; starts capturing device logs | Teardown |
| 4 | Backend | Disposable Compose project `ipv6ftp-dev-<random>`; waits for `/healthz` | Teardown |
| 5 | Tunnel | New `https://….trycloudflare.com` address for this run | Teardown |
| 6 | Metro | Started with that address and a cleared cache | Teardown |
| 7 | Native | According to `-Native`. One build, installed on each device with `install -r` (app data is kept) | Teardown |
| 8 | App | Connects the device to Metro over `adb reverse` port 8081 and opens the app | Teardown |
| 9 | Checklist | One step at a time | Recorded; continues to the next step |
| 10 | Teardown | Always runs. Stops only what this run started, then confirms no Docker resources remain | Reported as `ERROR` |

The emulator is shut down only if the run started it.

## The manual checklist

Each step shows the device, the actions and the expected result, then asks:

| Key | Meaning |
| --- | --- |
| `p` | **Pass**: what you saw matches "Expected" |
| `f` | **Fail**: something else happened. You are asked what; the step's log lines are saved |
| `b` | **Blocked**: you could not perform the step. You are asked why; log lines are saved |
| `n` | Add a **note**; the step stays open |
| `c` | **Copy** this step's log lines (redacted) to the clipboard; the step stays open |
| `q` | **Quit**: this and the remaining steps are recorded as not run, then teardown |

Do not type passwords or recovery codes into notes.

### Writing a checklist

Add `scripts/qa/checklists/<name>.json` and run it with `-Checklist <name>`. Write and review it before the run.

```json
{
  "title": "Account deletion",
  "steps": [
    {
      "id": "D1",
      "title": "Schedule deletion",
      "device": "any",
      "do": ["Open Settings, then Delete account.", "Enter the password and confirm."],
      "expect": "A deletion date is shown and the app signs out."
    }
  ]
}
```

`id` must be unique (letters, digits, `-`, `_`). `device` is `any` (default), `emulator`, `usb`, or `both` (needs both devices).

For a purge check, a step can tell you to run these in a second terminal while the run is open:

```powershell
.\scripts\qa.ps1 expire my_throwaway_name        # expects: UPDATE 1
.\scripts\qa.ps1 purge-status my_throwaway_name  # after about two minutes
```

`account_removed=true name_retired=true` means the purge happened. `false` means it has not happened yet or did not work; check the `backend` log.

To keep the environment open while following a test document instead of a checklist, use `-Checklist hold`. Its single `PASS` is not a test result.

The current test document is [Pre-U5 audit and test plan](../QA_PRE_U5.md). The proxy has offline tests: `node --test scripts/qa/tests/fault-proxy.test.mjs`.

## Results and what they mean

### Step and check statuses

| Status | Meaning |
| --- | --- |
| `PASS` | The automated check exited successfully, or you confirmed the expected result |
| `FAIL` | The check failed, or you saw something different |
| `BLOCKED` | The step could not be performed. It is **not** a pass |
| `SKIPPED` | The step needs a device this run did not use |
| `NOT RUN` | You quit before this step |

### Overall result

| Result | Exit code | Meaning | What to do |
| --- | --- | --- | --- |
| `PASS` | 0 | Everything that ran passed and no step is open | Keep the report |
| `FAIL` | 1 | At least one check or step failed | Read the report; fix; run again |
| `ERROR` | 1 | The script could not finish, or teardown left something behind | Read `Stopped because` or `Teardown` in the report |
| `INCOMPLETE` | 3 | Nothing failed, but a step is blocked, skipped or not run, the run was interrupted, or nothing was checked | Do not treat as accepted |
| (preflight) | 2 | A prerequisite is missing; no report is written | Fix the listed items |

The `smoke` checklist contains a two-device step, so a single-device run of it ends `INCOMPLETE`.

A `PASS` covers only the checks in that report. With `-SkipAutomated` or `-SkipManual`, the skipped part was not verified, and an emulator run is not physical-device evidence.

### The report file

`.qa\runs\<date-time>\report.md` contains the result, target, disposable project name, teardown outcome, the automated checks table (`Detail` shows the integration `selected=N passed=N`), the manual steps table, and the log lines for failed or blocked steps. It is rewritten after every step, so a partial report survives a crash (result `IN PROGRESS`).

## Console messages

| Message | Meaning |
| --- | --- |
| `Preflight OK` | All prerequisites found |
| `Preflight failed. Nothing was started:` | Fix each listed item |
| `typecheck    PASS (40s)` | Check name, outcome, duration |
| `selected=10 passed=10` | Integration tests chosen and passed; the numbers must match |
| `Device ready: usb` | Device verified and its log is being captured |
| `Backend healthy (project …)` | API answers on this computer |
| `Tunnel healthy: …` | API answers through HTTPS |
| `Metro ready` | The JavaScript bundle server is up |
| `Installed app reused (…)` | No build was needed |
| `App opened on emulator` | The app was launched; check that it loaded |
| `STOPPED: …` | A stage failed; the text names it and its log |
| `Teardown clean` | Everything this run started is gone |
| `Docker resources remain for …` | Inspect only that project with the printed commands |

## Logs and sharing

Each run has its own folder, `.qa\runs\<date-time>\` (ignored by Git).

| File | Contents |
| --- | --- |
| `backend.log` | API and database output, plus harness messages |
| `tunnel.log` | `cloudflared` output |
| `metro.log` | Metro bundler output |
| `fault-proxy.log` | `-Faults` runs: which reply was withheld (method, path, status) |
| `device-emulator.log`, `device-usb.log` | App JavaScript messages and Android crashes |
| `auto-<check>.log` | Full output of each automated check |
| `build-<name>.log` | Native build and instrumentation |
| `step-<id>.log` | Redacted lines from a failed or blocked step |
| `report.md`, `share.md` | The report, and the shareable version |

An API request line reads:

```text
level=INFO msg="http request" method=POST path=/api/v2/auth/setup/resume status=200 duration=12ms
```

| Status | Usual meaning |
| --- | --- |
| 200, 204 | Succeeded |
| 401, 403 | Not signed in, or refused (wrong password and unknown user look the same on purpose) |
| 409 | Conflict with the current state |
| 422, 400 | Invalid input |
| 429 | Rate limited or cooldown |
| 5xx | Server error: report it |

Whether a given status is correct depends on the step's expected result.

Two entries are normal in a passing run:

- `401` on `/api/v2/auth/bootstrap` before you sign in: there is no valid session for this new backend yet.
- `FATAL: terminating connection due to administrator command` from `postgres-1` at the end: teardown stopping the database while the API was still connected.

**Watching:** the second window shows all logs, labelled and redacted. Reopen it with `.\scripts\qa.ps1 logs`. Select text and press Enter to copy.

**Sharing:** `.\scripts\qa.ps1 share -Hide myusername` writes `share.md` (report plus the last 100 lines of each log) and copies it. Nothing is uploaded.

**Redaction** replaces tokens, passwords and secrets written as `name=value`, database URLs, recovery codes, IDs, emails, long keys, IP addresses (except local ones), the tunnel address, device serials and your Windows user name with markers such as `[token]` or `[id]`. It is pattern-based and **can miss things**, especially a username in free text. Read before pasting. The raw `*.log` files are not redacted; do not share them directly.

## Problems and fixes

| Symptom | Fix |
| --- | --- |
| `A previous run is still recorded` | `.\scripts\qa.ps1 down` |
| Window closed or Ctrl+C mid-run | `.\scripts\qa.ps1 down`. Prefer `q` to end early |
| `Port 8080/8081 is in use` | Close the other backend, proxy or Metro |
| `Phone is unauthorized` | Accept the prompt on the phone |
| Tunnel not ready | Check `tunnel.log` and the internet connection. A `%USERPROFILE%\.cloudflared\config.yaml` can block temporary tunnels |
| Install failed | The script never uninstalls. A differently signed app may already be installed; decide yourself whether to remove it, since that deletes its data |
| App shows an old saved profile | Each run has a new address and database. Remove only a profile you know is disposable |
| App cannot load the bundle | Check `metro.log`, then reload the app |

## Safety and limits

- Running `run` or `auto` writes to **disposable** Docker databases only: that is your authorization for those targets. It never uses a host, shared or production database.
- While a run is active the disposable API is reachable from the internet through the temporary address.
- The script never stages, commits or uninstalls apps, and never prunes Docker.
- Passing here does not prove that calls or audio work.
- The script's own tests: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\qa\tests\qa.Tests.ps1`. They use fake tools only.
