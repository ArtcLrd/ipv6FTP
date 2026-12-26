# Offline tests: every external tool is a fake. No Docker, database, device or network.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\qa\tests\qa.Tests.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) -Parent
$tmp = Join-Path ([IO.Path]::GetTempPath()) "qa-tests-$([guid]::NewGuid().ToString('N'))"
$script:failures = 0

function Assert {
  param([bool]$Condition, [string]$Message)
  if ($Condition) { Write-Host "  ok   $Message" }
  else { Write-Host "  FAIL $Message" -ForegroundColor Red; $script:failures++ }
}

# ---- fixture repository and fake tools ----
foreach ($folder in 'scripts', 'tools', 'backend', 'frontend\node_modules\expo\bin', 'frontend\android', 'docs') {
  New-Item -ItemType Directory -Force (Join-Path $tmp $folder) | Out-Null
}
Copy-Item (Join-Path $repo 'scripts\qa.ps1') (Join-Path $tmp 'scripts')
Copy-Item (Join-Path $repo 'scripts\qa') (Join-Path $tmp 'scripts') -Recurse
Set-Content (Join-Path $tmp 'frontend\node_modules\expo\bin\cli') 'fake'
Set-Content (Join-Path $tmp 'frontend\android\gradlew.bat') '@exit /b 0'
$testSources = Join-Path $tmp 'frontend\modules\voice-engine\android\src\androidTest\java'
New-Item -ItemType Directory -Force $testSources | Out-Null
foreach ($name in 'FirstTest', 'SecondTest') { Set-Content (Join-Path $testSources "$name.kt") 'package fake.pkg' }

$fake = @'
$tool = $args[0]
$rest = @($args | Select-Object -Skip 1)
$line = $rest -join ' '
$dir = $env:FAKE_DIR
# Fakes run concurrently, so retry rather than lose a recorded call.
for ($i = 0; $i -lt 50; $i++) {
  try { Add-Content (Join-Path $dir 'calls.log') "$tool $line" -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 100 }
}
function Wait-ForStop { for ($i = 0; $i -lt 600; $i++) { if (Test-Path (Join-Path $dir 'stopped')) { return }; Start-Sleep -Milliseconds 200 } }
switch ($tool) {
  'adb' {
    if ($line -eq 'devices') { 'List of devices attached'; if ($env:FAKE_PHONE) { "PHONE123`tdevice" }; "emulator-5554`tdevice" }
    elseif ($line -match 'sys\.boot_completed') { '1' }
    elseif ($line -match 'cpu\.abi') { 'x86_64' }
    elseif ($line -match 'pm path') { if (-not $env:FAKE_NO_APP) { 'package:/data/app/base.apk' } }
    elseif ($line -match 'logcat') { 'I/ReactNativeJS: [INFO] started password=hunter2secret'; Wait-ForStop }
  }
  'docker' {
    if ($line -match '^ps -q' -and (Test-Path (Join-Path $dir 'up')) -and -not (Test-Path (Join-Path $dir 'stopped'))) { 'abc123' }
    elseif ($line -match '^stop') { Set-Content (Join-Path $dir 'stopped') 1 }
    elseif ($line -match '^exec') { $null = @($input); 'UPDATE 1' }
  }
  'sh' {
    if ($line -match 'test-device-docker') {
      Set-Content (Join-Path $dir 'up') 1
      'level=INFO msg="http request" method=POST path=/api/v2/auth/setup/resume status=200'
      Wait-ForStop
    } elseif ($line -match 'test-integration') { 'selected=10 passed=10' }
    else { 'Device OK' }
  }
  'cloudflared' { 'INF |  https://quiet-river-test.z1.trycloudflare.com  |'; Wait-ForStop }
  'node' { 'Metro waiting'; Wait-ForStop }
  'curl' { if ($line -match '8081') { 'packager-status:running' } else { '{"status":"ok"}' } }
  'go' { if ($env:FAKE_GO_FAIL) { 'FAIL example'; exit 1 }; 'ok' }
  'npm' { 'ok' }
  'git' { }
}
exit 0
'@
$tools = Join-Path $tmp 'tools'
Set-Content (Join-Path $tools 'fake.ps1') $fake
foreach ($name in 'adb', 'docker', 'sh', 'cloudflared', 'node', 'curl', 'go', 'npm', 'git', 'emulator', 'java', 'gradlew') {
  Set-Content (Join-Path $tools "$name.cmd") "@powershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0fake.ps1`" $name %*" -Encoding ASCII
}

function Invoke-Qa {
  param([string[]]$Arguments, [string[]]$Answers = @())
  Remove-Item (Join-Path $tmp 'up'), (Join-Path $tmp 'stopped'), (Join-Path $tmp 'calls.log') -ErrorAction SilentlyContinue
  Set-Content (Join-Path $tmp 'answers.txt') $Answers
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmp 'scripts\qa.ps1') @Arguments -AndroidEnv (Join-Path $tmp 'none') 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  $runs = Join-Path $tmp '.qa\runs'
  $latest = if (Test-Path $runs) { Get-ChildItem $runs | Sort-Object Name | Select-Object -Last 1 }
  $report = if ($latest -and (Test-Path (Join-Path $latest.FullName 'report.md'))) { Get-Content (Join-Path $latest.FullName 'report.md') -Raw } else { '' }
  $calls = if (Test-Path (Join-Path $tmp 'calls.log')) { Get-Content (Join-Path $tmp 'calls.log') -Raw } else { '' }
  Start-Sleep -Seconds 1  # run folders are named to the second
  return [pscustomobject]@{ Code = $code; Out = ($output -join "`n"); Report = $report; Calls = $calls }
}

try {
  $env:IPV6FTP_QA_TOOLS = $tools
  $env:IPV6FTP_QA_ANSWERS = Join-Path $tmp 'answers.txt'
  $env:IPV6FTP_QA_CLIPBOARD = Join-Path $tmp 'clipboard.txt'
  $env:FAKE_DIR = $tmp
  $env:JAVA_HOME = $tmp
  Remove-Item Env:\ANDROID_SERIAL -ErrorAction SilentlyContinue

  Write-Host 'Redaction'
  . (Join-Path $repo 'scripts\qa\Common.ps1')
  $secrets = @(
    'Authorization: Bearer abc.def.ghi', 'password=hunter2secret', '"refresh_token":"r4nd0mvalue"',
    'postgres://app:s3cretpw@postgres:5432/db', 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ',
    'id 123e4567-e89b-12d3-a456-426614174000', 'mail someone@example.com', 'https://a-b-c.trycloudflare.com', 'https://d-e-f.z1.trycloudflare.com', 'peer 203.0.113.9',
    'Key (username)=(alice_01) already exists', 'user bob_qa signed in'
  ) -join "`n"
  $clean = Protect-Text $secrets @('bob_qa')
  foreach ($secret in 'abc.def.ghi', 'hunter2secret', 'r4nd0mvalue', 's3cretpw', 'ABCD-EFGH', '123e4567', 'someone@', 'a-b-c', 'd-e-f', '203.0.113.9', 'alice_01', 'bob_qa') {
    Assert (-not $clean.Contains($secret)) "removes $secret"
  }
  $safe = 'level=INFO msg="http request" method=POST path=/api/v2/account/recovery-codes status=200 duration=1.5ms host=127.0.0.1 project=ipv6ftp-dev-0123456789abcdef'
  Assert ((Protect-Text $safe) -eq $safe) 'keeps method, path, status and project name'

  Write-Host 'Overall result'
  . (Join-Path $repo 'scripts\qa\Checklist.ps1')
  function New-Fake {
    param([string[]]$Steps = @(), [bool]$Completed = $true)
    [pscustomobject]@{
      Steps = @($Steps | ForEach-Object { [pscustomobject]@{ Status = $_ } })
      Automated = @(); Error = ''; Teardown = 'clean'; Completed = $Completed
    }
  }
  Assert ((Get-RunResult (New-Fake -Completed $false)) -eq 'INCOMPLETE') 'interrupted before any check is not a pass'
  Assert ((Get-RunResult (New-Fake -Steps 'PASS' -Completed $false)) -eq 'INCOMPLETE') 'interrupted after a passed step is not a pass'
  Assert ((Get-RunResult (New-Fake)) -eq 'INCOMPLETE') 'a run that checked nothing is not a pass'
  Assert ((Get-RunResult (New-Fake -Steps 'PASS')) -eq 'PASS') 'a completed run with passing steps passes'

  Write-Host 'Full run, all steps pass'
  $r = Invoke-Qa @('run', '-Target', 'emulator', '-NoLogWindow') @('p', 'p', 'p')
  Assert ($r.Code -eq 3) "exit 3 because the two-device step is skipped (got $($r.Code))"
  Assert ($r.Report -match 'Result: \*\*INCOMPLETE') 'report says INCOMPLETE'
  Assert ($r.Report -match 'selected=10 passed=10') 'report records the integration counts'
  Assert ($r.Report -match 'Teardown: clean') 'teardown clean'
  Assert ($r.Calls -match 'docker stop abc123') 'stops the run containers'
  Assert ($r.Calls -match 'reverse --remove tcp:8081') 'removes the reverse mapping it added'
  Assert (-not (Test-Path (Join-Path $tmp '.qa\state.json'))) 'state file removed'
  if ($r.Code -ne 3) { Write-Host $r.Out }

  Write-Host 'Both devices, a failed step and copied logs'
  $env:FAKE_PHONE = '1'
  $r = Invoke-Qa @('run', '-Target', 'both', '-SkipAutomated', '-NoLogWindow') @('p', 'c', 'f', 'Saw an error', 'p', 'p')
  Assert ($r.Code -eq 1) "exit 1 on a failed step (got $($r.Code))"
  Assert ($r.Report -match 'S2 \| .* \| FAIL \| Saw an error') 'records the failure and note'
  Assert ($r.Report -match 'S4 \| .* \| PASS') 'runs the two-device step'
  Assert (-not $r.Report.Contains('hunter2secret')) 'report logs are redacted'
  Assert ($r.Calls -notmatch 'sh .*test-integration') '-SkipAutomated skips the harness'
  if ($r.Code -ne 1) { Write-Host $r.Out }
  Remove-Item Env:\FAKE_PHONE

  Write-Host 'Native build with a single device'
  $r = Invoke-Qa @('run', '-SkipAutomated', '-SkipManual', '-NoLogWindow', '-Native', 'always')
  Assert ($r.Calls -match 'gradlew app:assembleDebug') '-Native always builds for one device'
  Assert ($r.Calls -match 'adb -s emulator-5554 install -r') 'installs it'
  Assert ($r.Report -match 'module-tests-emulator \| PASS') 'runs the native tests'
  Assert ($r.Calls -match 'class=fake\.pkg\.FirstTest,fake\.pkg\.SecondTest') 'names the test classes'
  $env:FAKE_NO_APP = '1'
  $r = Invoke-Qa @('run', '-SkipAutomated', '-SkipManual', '-NoLogWindow')
  Assert ($r.Calls -match 'adb -s emulator-5554 install -r') 'installs a missing app on one device'
  Remove-Item Env:\FAKE_NO_APP

  Write-Host 'Quit early'
  $r = Invoke-Qa @('run', '-SkipAutomated', '-NoLogWindow') @('q')
  Assert ($r.Code -eq 3 -and $r.Report -match 'NOT RUN') 'remaining steps are NOT RUN'
  Assert ($r.Report -match 'Teardown: clean') 'still tears down'

  Write-Host 'Failing automated check'
  $env:FAKE_GO_FAIL = '1'
  $r = Invoke-Qa @('run', '-NoLogWindow')
  Assert ($r.Code -eq 1 -and $r.Report -match 'go-test \| FAIL') 'stops with FAIL'
  Assert ($r.Calls -notmatch 'test-device-docker') 'never starts the environment'
  Assert (-not (Test-Path (Join-Path $tmp '.qa\state.json'))) 'state file removed'
  Remove-Item Env:\FAKE_GO_FAIL

  Write-Host 'Share'
  $r = Invoke-Qa @('share')
  $shared = Get-Content $env:IPV6FTP_QA_CLIPBOARD -Raw
  Assert ($r.Code -eq 0 -and $shared -match '# QA run') 'copies the report'

  Write-Host 'Preflight problems'
  $r = Invoke-Qa @('preflight', '-Target', 'usb')
  Assert ($r.Code -eq 2 -and $r.Out -match 'No USB phone') 'reports the missing phone'
  Assert ($r.Calls -notmatch 'test-device-docker') 'starts nothing'

  Write-Host 'Fault proxy and purge switch'
  $r = Invoke-Qa @('run', '-SkipAutomated', '-SkipManual', '-NoLogWindow', '-Faults', '-PurgeOff')
  Assert ($r.Calls -match 'node .*fault-proxy\.mjs.* 8090 8080') '-Faults starts the proxy'
  Assert ($r.Calls -match 'cloudflared .*127\.0\.0\.1:8090') 'the tunnel points at the proxy'
  Assert ($r.Report -match 'Fault proxy: on; account purge: off') 'report records both switches'
  $r = Invoke-Qa @('run', '-SkipAutomated', '-SkipManual', '-NoLogWindow')
  Assert ($r.Calls -notmatch 'fault-proxy') 'no proxy by default'
  Assert ($r.Calls -match 'cloudflared .*127\.0\.0\.1:8080') 'the tunnel points at the API by default'
  $r = Invoke-Qa @('fault', 'refresh')
  Assert ($r.Code -ne 0) 'fault refuses outside an active run'

  Write-Host 'Data helper without a run'
  $r = Invoke-Qa @('expire', 'someuser')
  Assert ($r.Code -ne 0 -and $r.Calls -notmatch 'docker exec') 'refuses outside an active run'
} finally {
  Set-Content (Join-Path $tmp 'stopped') 1
  Start-Sleep -Seconds 1
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

if ($script:failures) { Write-Host "$($script:failures) assertion(s) failed" -ForegroundColor Red; exit 1 }
Write-Host 'All offline QA script tests passed' -ForegroundColor Green
