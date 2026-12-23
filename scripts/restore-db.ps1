<#
.SYNOPSIS
  Safe PostgreSQL restore & verification script for the WiFi Billing System (Windows PowerShell 5.1).

.DESCRIPTION
  Verifies the SHA-256 checksum (if present) of a backup .dump created by scripts\backup-db.ps1,
  ensures the target database exists, and restores the archive using pg_restore.

  SAFETY GUARD: Defaults to restoring into a separate verification database
  ("wifi_billing_restore_verify") so you can test backups without touching the live database.
  Restoring into the live DATABASE_URL database requires passing -AllowLiveOverwrite AND
  typing "RESTORE LIVE" at the confirmation prompt.

.EXAMPLE
  # Safe restore drill into isolated verification database (recommended):
  .\scripts\restore-db.ps1 -BackupFile .\backups\wifi_billing_20261223_133000.dump

  # Live disaster recovery (requires explicit confirmation):
  .\scripts\restore-db.ps1 -BackupFile .\backups\wifi_billing_20261223_133000.dump -TargetDatabase wifi_billing -AllowLiveOverwrite
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$BackupFile,
  [string]$TargetDatabase = "wifi_billing_restore_verify",
  [switch]$AllowLiveOverwrite
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path $BackupFile)) {
  Write-Error "Backup file not found: $BackupFile"
  exit 1
}

if ($TargetDatabase -notmatch '^[a-zA-Z0-9_]+$') {
  Write-Error "Invalid TargetDatabase name '$TargetDatabase'. Use only letters, digits, and underscores."
  exit 1
}

# Verify SHA-256 checksum when companion .sha256 exists
$shaFile = "$BackupFile.sha256"
if (Test-Path $shaFile) {
  $expectedLine = (Get-Content $shaFile -First 1).Trim()
  $expectedHash = ($expectedLine -split '\s+')[0].ToLowerInvariant()
  $actualHash = (Get-FileHash -Path $BackupFile -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($expectedHash -ne $actualHash) {
    Write-Error "SHA-256 checksum mismatch! Expected $expectedHash, got $actualHash. Refusing to restore."
    exit 1
  }
  Write-Output "SHA-256 checksum verified: $actualHash"
}

$envPath = Join-Path $projectRoot ".env"
if (-not (Test-Path $envPath)) {
  Write-Error "Missing .env at $envPath."
  exit 1
}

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
$liveDbName = $uri.AbsolutePath.TrimStart('/')
$userInfo = $uri.UserInfo.Split(':', 2)
$dbUser = [System.Uri]::UnescapeDataString($userInfo[0])
$dbPass = if ($userInfo.Length -gt 1) { [System.Uri]::UnescapeDataString($userInfo[1]) } else { "" }

if ($TargetDatabase -eq $liveDbName) {
  if (-not $AllowLiveOverwrite) {
    Write-Error "Refusing to overwrite live database '$liveDbName'. Pass -AllowLiveOverwrite or restore into a verification database like 'wifi_billing_restore_verify'."
    exit 1
  }
  $confirm = Read-Host "WARNING: This will overwrite live database '$liveDbName'. Type RESTORE LIVE to proceed"
  if ($confirm -ne "RESTORE LIVE") {
    Write-Output "Restore cancelled."
    exit 1
  }
}

$pgBin = "C:\Program Files\PostgreSQL\16\bin"
$psql = Join-Path $pgBin "psql.exe"
$pgRestore = Join-Path $pgBin "pg_restore.exe"
if (-not (Test-Path $psql)) {
  $psql = "psql"
  $pgRestore = "pg_restore"
}

$prevPgPass = $env:PGPASSWORD
try {
  $env:PGPASSWORD = $dbPass

  $existsRaw = & $psql -h $dbHost -p $dbPort -U $dbUser -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$TargetDatabase'"
  $exists = ("$existsRaw").Trim()
  if ($exists -ne "1") {
    Write-Output "Creating target database '$TargetDatabase'..."
    & $psql -h $dbHost -p $dbPort -U $dbUser -d postgres -c "CREATE DATABASE `"$TargetDatabase`";"
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to create database '$TargetDatabase'"
    }
  }

  Write-Output "Restoring $BackupFile into '$TargetDatabase'..."
  & $pgRestore -h $dbHost -p $dbPort -U $dbUser -d $TargetDatabase --clean --if-exists --no-owner --no-privileges $BackupFile
  if ($LASTEXITCODE -ne 0) {
    throw "pg_restore exited with code $LASTEXITCODE"
  }

  Write-Output "Verifying restored tables and key row counts in '$TargetDatabase'..."
  & $psql -h $dbHost -p $dbPort -U $dbUser -d $TargetDatabase -c "SELECT 'packages' AS table_name, COUNT(*) AS rows FROM packages UNION ALL SELECT 'admin_users', COUNT(*) FROM admin_users UNION ALL SELECT 'transactions', COUNT(*) FROM transactions UNION ALL SELECT 'sessions', COUNT(*) FROM sessions UNION ALL SELECT '_prisma_migrations', COUNT(*) FROM _prisma_migrations;"
  if ($LASTEXITCODE -ne 0) {
    throw "Verification query failed on '$TargetDatabase'"
  }

  Write-Output "Restore verification succeeded for '$TargetDatabase'."
} finally {
  $env:PGPASSWORD = $prevPgPass
}
