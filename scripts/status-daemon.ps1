$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "logs\bot.pid.json"
$outLog = Join-Path $root "logs\bot.log"

$task = Get-ScheduledTask -TaskName "BotBTC" -ErrorAction SilentlyContinue
$startupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "BotBTC.vbs"

Write-Host "=== Auto-inicio Windows ==="
if ($task) {
  Write-Host ("Task Scheduler 'BotBTC': {0}" -f $task.State)
} elseif (Test-Path $startupVbs) {
  Write-Host ("Startup Folder: {0}" -f $startupVbs)
} else {
  Write-Host "No registrado"
}

Write-Host "`n=== Proceso Daemon ==="
if (Test-Path $pidFile) {
  $info = Get-Content $pidFile -Raw | ConvertFrom-Json
  $wProc = if ($info.wrapperPid) { Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$info.wrapperPid) -ErrorAction SilentlyContinue } else { $null }
  $nProc = if ($info.nodePid) { Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$info.nodePid) -ErrorAction SilentlyContinue } else { $null }
  $wAlive = [bool]($wProc -and $wProc.CommandLine -like "*run-daemon.ps1*")
  $nAlive = [bool]($nProc -and $nProc.CommandLine -like "*dist/index.js*")
  Write-Host ("wrapperPid={0} (alive={1}) | nodePid={2} (alive={3}) | startedAt={4}" -f $info.wrapperPid, $wAlive, $info.nodePid, $nAlive, $info.startedAt)
} else {
  Write-Host "Daemon no esta corriendo (sin bot.pid.json)."
}

if (Test-Path $outLog) {
  Write-Host "`n=== Ultimas 10 lineas de logs/bot.log ==="
  Get-Content $outLog -Tail 10
}

Write-Host ""
Set-Location $root
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { "C:\Program Files\nodejs\node.exe" }
& $nodeExe dist/index.js status
