$root = Split-Path -Parent $PSScriptRoot
$logsDir = Join-Path $root "logs"
$stopFlag = Join-Path $logsDir ".stop"
$pidFile = Join-Path $logsDir "bot.pid.json"

if (!(Test-Path $logsDir)) {
  New-Item -ItemType Directory -Path $logsDir | Out-Null
}
New-Item -ItemType File -Path $stopFlag -Force | Out-Null

$task = Get-ScheduledTask -TaskName "BotBTC" -ErrorAction SilentlyContinue
if ($task -and $task.State -eq "Running") {
  Stop-ScheduledTask -TaskName "BotBTC" -ErrorAction SilentlyContinue
}

if (Test-Path $pidFile) {
  try {
    $info = Get-Content $pidFile -Raw | ConvertFrom-Json
    if ($info.nodePid) {
      $nProc = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$info.nodePid) -ErrorAction SilentlyContinue
      if ($nProc -and $nProc.CommandLine -like "*dist/index.js*") {
        Stop-Process -Id ([int]$info.nodePid) -Force -ErrorAction SilentlyContinue
      }
    }
    if ($info.wrapperPid) {
      $wProc = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$info.wrapperPid) -ErrorAction SilentlyContinue
      if ($wProc -and $wProc.CommandLine -like "*run-daemon.ps1*") {
        Stop-Process -Id ([int]$info.wrapperPid) -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {}
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -eq "node.exe" -and $_.CommandLine -like "*bot_btc*dist/index.js*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Host "bot_btc daemon detenido."
