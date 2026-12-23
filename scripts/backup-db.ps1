<#
.SYNOPSIS
  Nightly PostgreSQL backup script for the WiFi Billing System (Windows PowerShell 5.1).

.DESCRIPTION
  Creates a compressed PostgreSQL custom-format dump (.dump) of the database configured
  in .env (DATABASE_URL) inside .\backups\, writes a companion SHA-256 checksum (.sha256),
  verifies the dump archive with pg_restore --list, and prunes backup files older than
  RetentionDays (default 14 days). Never prints passwords or secrets.

.EXAMPLE
  .\scripts\backup-db.ps1
  .\scripts\backup-db.ps1 -RetentionDays 30 -OutputDir "D:\wifi-backups"
#>
param(
  [string]$OutputDir = "",
  [int]$RetentionDays = 14
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) {
  $OutputDir = Join-Path $projectRoot "backups"
}

$envPath = Join-Path $projectRoot ".env"
if (-not (Test-Path $envPath)) {
  Write-Error "Missing .env at $envPath. Create .env with DATABASE_URL before running backups."
  exit 1
}

# Read DATABASE_URL from .env without printing secrets
$dbUrlRaw = $null
foreach ($line in Get-Content $envPath) {
  if ($line -match '^\s*DATABASE_URL\s*=\s*(.+)\s*$') {
    $dbUrlRaw = $Matches[1].Trim().Trim('"').Trim("'")
    break
  }
}
if (-not $dbUrlRaw) {
  Write-Error "DATABASE_URL not found in .env."
  exit 1
}

$uri = [System.Uri]$dbUrlRaw
$dbHost = $uri.Host
$dbPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
$dbName = $uri.AbsolutePath.TrimStart('/')
$userInfo = $uri.UserInfo.Split(':', 2)
$dbUser = [System.Uri]::UnescapeDataString($userInfo[0])
$dbPass = if ($userInfo.Length -gt 1) { [System.Uri]::UnescapeDataString($userInfo[1]) } else { "" }

$pgBin = "C:\Program Files\PostgreSQL\16\bin"
$pgDump = Join-Path $pgBin "pg_dump.exe"
$pgRestore = Join-Path $pgBin "pg_restore.exe"
if (-not (Test-Path $pgDump)) {
  $pgDump = "pg_dump"
  $pgRestore = "pg_restore"
}

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$dumpFile = Join-Path $OutputDir "${dbName}_${timestamp}.dump"
$shaFile = "$dumpFile.sha256"

$prevPgPass = $env:PGPASSWORD
try {
  $env:PGPASSWORD = $dbPass

  Write-Output "Backing up PostgreSQL database '$dbName' on ${dbHost}:${dbPort}..."
  & $pgDump -h $dbHost -p $dbPort -U $dbUser -d $dbName -F c -Z 6 --no-owner --no-privileges -f $dumpFile
  if ($LASTEXITCODE -ne 0) {
    throw "pg_dump failed with exit code $LASTEXITCODE"
  }

  # Verify archive integrity via pg_restore --list (non-destructive)
  $toc = & $pgRestore --list $dumpFile
  if ($LASTEXITCODE -ne 0 -or -not $toc) {
    throw "Backup archive integrity check (pg_restore --list) failed for $dumpFile"
  }

  $hash = (Get-FileHash -Path $dumpFile -Algorithm SHA256).Hash.ToLowerInvariant()
  "$hash  $(Split-Path -Leaf $dumpFile)" | Set-Content -Path $shaFile -Encoding ascii

  $sizeKb = [Math]::Round((Get-Item $dumpFile).Length / 1KB, 1)
  Write-Output "Backup created & verified: $dumpFile ($sizeKb KB)"
  Write-Output "SHA-256 checksum saved:    $shaFile ($hash)"

  if ($RetentionDays -gt 0) {
    $cutoff = (Get-Date).AddDays(-$RetentionDays)
    $oldFiles = Get-ChildItem -Path $OutputDir -Filter "${dbName}_*.dump*" | Where-Object { $_.LastWriteTime -lt $cutoff }
    $pruned = 0
    foreach ($f in $oldFiles) {
      Remove-Item -Path $f.FullName -Force
      $pruned += 1
    }
    if ($pruned -gt 0) {
      Write-Output "Pruned $pruned backup artifact(s) older than $RetentionDays days."
    }
  }
} finally {
  $env:PGPASSWORD = $prevPgPass
}
