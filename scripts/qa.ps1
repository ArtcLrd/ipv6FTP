# One-command QA run. Full guide: docs/voice-architecture/qa-flow.md
# Uses only the disposable Docker harnesses; never targets a persistent database.
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [ValidateSet('run', 'preflight', 'auto', 'logs', 'share', 'down', 'expire', 'purge-status', 'fault', 'help')]
  [string]$Command = 'run',
  [Parameter(Position = 1)]
  [string]$Name,
  [ValidateSet('emulator', 'usb', 'both')]
  [string]$Target = 'emulator',
  [string]$Checklist = 'smoke',
  [ValidateSet('auto', 'always', 'skip')]
  [string]$Native = 'auto',
  [switch]$SkipAutomated,
  [switch]$SkipManual,
  [switch]$NoLogWindow,
  [switch]$Faults,
  [switch]$PurgeOff,
  [string[]]$Hide = @(),
  [string]$Avd = 'test_pixel',
  [string]$AndroidEnv = 'E:\AndroidEnv'
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'qa\Common.ps1')
. (Join-Path $PSScriptRoot 'qa\Logs.ps1')
. (Join-Path $PSScriptRoot 'qa\Environment.ps1')
. (Join-Path $PSScriptRoot 'qa\Checklist.ps1')

Initialize-Qa -Root (Split-Path $PSScriptRoot -Parent)

function Invoke-Run {
  param([switch]$AutomatedOnly, [switch]$CheckOnly)

  $doAutomated = -not $SkipAutomated
  $doDevices = -not $AutomatedOnly
  $plan = $null
  if ($doDevices -and -not $SkipManual) { $plan = Read-Checklist $Checklist }

  Write-Stage 'Preflight'
  $problems = @(Test-Preflight -Target $Target -Automated:$doAutomated -Devices:$doDevices -AndroidEnv $AndroidEnv -Avd $Avd -Faults:$Faults)
  if ($problems.Count) {
    Write-Host 'Preflight failed. Nothing was started:' -ForegroundColor Red
    $problems | ForEach-Object { Write-Host "  - $_" }
    return 2
  }
  Write-Host 'Preflight OK' -ForegroundColor Green
  if ($CheckOnly) { return 0 }

  $run = New-Run -Target $Target -Hide $Hide -Faults:$Faults -PurgeOff:$PurgeOff
  Write-Host "Run folder: $($run.Dir)"
  if (-not $NoLogWindow) { Open-LogWindow }

  try {
    if ($doAutomated) { Invoke-Automated $run }
    if ($doDevices) {
      Write-Stage 'Environment'
      Start-Devices -Run $run -Target $Target -Avd $Avd
      Start-Backend $run
      if ($run.Faults) { Start-FaultProxy $run }
      Start-Tunnel $run
      Start-Metro $run
      Invoke-Native -Run $run -Mode $Native
      Start-App $run
      if ($plan) {
        Write-Stage "Manual checklist: $($plan.title)"
        Invoke-Checklist -Run $run -Plan $plan
      }
    }
    $run.Completed = $true
  } catch {
    $run.Error = $_.Exception.Message
    Write-Host "STOPPED: $($run.Error)" -ForegroundColor Red
  } finally {
    Write-Stage 'Teardown'
    $run.Teardown = Stop-Environment
    $code = Complete-Run $run
  }
  return $code
}

$saved = Save-ProcessEnv
try {
  $code = 0
  switch ($Command) {
    'run' { $code = Invoke-Run }
    'preflight' { $code = Invoke-Run -CheckOnly }
    'auto' { $code = Invoke-Run -AutomatedOnly }
    'logs' { Show-Logs }
    'share' { $code = Invoke-Share }
    'down' {
      Enable-AndroidEnv $AndroidEnv
      if ((Stop-Environment) -ne 'clean') { $code = 1 }
    }
    'expire' { $code = Invoke-ExpireAccount $Name }
    'purge-status' { $code = Invoke-PurgeStatus $Name }
    'fault' { $code = Invoke-ArmFault $Name }
    'help' { Get-Content (Join-Path (Get-QaRoot) 'docs\voice-architecture\qa-flow.md') }
  }
} finally {
  Restore-ProcessEnv $saved
}
exit $code
