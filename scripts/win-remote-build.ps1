# Runs ON the Windows build VM. Started over SSH by `just build-w` on Linux;
# not meant to be run by hand (it expects the bundle the Linux side uploads).
#
# 1. Fetch the uploaded git bundle into the VM's own clone and check out exactly
#    the commit Linux asked for (no push, no credentials needed on the VM).
# 2. `npm ci` only when package-lock.json changed (node_modules is kept between
#    builds, as is src-tauri/target, so incremental builds stay fast).
# 3. Run the normal [windows] `just build-w`, publishing the MSI to $Stage\out,
#    where the Linux side picks it up with scp.
#
# Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less files as ANSI.
param(
    [Parameter(Mandatory = $true)][string]$Sha,
    [string]$Stage = 'C:\noteberg-build',
    [string]$Repo = 'C:\src\noteberg'
)

# Not 'Stop': under a redirected host, Windows PowerShell turns any stderr line
# of a native command (git, npm, cargo progress) into an error record. Native
# commands are checked by exit code instead.
$ErrorActionPreference = 'Continue'

function Invoke-Checked([string]$What, [scriptblock]$Cmd) {
    $global:LASTEXITCODE = $null
    & $Cmd
    if ($null -eq $LASTEXITCODE -or $LASTEXITCODE -ne 0) {
        $detail = if ($null -eq $LASTEXITCODE) { 'command failed to start' } else { "exit $LASTEXITCODE" }
        Write-Host "win-remote-build: $What failed ($detail)" -ForegroundColor Red
        exit 1
    }
}

# sshd hands sessions the PATH it started with; tools installed since then
# (setup-windows-vm.ps1) would be missing without this refresh.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

$bundle = Join-Path $Stage 'noteberg.bundle'
$out = Join-Path $Stage 'out'
$lockMarker = Join-Path $Stage 'package-lock.sha256'

if (-not (Test-Path -LiteralPath $bundle)) {
    Write-Host "win-remote-build: no bundle at $bundle" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) {
    Write-Host "win-remote-build: creating clone at $Repo"
    New-Item -ItemType Directory -Force -Path $Repo | Out-Null
    Invoke-Checked 'git init' { git -C $Repo init --quiet }
}

Invoke-Checked 'git fetch from bundle' { git -C $Repo fetch --quiet --force $bundle HEAD }
$fetched = (git -C $Repo rev-parse FETCH_HEAD).Trim()
if ($fetched -ne $Sha) {
    Write-Host "win-remote-build: bundle holds $fetched, expected $Sha" -ForegroundColor Red
    exit 1
}
Invoke-Checked 'git checkout' { git -C $Repo checkout --quiet --force --detach $Sha }
# -fd without -x: drops stray files but keeps ignored caches (node_modules, target).
Invoke-Checked 'git clean' { git -C $Repo clean -fdq }
Write-Host "win-remote-build: checked out $Sha"

Set-Location -LiteralPath $Repo

$lockHash = (Get-FileHash -LiteralPath 'package-lock.json' -Algorithm SHA256).Hash
$prevHash = if (Test-Path -LiteralPath $lockMarker) { (Get-Content -LiteralPath $lockMarker -Raw).Trim() } else { '' }
if (-not (Test-Path -LiteralPath 'node_modules') -or $lockHash -ne $prevHash) {
    Invoke-Checked 'npm ci' { npm ci --no-audit --no-fund }
    Set-Content -LiteralPath $lockMarker -Value $lockHash -Encoding ascii
} else {
    Write-Host 'win-remote-build: package-lock.json unchanged - skipping npm ci'
}

if (Test-Path -LiteralPath $out) { Remove-Item -Path (Join-Path $out '*') -Recurse -Force }
New-Item -ItemType Directory -Force -Path $out | Out-Null

Invoke-Checked 'just build-w' { just "dist=$out" build-w }
exit 0
