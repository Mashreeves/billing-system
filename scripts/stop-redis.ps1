$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $projectRoot '.dev-pids.json'

$stopped = $false

if (Test-Path $pidFile) {
  $pids = Get-Content $pidFile -Raw | ConvertFrom-Json
  if ($pids.redisPid) {
    $proc = Get-Process -Id $pids.redisPid -ErrorAction SilentlyContinue
    if ($proc) {
      Stop-Process -Id $pids.redisPid -Force
      Write-Host "Stopped local Redis (PID $($pids.redisPid))."
      $stopped = $true
    }
    $pids.PSObject.Properties.Remove('redisPid')
    $pids | ConvertTo-Json | Set-Content -Path $pidFile -Encoding UTF8
  }
}

if (-not $stopped) {
  $portableProcs = Get-Process -Name 'redis-server' -ErrorAction SilentlyContinue
  if ($portableProcs) {
    $portableProcs | Stop-Process -Force
    Write-Host "Stopped running redis-server.exe process(es)."
  } else {
    Write-Host "No local portable Redis process is running (if using hosted Redis in .env, nothing to stop)."
  }
}
