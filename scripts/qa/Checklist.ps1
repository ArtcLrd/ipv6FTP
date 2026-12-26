# Interactive manual checklist and the run report.

function Read-Checklist {
  param([string]$Checklist)
  $path = $Checklist
  if (-not (Test-Path $path -PathType Leaf)) { $path = Join-Path (Get-QaRoot) "scripts\qa\checklists\$Checklist.json" }
  if (-not (Test-Path $path -PathType Leaf)) { throw "Checklist not found: $Checklist" }
  $plan = Get-Content $path -Raw -Encoding UTF8 | ConvertFrom-Json
  $ids = @{}
  if (-not $plan.title -or -not @($plan.steps).Count) { throw "Checklist $path needs a title and at least one step" }
  foreach ($step in @($plan.steps)) {
    if (-not $step.id -or -not $step.title -or -not @($step.do).Count -or -not $step.expect) { throw "Checklist step needs id, title, do and expect: $($step.id)" }
    if ($step.id -notmatch '^[A-Za-z0-9_-]+$' -or $ids.ContainsKey($step.id)) { throw "Checklist step id is invalid or repeated: $($step.id)" }
    if ($step.device -and $step.device -notin 'any', 'emulator', 'usb', 'both') { throw "Checklist step $($step.id) has an unknown device: $($step.device)" }
    $ids[$step.id] = $true
  }
  return $plan
}

# IPV6FTP_QA_ANSWERS supplies answers from a file for the offline tests.
function Read-Answer {
  param([string]$Prompt)
  if ($env:IPV6FTP_QA_ANSWERS) {
    if ($null -eq $script:Answers) {
      $script:Answers = New-Object Collections.Queue
      Get-Content $env:IPV6FTP_QA_ANSWERS | ForEach-Object { $script:Answers.Enqueue($_) }
    }
    if (-not $script:Answers.Count) { return 'q' }
    return $script:Answers.Dequeue()
  }
  return Read-Host $Prompt
}

function Test-StepApplies {
  param($Step, $Run)
  $kinds = @($Run.Devices | ForEach-Object { $_.Kind })
  switch ($Step.device) {
    'emulator' { return $kinds -contains 'emulator' }
    'usb' { return $kinds -contains 'usb' }
    'both' { return $kinds.Count -gt 1 }
    default { return $true }
  }
}

function Add-StepResult {
  param($Run, $Step, [string]$Status, [string]$Note = '', [string]$Logs = '')
  $null = $Run.Steps.Add([pscustomobject]@{ Id = $Step.id; Title = $Step.title; Expect = $Step.expect; Status = $Status; Note = $Note; Logs = $Logs })
  Write-Report $Run 'IN PROGRESS'
}

function Invoke-Checklist {
  param($Run, $Plan)
  $steps = @($Plan.steps)
  $quit = $false
  for ($i = 0; $i -lt $steps.Count; $i++) {
    $step = $steps[$i]
    if ($quit) { Add-StepResult $Run $step 'NOT RUN'; continue }
    if (-not (Test-StepApplies $step $Run)) { Add-StepResult $Run $step 'SKIPPED' "needs device: $($step.device)"; continue }

    Write-Host ''
    Write-Host "Step $($i + 1) of $($steps.Count): [$($step.id)] $($step.title)" -ForegroundColor Cyan
    $where = if ($step.device) { $step.device } else { 'any' }
    Write-Host "Device: $where (running: $((@($Run.Devices | ForEach-Object { $_.Kind })) -join ', '))"
    @($step.do) | ForEach-Object { Write-Host "  - $_" }
    Write-Host "Expected: $($step.expect)" -ForegroundColor Yellow

    $marks = Get-LogMarks $Run.Dir
    $notes = @()
    $status = ''
    while (-not $status) {
      $answer = (Read-Answer '[p]ass [f]ail [b]locked [n]ote [c]opy logs [q]uit').Trim().ToLower()
      switch ($answer) {
        'p' { $status = 'PASS' }
        'f' { $status = 'FAIL'; $notes += Read-Answer 'What happened instead?' }
        'b' { $status = 'BLOCKED'; $notes += Read-Answer 'What blocked it?' }
        'n' { $notes += Read-Answer 'Note' }
        'c' {
          $slice = Get-LogSlice $Run.Dir $marks 200
          if ($slice) { Set-ShareClipboard $slice; Write-Host 'Copied the log lines from this step (redacted).' }
          else { Write-Host 'No new log lines since this step began.' }
        }
        'q' { $status = 'NOT RUN'; $quit = $true }
        default { Write-Host 'Type p, f, b, n, c or q.' }
      }
    }
    $logs = ''
    if ($status -in 'FAIL', 'BLOCKED') {
      $logs = Get-LogSlice $Run.Dir $marks
      Set-Content -Path (Join-Path $Run.Dir "step-$($step.id).log") -Value $logs -Encoding UTF8
    }
    Add-StepResult $Run $step $status (($notes | Where-Object { $_ }) -join ' / ') $logs
  }
}

function Get-RunResult {
  param($Run)
  $failed = @($Run.Steps | Where-Object { $_.Status -eq 'FAIL' }).Count + @($Run.Automated | Where-Object { $_.Status -eq 'FAIL' }).Count
  if ($failed) { return 'FAIL' }
  if ($Run.Error) { return 'ERROR' }
  if ($Run.Teardown -notin 'clean', 'not run') { return 'ERROR' }
  # Ctrl+C skips to teardown, so an unfinished run must never count as a pass.
  if (-not $Run.Completed) { return 'INCOMPLETE' }
  if (-not (@($Run.Automated).Count + @($Run.Steps).Count)) { return 'INCOMPLETE' }
  if (@($Run.Steps | Where-Object { $_.Status -ne 'PASS' }).Count) { return 'INCOMPLETE' }
  return 'PASS'
}

function Write-Report {
  param($Run, [string]$Result)
  $lines = @(
    "# QA run $($Run.Id)", '',
    "- Result: **$Result**",
    "- Target: $($Run.Target)",
    "- Fault proxy: $(if ($Run.Faults) { 'on' } else { 'off' }); account purge: $(if ($Run.PurgeOff) { 'off' } else { 'on' })",
    "- Disposable project: $(if ($Run.Url) { $Run.Project } else { 'no device environment' })",
    "- Teardown: $($Run.Teardown)"
  )
  if ($Run.Error) { $lines += "- Stopped because: $($Run.Error)" }
  elseif (-not $Run.Completed -and $Result -ne 'IN PROGRESS') { $lines += '- Stopped because: interrupted before all stages finished' }
  $lines += '', '## Automated checks', ''
  if ($Run.Automated.Count) {
    $lines += '| Check | Status | Seconds | Detail |', '| --- | --- | --- | --- |'
    $lines += $Run.Automated | ForEach-Object { "| $($_.Name) | $($_.Status) | $($_.Seconds) | $($_.Detail) |" }
  } else { $lines += 'None run.' }
  $lines += '', '## Manual checks', ''
  if ($Run.Steps.Count) {
    $lines += '| Step | Title | Status | Note |', '| --- | --- | --- | --- |'
    $lines += $Run.Steps | ForEach-Object { "| $($_.Id) | $($_.Title) | $($_.Status) | $($_.Note -replace '\|', '/') |" }
    foreach ($step in @($Run.Steps | Where-Object { $_.Logs })) {
      $lines += '', "### $($step.Id): logs", '', "Expected: $($step.Expect)", '', '```text', $step.Logs, '```'
    }
  } else { $lines += 'None run.' }
  $text = Protect-Text ($lines -join "`n") (Get-HiddenTerms $Run.Dir)
  Set-Content -Path (Join-Path $Run.Dir 'report.md') -Value $text -Encoding UTF8
}

# Writes the final report, prints the summary and returns the exit code.
function Complete-Run {
  param($Run)
  $result = Get-RunResult $Run
  Write-Report $Run $result
  Write-Stage "Result: $result"
  if ($Run.Automated.Count) { Write-Host "Automated: $(@($Run.Automated | Where-Object { $_.Status -eq 'PASS' }).Count) of $($Run.Automated.Count) passed" }
  if ($Run.Steps.Count) {
    $summary = $Run.Steps | Group-Object Status | ForEach-Object { "$($_.Count) $($_.Name)" }
    Write-Host "Manual: $($summary -join ', ')"
  }
  Write-Host "Report: $(Join-Path $Run.Dir 'report.md')"
  Write-Host 'To copy it with log tails: .\scripts\qa.ps1 share'
  switch ($result) { 'PASS' { return 0 } 'INCOMPLETE' { return 3 } default { return 1 } }
}
