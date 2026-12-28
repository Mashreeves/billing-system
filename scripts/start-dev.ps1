$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot

function Test-TcpPort {
  param(
    [string]$TargetHost,
    [int]$Port,
    [int]$TimeoutMs = 500
  )
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
      $client.EndConnect($iar)
      return $true
    }
    return $false
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

Write-Host "=== Starting WiFi Billing Local Dev Environment ==="

# 1. Ensure Redis (hosted or local) is available
& (Join-Path $PSScriptRoot 'start-redis.ps1')

# 2. Check PostgreSQL service / port 5432
$pgService = Get-Service -Name 'postgresql-x64-16' -ErrorAction SilentlyContinue
if ($pgService -and $pgService.Status -ne 'Running') {
  Write-Error "PostgreSQL service 'postgresql-x64-16' is $($pgService.Status). Start it from an Administrator PowerShell: Start-Service postgresql-x64-16"
  exit 1
}

if (-not (Test-TcpPort -TargetHost '127.0.0.1' -Port 5432 -TimeoutMs 1000)) {
  Write-Error "PostgreSQL is not accepting connections on 127.0.0.1:5432. Verify PostgreSQL is running and check DATABASE_URL in .env."
  exit 1
}
Write-Host "PostgreSQL is reachable on 127.0.0.1:5432."

# 3. Start the Node.js server stably (foreground; Ctrl+C or stop-dev.ps1 stops it)
Write-Host "Starting API server via npm run dev:stable..."
npm run dev:stable
