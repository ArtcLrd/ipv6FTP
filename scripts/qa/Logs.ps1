# Reading, following and sharing the logs of a run.

# Reads text appended to a log since a byte offset, while another process writes it.
function Read-LogFrom {
  param([string]$Path, [long]$Offset)
  if (-not (Test-Path $Path)) { return [pscustomobject]@{ Text = ''; Offset = 0 } }
  $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
  try {
    if ($Offset -gt $stream.Length) { $Offset = 0 }
    $null = $stream.Seek($Offset, 'Begin')
    $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
    $text = $reader.ReadToEnd()
    $end = $stream.Position
  } finally {
    $stream.Dispose()
  }
  return [pscustomobject]@{ Text = $text; Offset = $end }
}

function Get-LogFiles {
  param([string]$RunDir)
  @(Get-ChildItem $RunDir -Filter '*.log' -File | Where-Object { $_.Name -notlike 'step-*' } | Sort-Object Name)
}

function Get-LogMarks {
  param([string]$RunDir)
  $marks = @{}
  Get-LogFiles $RunDir | ForEach-Object { $marks[$_.Name] = $_.Length }
  return $marks
}

# Redacted lines written since the marks, grouped by log.
function Get-LogSlice {
  param([string]$RunDir, [hashtable]$Marks, [int]$MaxLines = 80)
  $parts = @()
  foreach ($file in Get-LogFiles $RunDir) {
    $offset = 0
    if ($Marks.ContainsKey($file.Name)) { $offset = $Marks[$file.Name] }
    $lines = @((Read-LogFrom $file.FullName $offset).Text -split "`r?`n" | Where-Object { $_.Trim() })
    if (-not $lines.Count) { continue }
    if ($lines.Count -gt $MaxLines) { $lines = $lines[($lines.Count - $MaxLines)..($lines.Count - 1)] }
    $parts += "--- $($file.BaseName) ---"
    $parts += $lines
  }
  return Protect-Text ($parts -join "`n") (Get-HiddenTerms $RunDir)
}

function Open-LogWindow {
  if ($env:IPV6FTP_QA_TOOLS) { return }
  $script = Join-Path (Get-QaRoot) 'scripts\qa.ps1'
  Start-Process powershell.exe -ArgumentList "-NoExit -NoProfile -ExecutionPolicy Bypass -File `"$script`" logs" | Out-Null
}

# Follows every log of the latest run, labelled by source and redacted.
function Show-Logs {
  $runDir = Get-LatestRunDir
  if (-not $runDir) { Write-Host 'No run found yet.'; return }
  Write-Host "Following $runDir (Ctrl+C to stop). Select text and press Enter to copy."
  $offsets = @{}
  $partial = @{}
  $colors = @{ backend = 'Gray'; metro = 'DarkCyan'; tunnel = 'DarkGray'; 'fault-proxy' = 'Magenta'; 'device-emulator' = 'Yellow'; 'device-usb' = 'Green' }
  while ($true) {
    $active = Test-Path (Join-Path (Get-QaRoot) '.qa\state.json')
    $terms = Get-HiddenTerms $runDir
    foreach ($file in Get-LogFiles $runDir) {
      $key = $file.BaseName
      $chunk = Read-LogFrom $file.FullName ([long]$offsets[$key])
      $offsets[$key] = $chunk.Offset
      if (-not $chunk.Text) { continue }
      $lines = ([string]$partial[$key] + $chunk.Text) -split "`n"
      $partial[$key] = $lines[-1]
      $color = $colors[$key]
      if (-not $color) { $color = 'White' }
      for ($i = 0; $i -lt $lines.Count - 1; $i++) {
        $line = Protect-Text $lines[$i].TrimEnd() $terms
        if ($line) { Write-Host "[$key] $line" -ForegroundColor $color }
      }
    }
    if (-not $active) { Write-Host '--- run finished ---'; return }
    Start-Sleep -Milliseconds 700
  }
}

# Builds one redacted file from the latest run and copies it to the clipboard.
function Invoke-Share {
  $runDir = Get-LatestRunDir
  if (-not $runDir) { Write-Host 'No run to share.'; return 2 }
  $terms = @(Get-HiddenTerms $runDir) + @($Hide)
  $parts = @()
  $report = Join-Path $runDir 'report.md'
  if (Test-Path $report) { $parts += Protect-Text (Get-Content $report -Raw) $terms }
  else { $parts += '# QA report was not written (run did not finish)' }
  $parts += '', '## Log tails (last 100 lines each, redacted)'
  foreach ($file in Get-LogFiles $runDir) {
    $lines = @((Read-LogFrom $file.FullName 0).Text -split "`r?`n" | Where-Object { $_.Trim() })
    if (-not $lines.Count) { continue }
    if ($lines.Count -gt 100) { $lines = $lines[($lines.Count - 100)..($lines.Count - 1)] }
    $parts += '', "### $($file.BaseName)", '```text', (Protect-Text ($lines -join "`n") $terms), '```'
  }
  $text = $parts -join "`n"
  $out = Join-Path $runDir 'share.md'
  Set-Content -Path $out -Value $text -Encoding UTF8
  Set-ShareClipboard $text
  Write-Host "Copied to clipboard and saved to $out"
  Write-Host 'Read it over before pasting: redaction is best effort.' -ForegroundColor Yellow
  return 0
}
