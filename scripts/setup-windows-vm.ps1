<#
.SYNOPSIS
    One-time setup of a Windows 11 VM as the NoteBerg build machine for
    `just build-w` on Linux.

.DESCRIPTION
    Run in an ELEVATED Windows PowerShell, signed in as the account the Linux
    host will SSH in as (rustup and just install into that user's profile).
    Safe to re-run: every step checks first and skips what is already done.

    Installs / configures:
      - OpenSSH Server (auto-start, firewall rule, PowerShell as default shell)
        and the Linux host's public key
      - Git, Node.js <NodeMajor>, .NET 8 SDK, just
      - Visual Studio 2022 Build Tools (C++ workload + Windows SDK), Rust (MSVC)
      - VBScript feature (Tauri's MSI step via WiX 3 can fail without it)
      - Long paths, RemoteSigned execution policy (npm.ps1, scripts/*.ps1)
      - Defender exclusions for repo and build caches (large build speed-up)
      - No sleep on AC, so the VM does not suspend mid-build
      - Folders: $Repo (the VM's clone) and $Stage (upload/output area)

    The easiest way to get this script and your key into the VM is
    `just win-setup-serve` on the Linux host, which prints the exact command.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File setup-windows-vm.ps1 -PublicKeyUrl http://192.168.122.1:8000/id.pub.txt

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File setup-windows-vm.ps1 -PublicKey "ssh-ed25519 AAAA... user@host"
#>
# Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less files as ANSI.
param(
    [string]$PublicKey,
    [string]$PublicKeyUrl,
    [string]$NodeMajor = '24',
    [string]$Repo = 'C:\src\noteberg',
    [string]$Stage = 'C:\noteberg-build'
)

# 'Continue' + explicit checks: Windows PowerShell turns native stderr into
# error records, which 'Stop' would make fatal for harmless progress output.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow with the progress bar

function Step([string]$Msg) { Write-Host "`n==> $Msg" -ForegroundColor Cyan }
function Info([string]$Msg) { Write-Host "    $Msg" -ForegroundColor DarkGray }
function Warn([string]$Msg) { Write-Host "    WARNING: $Msg" -ForegroundColor Yellow }
function Fail([string]$Msg) { Write-Host "`nERROR: $Msg" -ForegroundColor Red; exit 1 }

function Update-SessionPath {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Install-WingetPackage([string]$Id, [string[]]$Extra = @()) {
    # Redirect inside cmd so PowerShell never sees winget's stderr.
    cmd /c "winget list --id $Id --exact --accept-source-agreements >nul 2>&1"
    if ($LASTEXITCODE -eq 0) { Info "$Id already installed"; return }
    Info "installing $Id ..."
    winget install --id $Id --exact --silent --accept-source-agreements --accept-package-agreements @Extra
    if ($LASTEXITCODE -notin 0, 3010) { Fail "winget install $Id failed (exit $LASTEXITCODE)" }
    if ($LASTEXITCODE -eq 3010) { Warn "$Id installed, reboot recommended" }
    Update-SessionPath
}

# --- Preconditions ---------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Fail 'Run this in an elevated PowerShell (Run as administrator).'
}
if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Fail 'winget not found. Update "App Installer" from the Microsoft Store, then re-run.'
}
if ($PublicKeyUrl) {
    # Into an untyped variable first: $PublicKey is a [string] parameter, and a
    # non-text download (Content = byte[]) assigned to it becomes "115 115 104 ...".
    try { $downloaded = (Invoke-WebRequest -Uri $PublicKeyUrl -UseBasicParsing -ErrorAction Stop).Content }
    catch { Fail "could not download the public key from $PublicKeyUrl : $_" }
    if ($downloaded -is [byte[]]) { $downloaded = [Text.Encoding]::ASCII.GetString($downloaded) }
    $PublicKey = [string]$downloaded
}
if ($PublicKey) {
    $PublicKey = $PublicKey.Trim()
    if ($PublicKey -notmatch '^(ssh-(ed25519|rsa)|ecdsa-sha2-\S+) \S+') { Fail 'that does not look like an SSH public key (.pub)' }
}

# --- OpenSSH Server --------------------------------------------------------
Step 'OpenSSH Server'
$cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' | Select-Object -First 1
if (-not $cap) { Fail 'OpenSSH.Server capability not found on this Windows image' }
if ($cap.State -ne 'Installed') {
    Info "adding $($cap.Name) (takes a minute) ..."
    Add-WindowsCapability -Online -Name $cap.Name -ErrorAction Stop | Out-Null
}
Set-Service -Name sshd -StartupType Automatic
Start-Service -Name sshd
if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True `
        -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
}
# A pre-existing rule (from the capability) may be disabled or limited to the
# Private profile, while a VM's NAT network usually comes up as Public.
Set-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -Enabled True -Profile Any
New-Item -Path 'HKLM:\SOFTWARE\OpenSSH' -Force | Out-Null
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -PropertyType String -Force `
    -Value "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" | Out-Null
Info 'sshd running, auto-start, PowerShell as default shell'

if ($PublicKey) {
    # Accounts in Administrators authenticate against this file, not ~\.ssh\authorized_keys
    # (sshd_config "Match Group administrators"). sshd ignores it unless only
    # Administrators and SYSTEM can access it. SIDs, not names: group names are
    # localized ("Administratoren" on a German install).
    $keyFile = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
    $present = (Test-Path -LiteralPath $keyFile) -and (Select-String -LiteralPath $keyFile -SimpleMatch $PublicKey -Quiet)
    if (-not $present) { Add-Content -LiteralPath $keyFile -Value $PublicKey -Encoding ascii; Info 'public key added' }
    else { Info 'public key already present' }
    icacls $keyFile /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "could not set permissions on $keyFile" }
} else {
    Warn 'no -PublicKey / -PublicKeyUrl given: key login not configured'
}

# --- Toolchain -------------------------------------------------------------
Step 'Git, .NET 8 SDK, just'
Install-WingetPackage 'Git.Git'
Install-WingetPackage 'Microsoft.DotNet.SDK.8'
# Portable package: winget defaults it to user scope, which it refuses from an
# elevated shell. Machine scope also puts it on the machine PATH for SSH sessions.
Install-WingetPackage 'Casey.Just' @('--scope', 'machine')
# Refresh even when nothing was installed just now: a tool installed by an
# earlier run is missing from this window's PATH if the window predates it.
Update-SessionPath
git config --system core.longpaths true
if ($LASTEXITCODE -ne 0) { Fail 'git config --system core.longpaths failed' }

Step "Node.js $NodeMajor"
Update-SessionPath
$nodeVer = if (Get-Command node -ErrorAction SilentlyContinue) { (node --version) } else { '' }
if ($nodeVer -like "v$NodeMajor.*") {
    Info "node $nodeVer already installed"
} else {
    # Pinned to the major CI uses (build-windows.yml), not whatever is "LTS" today.
    $base = "https://nodejs.org/dist/latest-v$NodeMajor.x"
    try { $sums = (Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing -ErrorAction Stop).Content }
    catch { Fail "could not download $base/SHASUMS256.txt : $_" }
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
    $m = [regex]::Match($sums, '(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-x64\.msi)\s*$')
    if (-not $m.Success) { Fail "no x64 MSI listed in $base/SHASUMS256.txt" }
    $msi = Join-Path $env:TEMP $m.Groups[2].Value
    Info "downloading $($m.Groups[2].Value) ..."
    try { Invoke-WebRequest -Uri "$base/$($m.Groups[2].Value)" -OutFile $msi -UseBasicParsing -ErrorAction Stop }
    catch { Fail "could not download Node MSI: $_" }
    if ((Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash -ne $m.Groups[1].Value.ToUpper()) { Fail 'Node MSI checksum mismatch' }
    $p = Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart') -Wait -PassThru
    if ($p.ExitCode -notin 0, 3010) { Fail "Node MSI install failed (exit $($p.ExitCode))" }
    Remove-Item -LiteralPath $msi -Force
    Update-SessionPath
    Info "node $(node --version) installed"
}

Step 'Visual Studio 2022 Build Tools (C++ workload)'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
function Test-VcTools {
    if (-not (Test-Path -LiteralPath $vswhere)) { return $false }
    $found = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    return [bool]$found
}
if (Test-VcTools) {
    Info 'MSVC tools already installed'
} else {
    Info 'installing (10-20 minutes, no output while it runs) ...'
    winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --silent --accept-source-agreements --accept-package-agreements `
        --override '--wait --quiet --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
    # The installer's exit code is unreliable (3010 = reboot wanted), so check the result instead.
    if (-not (Test-VcTools)) {
        Fail 'MSVC tools still missing. If Build Tools were already installed without the C++ workload, add "Desktop development with C++" in the Visual Studio Installer and re-run.'
    }
}

Step 'Rust (MSVC toolchain)'
Update-SessionPath
if (Get-Command rustup -ErrorAction SilentlyContinue) {
    Info 'rustup present - updating stable'
    rustup update stable
    if ($LASTEXITCODE -ne 0) { Fail "rustup update stable failed (exit $LASTEXITCODE)" }
} else {
    $init = Join-Path $env:TEMP 'rustup-init.exe'
    try { Invoke-WebRequest -Uri 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe' -OutFile $init -UseBasicParsing -ErrorAction Stop }
    catch { Fail "could not download rustup-init.exe: $_" }
    & $init -y --default-toolchain stable --default-host x86_64-pc-windows-msvc --profile minimal
    if ($LASTEXITCODE -ne 0) { Fail "rustup-init failed (exit $LASTEXITCODE)" }
    Remove-Item -LiteralPath $init -Force
    Update-SessionPath
}

# --- Windows features & settings -------------------------------------------
Step 'VBScript (needed by the WiX MSI step)'
$vbs = Get-WindowsCapability -Online -Name 'VBSCRIPT*' -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $vbs) { Info 'not a separate feature on this build - nothing to do' }
elseif ($vbs.State -eq 'Installed') { Info 'already enabled' }
else { Add-WindowsCapability -Online -Name $vbs.Name -ErrorAction Stop | Out-Null; Info 'enabled' }

Step 'Long paths, execution policy, power'
Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name LongPathsEnabled -Value 1 -Type DWord
try { Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope LocalMachine -Force -ErrorAction Stop; Info 'execution policy: RemoteSigned' }
catch { Warn "could not set execution policy (group policy?): $_" }
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
Info 'long paths on, no sleep on AC'

Step 'Folders and Defender exclusions'
New-Item -ItemType Directory -Force -Path $Repo, $Stage | Out-Null
$exclusions = @(
    $Repo, $Stage,
    (Join-Path $env:USERPROFILE '.cargo'),
    (Join-Path $env:USERPROFILE '.rustup'),
    (Join-Path $env:USERPROFILE '.nuget'),
    (Join-Path $env:LOCALAPPDATA 'npm-cache'),
    (Join-Path $env:LOCALAPPDATA 'tauri')     # WiX download cache
)
try { Add-MpPreference -ExclusionPath $exclusions -ErrorAction Stop; Info ($exclusions -join ', ') }
catch { Warn "could not add Defender exclusions: $_" }

# --- Done ------------------------------------------------------------------
# sshd hands sessions the PATH it started with; restart so they see the new tools.
Restart-Service -Name sshd

$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
    Select-Object -First 1).IPAddress
Step 'Done'
Write-Host @"
    Add this to ~/.ssh/config on the Linux host:

        Host win-build
            HostName $ip
            User $env:USERNAME

    Then check with:   ssh win-build "just --version"
    and build with:    just build-w
"@
