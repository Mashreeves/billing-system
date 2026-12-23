$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$psql = 'C:\Program Files\PostgreSQL\16\bin\psql.exe'

if (-not (Test-Path (Join-Path $projectRoot '.env'))) {
  Write-Error '.env file not found.'
  exit 1
}

if (-not (Test-Path $psql)) {
  $fromPath = Get-Command psql -ErrorAction SilentlyContinue
  if ($fromPath) { $psql = $fromPath.Source }
  else {
    Write-Error "psql.exe not found at $psql or in PATH."
    exit 1
  }
}

Push-Location $projectRoot
try {
  $dbJson = node -e "import('dotenv/config').then(() => { const u = new URL(process.env.DATABASE_URL); console.log(JSON.stringify({ user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password), host: u.hostname, port: Number(u.port || 5432), db: u.pathname.replace(/^\//, '') })); })"
  $db = $dbJson | ConvertFrom-Json
} finally {
  Pop-Location
}

if ($db.db -ne 'wifi_billing') {
  Write-Error "Safety check failed: DATABASE_URL points to '$($db.db)', not 'wifi_billing'. Refusing to drop."
  exit 1
}

Write-Warning "This will DROP and RECREATE ONLY the 'wifi_billing' database, wiping all local dev data."
$confirm = Read-Host "Type YES to confirm"
if ($confirm -ne 'YES') {
  Write-Host 'Aborted. No databases were modified.'
  exit 0
}

$env:PGPASSWORD = $db.pass
try {
  & $psql -h $db.host -p $db.port -U $db.user -d postgres -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'wifi_billing' AND pid <> pg_backend_pid();"
  & $psql -h $db.host -p $db.port -U $db.user -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS wifi_billing;"
  & $psql -h $db.host -p $db.port -U $db.user -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE wifi_billing;"
} finally {
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}

Set-Location $projectRoot
npx prisma migrate deploy
npx prisma db seed
Write-Host "wifi_billing has been reset, migrated, and seeded."
