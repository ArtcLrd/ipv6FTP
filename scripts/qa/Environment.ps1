# Preflight, automated checks, the disposable environment, devices and teardown.

$script:AppId = 'com.olanjwal.frontend'

function Enable-AndroidEnv {
  param([string]$AndroidEnv)
  $script = Join-Path $AndroidEnv 'env.ps1'
  if (Test-Path $script) { . $script | Out-Null }
}

function Get-AdbDevices {
  $result = Invoke-Tool 'adb' @('devices')
  if ($result.Code -ne 0) { return @() }
  foreach ($line in $result.Lines) {
    if ($line -match '^(\S+)\s+(device|unauthorized|offline)\b') {
      [pscustomobject]@{ Serial = $Matches[1]; State = $Matches[2]; Emulator = $Matches[1] -like 'emulator-*' }
    }
  }
}

function Test-PortBusy {
  param([int]$Port)
  if ($env:IPV6FTP_QA_TOOLS) { return $false }
  return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

# Returns every problem at once. Changes nothing apart from starting the adb server.
function Test-Preflight {
  param([string]$Target, [switch]$Automated, [switch]$Devices, [string]$AndroidEnv, [string]$Avd, [switch]$Faults)
  $root = Get-QaRoot
  if (Get-State) { 'A previous run is still recorded. Run: .\scripts\qa.ps1 down' }

  $tools = @('sh', 'docker')
  if ($Automated) { $tools += 'npm', 'go' }
  if ($Devices) { $tools += 'node', 'cloudflared', 'curl' }
  foreach ($tool in $tools) { if (-not (Get-Tool $tool)) { "$tool was not found" } }

  if ((Get-Tool 'docker') -and (Invoke-Tool 'docker' @('info')).Code -ne 0) { 'Docker is not running: start Docker Desktop' }
  if ($Automated -and -not (Test-Path (Join-Path $root 'frontend\node_modules'))) { 'frontend\node_modules is missing: run npm ci in frontend\' }
  if (-not $Devices) { return }

  Enable-AndroidEnv $AndroidEnv
  if (-not (Test-Path (Join-Path $root 'frontend\node_modules\expo\bin\cli'))) { 'Expo CLI is missing: run npm ci in frontend\' }
  if (-not (Test-Path (Join-Path $root 'frontend\android\gradlew.bat'))) { 'frontend\android is missing: generate the native project first' }
  if (-not ($env:JAVA_HOME -or (Get-Tool 'java'))) { 'Java 17 was not found: set JAVA_HOME' }
  if (-not (Get-Tool 'adb')) { "adb was not found: check $AndroidEnv\env.ps1"; return }
  $ports = @(8080, 8081)
  if ($Faults) { $ports += 8090 }
  foreach ($port in $ports) { if (Test-PortBusy $port) { "Port $port is in use: stop the other server or Metro first" } }

  $found = @(Get-AdbDevices)
  if ($Target -ne 'emulator') {
    $phones = @($found | Where-Object { -not $_.Emulator -and $_.Serial -notlike '*:*' })
    if ($env:ANDROID_SERIAL) { $phones = @($phones | Where-Object { $_.Serial -eq $env:ANDROID_SERIAL }) }
    if (-not $phones.Count) { 'No USB phone found: connect it, enable USB debugging and unlock it' }
    elseif ($phones.Count -gt 1) { 'More than one phone attached: set $env:ANDROID_SERIAL to choose one' }
    elseif ($phones[0].State -ne 'device') { "Phone is $($phones[0].State): accept the USB debugging prompt or reconnect" }
  }
  if ($Target -ne 'usb' -and -not @($found | Where-Object { $_.Emulator }).Count -and -not (Get-Tool 'emulator')) {
    "No emulator is running and the emulator program was not found (AVD $Avd)"
  }
}

function New-Run {
  param([string]$Target, [string[]]$Hide, [switch]$Faults, [switch]$PurgeOff)
  $id = Get-Date -Format 'yyyyMMdd-HHmmss'
  $dir = Join-Path (Get-QaRoot) ".qa\runs\$id"
  New-Item -ItemType Directory -Force $dir | Out-Null
  foreach ($term in $Hide) { Add-HiddenTerm $dir $term }
  $bytes = New-Object byte[] 8
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $suffix = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  Save-State ([pscustomobject]@{ runDir = $dir; suffix = $suffix; project = ''; processes = @(); devices = @(); emulator = ''; faults = [bool]$Faults })
  return [pscustomobject]@{
    Id = $id; Dir = $dir; Target = $Target; Suffix = $suffix; Project = "ipv6ftp-dev-$suffix"; Url = ''
    Faults = [bool]$Faults; PurgeOff = [bool]$PurgeOff
    Devices = @(); Automated = New-Object Collections.ArrayList; Steps = New-Object Collections.ArrayList
    Error = ''; Teardown = 'not run'; Completed = $false
  }
}

# ---- automated checks ----

function Invoke-Check {
  param($Run, [string]$Label, [string]$ToolName, [string]$Arguments, [string]$Folder)
  $log = Join-Path $Run.Dir "auto-$Label.log"
  Write-Host ("  {0,-12} running..." -f $Label) -NoNewline
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $process = Start-Logged $ToolName $Arguments $log (Join-Path (Get-QaRoot) $Folder)
  Add-StateProcess "check-$Label" $process
  $process.WaitForExit()
  $seconds = [int]$clock.Elapsed.TotalSeconds
  $status = if ($process.ExitCode -eq 0) { 'PASS' } else { 'FAIL' }
  $detail = ''
  $text = (Read-LogFrom $log 0).Text
  if ($text -match 'selected=\d+ passed=\d+') { $detail = $Matches[0] }
  $color = if ($status -eq 'PASS') { 'Green' } else { 'Red' }
  Write-Host ("`r  {0,-12} {1} ({2}s) {3}      " -f $Label, $status, $seconds, $detail) -ForegroundColor $color
  $null = $Run.Automated.Add([pscustomobject]@{ Name = $Label; Status = $status; Seconds = $seconds; Detail = $detail })
  if ($status -ne 'PASS') { throw "Automated check '$Label' failed (exit $($process.ExitCode)). Log: $log" }
}

function Invoke-Automated {
  param($Run)
  Write-Stage 'Automated checks'
  $env:GOTOOLCHAIN = 'local'  # never download a toolchain
  Invoke-Check $Run 'typecheck' 'npm' 'run typecheck' 'frontend'
  Invoke-Check $Run 'jest' 'npm' 'test -- --ci' 'frontend'
  Invoke-Check $Run 'go-test' 'go' 'test ./internal/...' 'backend'
  Invoke-Check $Run 'go-vet' 'go' 'vet -tags=integration ./internal/...' 'backend'
  Invoke-Check $Run 'integration' 'sh' 'scripts/test-integration-docker.sh' 'backend'
}

# ---- devices ----

function Start-Devices {
  param($Run, [string]$Target, [string]$Avd)
  $devices = @()
  if ($Target -ne 'usb') {
    $emulator = @(Get-AdbDevices | Where-Object { $_.Emulator }) | Select-Object -First 1
    $startedHere = -not $emulator
    if ($startedHere) {
      Write-Host "Starting emulator $Avd..."
      $process = Start-Process (Get-Tool 'emulator') -ArgumentList "-avd $Avd -gpu host -no-boot-anim" -PassThru
      $null = $process.Handle
      Add-StateProcess 'emulator' $process
    }
    $deadline = (Get-Date).AddMinutes(5)
    do {
      if ((Get-Date) -gt $deadline) { throw 'Emulator did not finish booting within 5 minutes' }
      $emulator = @(Get-AdbDevices | Where-Object { $_.Emulator -and $_.State -eq 'device' }) | Select-Object -First 1
      $booted = $emulator -and ((Invoke-Tool 'adb' @('-s', $emulator.Serial, 'shell', 'getprop', 'sys.boot_completed')).Lines -contains '1')
      if (-not $booted) { Start-Sleep -Seconds 3 }
    } until ($booted)
    if ($startedHere) { $state = Get-State; $state.emulator = $emulator.Serial; Save-State $state }
    $devices += [pscustomobject]@{ Kind = 'emulator'; Serial = $emulator.Serial }
  }
  if ($Target -ne 'emulator') {
    $phone = @(Get-AdbDevices | Where-Object { -not $_.Emulator -and $_.Serial -notlike '*:*' -and (-not $env:ANDROID_SERIAL -or $_.Serial -eq $env:ANDROID_SERIAL) }) | Select-Object -First 1
    if (-not $phone) { throw 'The USB phone is no longer connected' }
    $previous = $env:ANDROID_SERIAL
    $env:ANDROID_SERIAL = $phone.Serial
    $check = Invoke-Tool 'sh' @((Join-Path (Get-QaRoot) 'frontend/scripts/android-device.sh').Replace('\', '/'), 'check')
    $env:ANDROID_SERIAL = $previous
    if ($check.Code -ne 0) { throw "Phone check failed: $($check.Lines -join ' ')" }
    $devices += [pscustomobject]@{ Kind = 'usb'; Serial = $phone.Serial }
  }
  $Run.Devices = $devices
  foreach ($device in $devices) {
    Add-HiddenTerm $Run.Dir $device.Serial
    $log = Join-Path $Run.Dir "device-$($device.Kind).log"
    $arguments = "-s $($device.Serial) logcat -v time -T 1 ReactNativeJS:V ReactNative:W AndroidRuntime:E `"*:S`""
    Add-StateProcess "logcat-$($device.Kind)" (Start-Logged 'adb' $arguments $log $Run.Dir)
    Write-Host "Device ready: $($device.Kind)"
  }
}

# ---- backend, tunnel, Metro ----

function Wait-Until {
  param([scriptblock]$Ready, $Process, [string]$What, [int]$Seconds, [string]$Log)
  $deadline = (Get-Date).AddSeconds($Seconds)
  while (-not (& $Ready)) {
    if ($Process.HasExited) { throw "$What exited early. Log: $Log" }
    if ((Get-Date) -gt $deadline) { throw "$What was not ready after $Seconds seconds. Log: $Log" }
    Start-Sleep -Seconds 2
  }
}

function Test-Url {
  param([string]$Url, [string]$Expect)
  $result = Invoke-Tool 'curl' @('--silent', '--fail', '--max-time', '5', $Url)
  return $result.Code -eq 0 -and ($result.Lines -join '') -match $Expect
}

function Start-Backend {
  param($Run)
  Write-Host 'Starting disposable backend (first build can take several minutes)...'
  $env:IPV6FTP_DEVICE_PROJECT_SUFFIX = $Run.Suffix
  # Always set, so a value left in the caller's shell cannot change a run.
  $env:IPV6FTP_DEVICE_PURGE_ENABLED = if ($Run.PurgeOff) { 'false' } else { 'true' }
  $state = Get-State
  $state.project = $Run.Project
  Save-State $state
  $log = Join-Path $Run.Dir 'backend.log'
  $process = Start-Logged 'sh' 'scripts/test-device-docker.sh' $log (Join-Path (Get-QaRoot) 'backend')
  Add-StateProcess 'backend' $process
  Wait-Until { Test-Url 'http://127.0.0.1:8080/healthz' 'ok' } $process 'Backend' 900 $log
  Write-Host "Backend healthy (project $($Run.Project))"
}

function Start-FaultProxy {
  param($Run)
  $log = Join-Path $Run.Dir 'fault-proxy.log'
  $script = Join-Path (Get-QaRoot) 'scripts\qa\fault-proxy.mjs'
  $armFile = Join-Path $Run.Dir 'fault.armed'
  $process = Start-Logged 'node' ('"{0}" "{1}" 8090 8080' -f $script, $armFile) $log $Run.Dir
  Add-StateProcess 'fault-proxy' $process
  Wait-Until { Test-Url 'http://127.0.0.1:8090/healthz' 'ok' } $process 'Fault proxy' 30 $log
  Write-Host 'Fault proxy ready'
}

function Start-Tunnel {
  param($Run)
  $log = Join-Path $Run.Dir 'tunnel.log'
  $port = if ($Run.Faults) { 8090 } else { 8080 }
  $process = Start-Logged 'cloudflared' "tunnel --no-autoupdate --url http://127.0.0.1:$port" $log $Run.Dir
  Add-StateProcess 'tunnel' $process
  $pattern = 'https://(?!api\.)(?:[a-z0-9-]+\.)+trycloudflare\.com'
  Wait-Until { (Read-LogFrom $log 0).Text -match $pattern } $process 'Tunnel' 60 $log
  $Run.Url = [regex]::Match((Read-LogFrom $log 0).Text, $pattern).Value
  Wait-Until { Test-Url "$($Run.Url)/healthz" 'ok' } $process 'Tunnel health check' 120 $log
  Write-Host "Tunnel healthy: $($Run.Url)"
}

function Start-Metro {
  param($Run)
  $log = Join-Path $Run.Dir 'metro.log'
  $env:EXPO_PUBLIC_BACKEND_URL = $Run.Url
  # --clear makes Metro pick up this run's backend address instead of a cached one.
  $process = Start-Logged 'node' 'node_modules/expo/bin/cli start --port 8081 --clear' $log (Join-Path (Get-QaRoot) 'frontend')
  Add-StateProcess 'metro' $process
  Wait-Until { Test-Url 'http://127.0.0.1:8081/status' 'packager-status:running' } $process 'Metro' 180 $log
  Write-Host 'Metro ready'
}

# ---- native build and app launch ----

function Invoke-Gradle {
  param($Run, [string]$Label, [string]$Arguments, [string]$Serial)
  $folder = Join-Path (Get-QaRoot) 'frontend\android'
  $log = Join-Path $Run.Dir "build-$Label.log"
  Write-Host "  $Label..." -NoNewline
  $previous = $env:ANDROID_SERIAL
  if ($Serial) { $env:ANDROID_SERIAL = $Serial }
  $process = Start-Logged 'gradlew' $Arguments $log $folder -Path $(if ($env:IPV6FTP_QA_TOOLS) { Get-Tool 'gradlew' } else { Join-Path $folder 'gradlew.bat' })
  Add-StateProcess "gradle-$Label" $process
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $process.WaitForExit()
  $seconds = [int]$clock.Elapsed.TotalSeconds
  $env:ANDROID_SERIAL = $previous
  $status = if ($process.ExitCode -eq 0) { 'PASS' } else { 'FAIL' }
  Write-Host " $status (${seconds}s)"
  $null = $Run.Automated.Add([pscustomobject]@{ Name = $Label; Status = $status; Seconds = $seconds; Detail = '' })
  if ($status -ne 'PASS') { throw "$Label failed. Log: $log" }
}

function Invoke-Native {
  param($Run, [string]$Mode)
  if ($Mode -eq 'skip') { return }
  $changed = $Mode -eq 'always'
  if ($Mode -eq 'auto') {
    $status = Invoke-Tool 'git' @('-C', (Get-QaRoot), 'status', '--porcelain', '--', 'frontend/modules', 'frontend/app.json', 'frontend/package.json')
    $changed = $status.Code -ne 0 -or @($status.Lines | Where-Object { $_ }).Count -gt 0
  }
  $missing = @($Run.Devices | Where-Object {
    -not ((Invoke-Tool 'adb' @('-s', $_.Serial, 'shell', 'pm', 'path', $script:AppId)).Lines -match '^package:')
  })
  # The outer @() matters: PowerShell 5.1 unwraps a one-item result, which then has no Count.
  $install = @(if ($changed) { $Run.Devices } else { $missing })
  if (-not $install.Count) { Write-Host 'Installed app reused (no uncommitted native changes)'; return }

  $abis = @($install | ForEach-Object {
    (Invoke-Tool 'adb' @('-s', $_.Serial, 'shell', 'getprop', 'ro.product.cpu.abi')).Lines | Select-Object -First 1
  } | Where-Object { $_ } | Sort-Object -Unique)
  $arch = if ($abis.Count) { " -PreactNativeArchitectures=$($abis -join ',')" } else { '' }
  Invoke-Gradle $Run 'app-build' "app:assembleDebug$arch"
  $apk = Join-Path (Get-QaRoot) 'frontend\android\app\build\outputs\apk\debug\app-debug.apk'
  foreach ($device in $install) {
    $result = Invoke-Tool 'adb' @('-s', $device.Serial, 'install', '-r', $apk)
    if ($result.Code -ne 0) { throw "Install on $($device.Kind) failed; app data was left untouched: $($result.Lines -join ' ')" }
    Write-Host "  installed on $($device.Kind)"
  }
  if ($changed) {
    # Name the classes: without this the legacy test runner scans the whole APK during
    # startup, and Android 14+ kills the process for taking too long.
    $sources = Join-Path (Get-QaRoot) 'frontend\modules\voice-engine\android\src\androidTest\java'
    $classes = @(Get-ChildItem $sources -Recurse -Filter '*Test.kt' -ErrorAction SilentlyContinue | ForEach-Object {
      $package = (Select-String -Path $_.FullName -Pattern '^package\s+([\w.]+)' | Select-Object -First 1).Matches[0].Groups[1].Value
      "$package.$($_.BaseName)"
    })
    $filter = if ($classes.Count) { " -Pandroid.testInstrumentationRunnerArguments.class=$($classes -join ',')" } else { '' }
    foreach ($device in $Run.Devices) {
      Invoke-Gradle $Run "module-tests-$($device.Kind)" ":ipv6ftp-voice-engine:connectedDebugAndroidTest$filter" $device.Serial
    }
  }
}

function Start-App {
  param($Run)
  foreach ($device in $Run.Devices) {
    $mappings = (Invoke-Tool 'adb' @('-s', $device.Serial, 'reverse', '--list')).Lines -join "`n"
    if ($mappings -notmatch 'tcp:8081 tcp:8081') {
      if ($mappings -match 'tcp:8081 ') { throw "Another reverse mapping uses port 8081 on $($device.Kind)" }
      if ((Invoke-Tool 'adb' @('-s', $device.Serial, 'reverse', 'tcp:8081', 'tcp:8081')).Code -ne 0) { throw "Could not connect $($device.Kind) to Metro" }
      $state = Get-State
      $state.devices = @($state.devices) + $device.Serial
      Save-State $state
    }
    $null = Invoke-Tool 'adb' @('-s', $device.Serial, 'shell', 'am', 'force-stop', $script:AppId)
    $launch = Invoke-Tool 'adb' @('-s', $device.Serial, 'shell', 'monkey', '-p', $script:AppId, '-c', 'android.intent.category.LAUNCHER', '1')
    if ($launch.Code -ne 0) { throw "Could not open the app on $($device.Kind)" }
    Write-Host "App opened on $($device.Kind)"
  }
}

# ---- teardown ----

function Get-OwnProcess {
  param($Entry)
  $process = Get-Process -Id $Entry.pid -ErrorAction SilentlyContinue
  if ($process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $Entry.started) { return $process }
  return $null
}

function Stop-Tree {
  param($Entry)
  if (Get-OwnProcess $Entry) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & taskkill.exe /PID $Entry.pid /T /F 2>&1 | Out-Null
    $ErrorActionPreference = $previous
  }
}

function Get-ProjectResources {
  param([string]$Project)
  $label = "label=com.docker.compose.project=$Project"
  foreach ($query in @(@('ps', '-aq'), @('network', 'ls', '-q'), @('volume', 'ls', '-q'))) {
    $result = Invoke-Tool 'docker' ($query + @('--filter', $label))
    if ($result.Code -ne 0) { 'unverified' } else { $result.Lines | Where-Object { $_ } }
  }
}

# Stops only what the recorded run started. Returns 'clean' or a description.
function Stop-Environment {
  $state = Get-State
  if (-not $state) { Write-Host 'Nothing to stop.'; return 'clean' }
  $problems = @()

  foreach ($serial in @($state.devices)) {
    if ($serial) { $null = Invoke-Tool 'adb' @('-s', $serial, 'reverse', '--remove', 'tcp:8081') }
  }
  $backend = @($state.processes | Where-Object { $_.role -eq 'backend' }) | Select-Object -First 1
  foreach ($entry in @($state.processes | Where-Object { $_.role -ne 'backend' -and $_.role -ne 'emulator' })) { Stop-Tree $entry }

  if ($state.project) {
    if ($state.project -notmatch '^ipv6ftp-dev-[a-f0-9]+$') { $problems += 'recorded project name is invalid' }
    else {
      # Stopping the containers makes the harness script run its own scoped cleanup.
      $ids = @((Invoke-Tool 'docker' @('ps', '-q', '--filter', "label=com.docker.compose.project=$($state.project)")).Lines | Where-Object { $_ })
      if ($ids.Count) { $null = Invoke-Tool 'docker' (@('stop') + $ids) }
      if ($backend) {
        $process = Get-OwnProcess $backend
        if ($process -and $ids.Count) { $null = $process.WaitForExit(120000) }
        Stop-Tree $backend
      }
      $left = @(Get-ProjectResources $state.project)
      if ($left.Count) {
        $problems += "Docker resources remain for $($state.project)"
        Write-Host "Inspect only this project, then remove what you confirm is its own:" -ForegroundColor Yellow
        Write-Host "  docker ps -a --filter label=com.docker.compose.project=$($state.project)"
        Write-Host "  docker network ls --filter label=com.docker.compose.project=$($state.project)"
      }
    }
  }

  if ($state.emulator) { $null = Invoke-Tool 'adb' @('-s', $state.emulator, 'emu', 'kill') }
  elseif (@($state.processes | Where-Object { $_.role -eq 'emulator' }).Count) {
    @($state.processes | Where-Object { $_.role -eq 'emulator' }) | ForEach-Object { Stop-Tree $_ }
  }

  if ($problems.Count) {
    Write-Host ($problems -join '; ') -ForegroundColor Red
    return ($problems -join '; ')
  }
  Remove-State
  Write-Host 'Teardown clean' -ForegroundColor Green
  return 'clean'
}

# ---- disposable test-data helpers ----

# Arms one lost response in the running fault proxy.
function Invoke-ArmFault {
  param([string]$Fault)
  if ($Fault -cnotin 'reset', 'activate', 'refresh') { throw 'Give a fault: .\scripts\qa.ps1 fault <reset|activate|refresh>' }
  $state = Get-State
  if (-not $state -or -not $state.faults) { throw 'No run with -Faults is active. This command only works while such a run is open.' }
  Set-Content -Path (Join-Path $state.runDir 'fault.armed') -Value $Fault -Encoding ASCII
  Write-Host "Armed: the next successful '$Fault' request reaches the API, and its reply is withheld once."
  return 0
}

function Invoke-QaSql {
  param([string]$Username, [string]$Sql)
  if ($Username -notmatch '^[A-Za-z0-9_.-]{3,64}$') { throw 'Give a disposable username: .\scripts\qa.ps1 expire <username>' }
  $state = Get-State
  if (-not $state -or $state.project -notmatch '^ipv6ftp-dev-[a-f0-9]+$') { throw 'No run is active. This command only works while a run is open.' }
  $containers = @((Invoke-Tool 'docker' @('ps', '-q', '--filter', "label=com.docker.compose.project=$($state.project)", '--filter', 'label=com.docker.compose.service=postgres')).Lines | Where-Object { $_ })
  if ($containers.Count -ne 1) { throw 'The run database container was not found' }
  Add-HiddenTerm $state.runDir $Username
  $result = Invoke-Tool 'docker' @('exec', '-i', $containers[0], 'psql', '-X', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-v', "qa_name=$Username", '-U', 'postgres', '-d', 'ipv6ftp_device') -InputText $Sql
  if ($result.Code -ne 0) { throw "Database command failed: $($result.Lines -join ' ')" }
  return $result.Lines
}

function Invoke-ExpireAccount {
  param([string]$Username)
  $lines = Invoke-QaSql $Username @'
UPDATE iam.accounts
   SET deletion_requested_at = now() - interval '8 days',
       deletion_deadline = now() - interval '1 minute'
 WHERE username = :'qa_name' AND deletion_deadline IS NOT NULL;
'@
  if ($lines -contains 'UPDATE 1') { Write-Host 'UPDATE 1: the pending deletion is now past its deadline. Wait about two minutes, then run purge-status.'; return 0 }
  Write-Host "$($lines -join ' '): nothing changed. The account must exist and have a pending deletion." -ForegroundColor Yellow
  return 1
}

function Invoke-PurgeStatus {
  param([string]$Username)
  $lines = Invoke-QaSql $Username @'
SELECT 'account_removed=' || (NOT EXISTS (SELECT 1 FROM iam.accounts WHERE username = :'qa_name'))::text
    || ' name_retired=' || EXISTS (SELECT 1 FROM iam.username_reservations
         WHERE canonical = lower(:'qa_name') AND kind = 'retired' AND principal_id IS NULL)::text;
'@
  Write-Host ($lines -join ' ')
  return 0
}
