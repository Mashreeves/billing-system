$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot '.env'

$port = 3000
if (Test-Path $envPath) {
  $portLine = Get-Content $envPath | Where-Object { $_ -match '^PORT=' } | Select-Object -First 1
  if ($portLine) {
    $parsed = 0
    if ([int]::TryParse($portLine.Split('=', 2)[1].Trim(), [ref]$parsed)) { $port = $parsed }
  }
}

# 1. Stop Node.js server listening on the configured PORT
$listeners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listeners) {
  $ownerIds = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
  foreach ($procId in $ownerIds) {
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') {
      Stop-Process -Id $procId -Force
      Write-Host "Stopped Node dev server (PID $procId on port $port)."
    }
  }
} else {
  Write-Host "No dev server listening on port $port."
}

# 2. Stop local Redis if managed by start-redis.ps1
& (Join-Path $PSScriptRoot 'stop-redis.ps1')
