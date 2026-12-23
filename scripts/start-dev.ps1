$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot

Write-Host "=== Starting WiFi Billing Local Dev Environment ==="

# 1. Ensure Redis (hosted or local) is available
& (Join-Path $PSScriptRoot 'start-redis.ps1')

# 2. Check PostgreSQL service / port 5432
$pgService = Get-Service -Name 'postgresql-x64-16' -ErrorAction SilentlyContinue
if ($pgService -and $pgService.Status -ne 'Running') {
  Write-Error "PostgreSQL service 'postgresql-x64-16' is $($pgService.Status). Start it from an Administrator PowerShell: Start-Service postgresql-x64-16"
  exit 1
}

$pgPort = Test-NetConnection -ComputerName '127.0.0.1' -Port 5432 -WarningAction SilentlyContinue
if (-not $pgPort.TcpTestSucceeded) {
  Write-Error "PostgreSQL is not accepting connections on 127.0.0.1:5432. Verify PostgreSQL is running and check DATABASE_URL in .env."
  exit 1
}
Write-Host "PostgreSQL is reachable on 127.0.0.1:5432."

# 3. Start the Node.js dev server (foreground; Ctrl+C or stop-dev.ps1 stops it)
Write-Host "Starting API server via npm run dev..."
npm run dev
