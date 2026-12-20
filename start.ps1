param(
    [switch]$RebuildFrontend,
    [switch]$Release
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

if ($RebuildFrontend -or -not (Test-Path "$root\frontend\dist\index.html")) {
    Write-Host ">>> Building Ant Design Pro frontend..." -ForegroundColor Cyan
    Push-Location "$root\frontend"
    npm run build
    Pop-Location
}

Write-Host ">>> Starting Rust Axum backend..." -ForegroundColor Green
Push-Location "$root\backend"
if ($Release) {
    cargo run --release
} else {
    cargo run
}
Pop-Location
