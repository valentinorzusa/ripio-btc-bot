$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logsDir = Join-Path $root "logs"
if (!(Test-Path $logsDir)) {
  New-Item -ItemType Directory -Path $logsDir | Out-Null
}

$stopFlag = Join-Path $logsDir ".stop"
if (Test-Path $stopFlag) {
  Remove-Item $stopFlag -Force -ErrorAction SilentlyContinue
}

$pidFile = Join-Path $logsDir "bot.pid.json"
if (Test-Path $pidFile) {
  try {
    $existing = Get-Content $pidFile -Raw | ConvertFrom-Json
    if ($existing.wrapperPid -and ([int]$existing.wrapperPid -ne $PID)) {
      $proc = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$existing.wrapperPid) -ErrorAction SilentlyContinue
      if ($proc -and $proc.CommandLine -like "*run-daemon.ps1*") {
        exit 0
      }
    }
  } catch {
    # Ignore corrupt pid file
  }
}

function Save-PidFile($nodePid) {
  @{
    wrapperPid = $PID
    nodePid    = $nodePid
    startedAt  = (Get-Date).ToString("o")
  } | ConvertTo-Json | Set-Content -Path $pidFile -Encoding UTF8
}

Save-PidFile $null

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { "C:\Program Files\nodejs\node.exe" }
$outLog = Join-Path $logsDir "bot.log"
$errLog = Join-Path $logsDir "bot.err.log"
$prevLog = Join-Path $logsDir "bot.prev.log"

try {
  while (!(Test-Path $stopFlag)) {
    if (Test-Path $outLog) {
      $item = Get-Item $outLog
      if ($item.Length -gt 10MB -or $item.Length -gt 0) {
        Copy-Item $outLog $prevLog -Force -ErrorAction SilentlyContinue
      }
    }

    $env:NODE_OPTIONS = "--max-old-space-size=384"
    $proc = Start-Process -FilePath $nodeExe `
      -ArgumentList "dist/index.js", "run" `
      -WorkingDirectory $root `
      -NoNewWindow `
      -PassThru `
      -RedirectStandardOutput $outLog `
      -RedirectStandardError $errLog

    Save-PidFile $proc.Id
    $proc.WaitForExit()

    if (Test-Path $stopFlag) {
      break
    }

    if ($proc.ExitCode -eq 42) {
      Start-Sleep -Seconds 2
    } else {
      Start-Sleep -Seconds 10
    }
  }
} finally {
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
