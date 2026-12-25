# Stage CHANGELOG.md into the Nextcloud app package.
#
# The Nextcloud App Store reads release notes from <app_id>/CHANGELOG.md at the
# top level of the uploaded archive (NOT appinfo/CHANGELOG.md).
#
# The store's parser (nextcloudappstore/api/v1/release/parser.py :: parse_changelog):
#   - Stable releases (no "-" in info.xml <version>): matches release headings
#     with ^## (?:\[)?(?:v)?(\d+\.\d+(\.\d+)?) equal to <version>.
#   - Pre-releases / nightlies ("-" in <version>, e.g. 0.5.45-beta.1, 0.5.45-rc.1):
#     looks up the section under ^## \[Unreleased\].
#
# In the staged copy (CHANGELOG.md in the repo is never modified):
#   - Stable build + [Unreleased] top heading -> rewritten to "## <baseVer> - <today>".
#   - Pre-release build + [Unreleased] top heading -> kept as-is (matches ^## \[Unreleased\]).
#   - Pre-release build + matching version heading -> rewritten to "## [Unreleased]".
#   - Top section naming a DIFFERENT version -> fails the build.

param(
    [Parameter(Mandatory = $true)][string]$Destination
)

$ErrorActionPreference = "Stop"

$source = "CHANGELOG.md"
if (-not (Test-Path $source)) {
    throw "$source not found - cannot stage the Nextcloud changelog."
}

$ncver = (Select-Xml -Path appinfo/info.xml -XPath "//version").Node.InnerText.Trim()
# "0.5.45-beta.1" -> baseVer "0.5.45", isPreRelease $true.
$baseVer = [regex]::Match($ncver, '^\d+\.\d+\.\d+').Value
if (-not $baseVer) {
    throw "Could not parse a semver from info.xml <version> '$ncver'."
}
$isPreRelease = $ncver.Contains("-")

$lines = Get-Content $source -Encoding utf8
$today = Get-Date -Format "yyyy-MM-dd"

# Find the first release section heading - that is the release being shipped.
$idx = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^##\s+(?:\[|\d+\.\d+\.\d+)') { $idx = $i; break }
}
if ($idx -lt 0) {
    throw "No release section heading found in $source."
}

$heading = $lines[$idx]
$headingVer = [regex]::Match($heading, '^##\s+\[?(\d+\.\d+\.\d+)\]?').Groups[1].Value

if ($headingVer -and ($headingVer -ne $baseVer)) {
    # The newest section is for a DIFFERENT version, so the changelog has no
    # section describing what is being packaged. Fail the build instead.
    throw @"
Changelog/version mismatch: the newest section in $source is [$headingVer], but appinfo/info.xml declares $ncver.

There is no changelog section describing $baseVer, so the Nextcloud App Store would show the wrong release notes.

Fix one of the two:
  * add a '## [Unreleased] - $baseVer' section to $source describing this release, or
  * correct the <version> in appinfo/info.xml if $headingVer is what you meant to ship.
"@
}

if ($isPreRelease) {
    if ($heading -match '^##\s+\[Unreleased\]') {
        Write-Host "Pre-release ${ncver}: keeping '$heading' for Nextcloud App Store."
    }
    else {
        $lines[$idx] = "## [Unreleased]"
        Write-Host "Pre-release ${ncver}: rewrote '$heading' -> '$($lines[$idx])'"
    }
}
elseif ($headingVer -eq $baseVer) {
    # Already a proper dated heading for this version - leave it untouched so a
    # real release date is not overwritten with today's date on a rebuild.
    Write-Host "Changelog top section already matches $baseVer - keeping '$heading'."
}
else {
    # Stable build with an [Unreleased] heading: stamp it with the packaged version.
    $lines[$idx] = "## $baseVer - $today"
    Write-Host "Rewrote changelog heading: '$heading' -> '$($lines[$idx])'"
}

$destDir = Split-Path -Parent $Destination
if ($destDir -and -not (Test-Path $destDir)) {
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
}

# UTF-8 without BOM: the store parses the file as plain markdown.
[System.IO.File]::WriteAllLines(
    (Resolve-Path -LiteralPath $destDir).Path + "\" + (Split-Path -Leaf $Destination),
    $lines,
    (New-Object System.Text.UTF8Encoding($false))
)
Write-Host "Staged changelog to $Destination"
