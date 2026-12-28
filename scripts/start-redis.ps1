$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $projectRoot '.env'
$pidFile = Join-Path $projectRoot '.dev-pids.json'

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

function Get-RedisTarget {
  $json = node -e "import('dotenv/config').then(() => { const u = new URL(process.env.REDIS_URL || 'redis://localhost:6379'); console.log(JSON.stringify({ host: u.hostname, port: Number(u.port || 6379) })); })"
  return $json | ConvertFrom-Json
}

Push-Location $projectRoot
try {
  $target = Get-RedisTarget
} finally {
  Pop-Location
}

$redisHost = $target.host
$redisPort = $target.port
$isLocal = $redisHost -in @('localhost', '127.0.0.1', '::1')

if (-not $isLocal) {
  Write-Host "Using hosted Redis configured in .env ($redisHost`:$redisPort). Verifying connectivity..."
  if (-not (Test-TcpPort -TargetHost $redisHost -Port $redisPort -TimeoutMs 3000)) {
    Write-Error "Cannot reach hosted Redis at $redisHost`:$redisPort. Check REDIS_URL in .env and internet connectivity."
    exit 1
  }
  Write-Host "Hosted Redis reachable at $redisHost`:$redisPort."
  exit 0
}

# Local Redis: fast TCP probe first (catches both Windows and WSL-mirrored listeners)
if (Test-TcpPort -TargetHost '127.0.0.1' -Port $redisPort -TimeoutMs 500) {
  Write-Host "Local Redis is already reachable on 127.0.0.1:$redisPort."
  exit 0
}

# Portable Windows Redis in tools\redis\redis-server.exe
$portableExe = Join-Path $projectRoot 'tools\redis\redis-server.exe'
$portableCli = Join-Path $projectRoot 'tools\redis\redis-cli.exe'
if (Test-Path $portableExe) {
  Write-Host "Starting portable Redis from tools\redis\redis-server.exe..."
  $proc = Start-Process -FilePath $portableExe -ArgumentList "--port $redisPort --maxmemory-policy noeviction" -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 1
  $pids = if (Test-Path $pidFile) { Get-Content $pidFile -Raw | ConvertFrom-Json } else { [PSCustomObject]@{} }
  $pids | Add-Member -NotePropertyName 'redisPid' -NotePropertyValue $proc.Id -Force
  $pids | ConvertTo-Json | Set-Content -Path $pidFile -Encoding UTF8

  if (Test-Path $portableCli) {
    $pong = & $portableCli -p $redisPort ping
    Write-Host "Portable Redis started (PID $($proc.Id)) -> PING: $pong"
  } else {
    Write-Host "Portable Redis started (PID $($proc.Id))."
  }
  exit 0
}

Write-Error "Redis is not reachable on 127.0.0.1:$redisPort and tools\redis\redis-server.exe does not exist. Either point REDIS_URL in .env to a hosted Redis (redis.io/try-free) or extract portable Redis into tools\redis\."
exit 1
