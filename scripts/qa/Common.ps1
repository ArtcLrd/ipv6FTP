# Paths, tool lookup, child processes, run state and redaction.

function Initialize-Qa {
  param([string]$Root)
  $script:QaRoot = $Root
  $script:QaHome = Join-Path $Root '.qa'
  $script:StateFile = Join-Path $script:QaHome 'state.json'
}

function Get-QaRoot { $script:QaRoot }

function Write-Stage {
  param([string]$Text)
  Write-Host ''
  Write-Host "== $Text ==" -ForegroundColor Cyan
}

# IPV6FTP_QA_TOOLS points at a folder of fake tools for the offline tests.
function Get-Tool {
  param([string]$ToolName)
  if ($env:IPV6FTP_QA_TOOLS) {
    $fake = Join-Path $env:IPV6FTP_QA_TOOLS "$ToolName.cmd"
    if (Test-Path $fake) { return $fake }
    return $null
  }
  if ($ToolName -eq 'sh') {
    # Plain "bash" on Windows is usually WSL, so use the shell shipped with Git.
    $git = Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($git) {
      $candidate = Join-Path (Split-Path (Split-Path $git.Source -Parent) -Parent) 'bin\sh.exe'
      if (Test-Path $candidate) { return $candidate }
    }
    $found = Get-Command sh.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }
    return $null
  }
  $file = switch ($ToolName) {
    'npm' { 'npm.cmd' }
    default { "$ToolName.exe" }
  }
  $found = Get-Command $file -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  return $null
}

# Runs a short command and returns its exit code and output lines.
function Invoke-Tool {
  param([string]$ToolName, [string[]]$Arguments, [string]$InputText)
  $exe = Get-Tool $ToolName
  if (-not $exe) { return [pscustomobject]@{ Code = 127; Lines = @("$ToolName not found") } }
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($InputText) { $output = $InputText | & $exe @Arguments 2>&1 }
    else { $output = & $exe @Arguments 2>&1 }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  $lines = @($output | ForEach-Object { "$_".TrimEnd() })
  return [pscustomobject]@{ Code = $code; Lines = $lines }
}

# Starts a command with stdout and stderr merged into one log file.
function Start-Logged {
  param([string]$ToolName, [string]$Arguments, [string]$Log, [string]$WorkingDirectory, [string]$Path)
  if (-not $Path) { $Path = Get-Tool $ToolName }
  if (-not $Path) { throw "$ToolName not found" }
  $line = "/d /s /c `"`"$Path`" $Arguments > `"$Log`" 2>&1`""
  $process = Start-Process -FilePath $env:ComSpec -ArgumentList $line -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -PassThru
  $null = $process.Handle  # without this PowerShell 5.1 loses the exit code
  return $process
}

# ---- run state ----

function Save-State {
  param($State)
  New-Item -ItemType Directory -Force $script:QaHome | Out-Null
  $State | ConvertTo-Json -Depth 6 | Set-Content -Path $script:StateFile -Encoding UTF8
}

function Get-State {
  if (-not (Test-Path $script:StateFile)) { return $null }
  return Get-Content $script:StateFile -Raw | ConvertFrom-Json
}

function Remove-State { Remove-Item $script:StateFile -Force -ErrorAction SilentlyContinue }

function Add-StateProcess {
  param([string]$Role, $Process)
  $state = Get-State
  $entry = [pscustomobject]@{ role = $Role; pid = $Process.Id; started = $Process.StartTime.ToUniversalTime().Ticks.ToString() }
  $state.processes = @($state.processes) + $entry
  Save-State $state
}

function Get-LatestRunDir {
  $runs = Join-Path $script:QaHome 'runs'
  if (-not (Test-Path $runs)) { return $null }
  $latest = Get-ChildItem $runs -Directory | Sort-Object Name | Select-Object -Last 1
  if ($latest) { return $latest.FullName }
  return $null
}

function Save-ProcessEnv {
  $copy = @{}
  Get-ChildItem Env: | ForEach-Object { $copy[$_.Name] = $_.Value }
  return $copy
}

function Restore-ProcessEnv {
  param($Saved)
  Get-ChildItem Env: | Where-Object { -not $Saved.ContainsKey($_.Name) } | ForEach-Object { Remove-Item "Env:\$($_.Name)" }
  foreach ($key in $Saved.Keys) { Set-Item "Env:\$key" $Saved[$key] }
}

# ---- redaction ----

# Removes secrets and identifiers before text leaves this machine. Best effort.
function Protect-Text {
  param([string]$Text, [string[]]$Terms = @())
  if (-not $Text) { return '' }
  foreach ($term in $Terms) {
    if ($term) { $Text = [regex]::Replace($Text, [regex]::Escape($term), '[hidden]', 'IgnoreCase') }
  }
  $rules = @(
    @('(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+', 'Bearer [token]'),
    @('\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+', '[token]'),
    @('(?i)(postgres(?:ql)?://[^:/\s]+:)[^@\s]+@', '$1[password]@'),
    @('(?i)\b([\w-]*(?:password|passwd|secret|token|grant|pepper|authorization|username|recovery_code)[\w-]*)(["'']?\s*[:=]\s*["'']?)(?!\[)[^"''\s,;&}]+', '$1$2[redacted]'),
    @('(Key \([^)]*\)=\()[^)]*(\))', '$1[redacted]$2'),
    @('\b[A-Za-z2-7]{4}(?:-[A-Za-z2-7]{4}){5}-[A-Za-z2-7]{2}\b', '[recovery-code]'),
    @('(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b', '[id]'),
    @('[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]'),
    @('https://(?:[a-z0-9-]+\.)+trycloudflare\.com', 'https://[tunnel]'),
    @('(?i)\b[0-9a-f]{32,}\b', '[hex]'),
    @('(?<![\w/+-])(?=[A-Za-z0-9+]*\d)(?=[A-Za-z0-9+]*[A-Z])[A-Za-z0-9+]{40,}={0,2}', '[secret]'),
    @('(?<![\d.])(?!127\.0\.0\.1|0\.0\.0\.0|10\.0\.2\.2)(?:\d{1,3}\.){3}\d{1,3}(?![\d.])', '[ip]'),
    @('(?i)([A-Z]:\\Users\\)[^\\\s"'']+', '$1[user]')
  )
  foreach ($rule in $rules) { $Text = [regex]::Replace($Text, $rule[0], $rule[1]) }
  return $Text
}

function Get-HiddenTerms {
  param([string]$RunDir)
  $file = Join-Path $RunDir 'hide.txt'
  if (Test-Path $file) { return @(Get-Content $file | Where-Object { $_ }) }
  return @()
}

function Add-HiddenTerm {
  param([string]$RunDir, [string]$Term)
  if ($Term) { Add-Content -Path (Join-Path $RunDir 'hide.txt') -Value $Term -Encoding UTF8 }
}

function Set-ShareClipboard {
  param([string]$Text)
  if ($env:IPV6FTP_QA_CLIPBOARD) { Set-Content -Path $env:IPV6FTP_QA_CLIPBOARD -Value $Text -Encoding UTF8; return }
  Set-Clipboard -Value $Text
}
