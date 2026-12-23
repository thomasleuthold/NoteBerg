// Stage CHANGELOG.md into the Nextcloud app package (Node port of
// stage-nc-changelog.ps1, used by the Linux/macOS `build-nc` recipe).
//
// Usage: node scripts/stage-nc-changelog.mjs <destination>
//
// The Nextcloud App Store reads release notes from <app_id>/CHANGELOG.md at the
// top level of the archive (NOT appinfo/CHANGELOG.md). Its parser
// (nextcloudappstore/api/v1/release/parser.py :: parse_changelog):
//   - For stable versions (no "-" in info.xml <version>): looks up the section
//     matching ^## (?:\[)?(?:v)?(\d+\.\d+(\.\d+)?) equal to <version>.
//   - For pre-releases / nightlies ("-" in <version>, e.g. 0.5.45-beta.1):
//     looks up the section matching ^## \[Unreleased\].
//
// So in the staged copy (the repo's CHANGELOG.md is never modified):
//   - Stable build + [Unreleased] top heading -> rewritten to "## <baseVer> - <today>".
//   - Pre-release build + [Unreleased] top heading -> kept as "## [Unreleased]".
//   - Pre-release build + matching version heading -> rewritten to "## [Unreleased]".
//   - Top heading naming a DIFFERENT version -> fails the build.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const destination = process.argv[2];
if (!destination) {
  console.error('usage: node scripts/stage-nc-changelog.mjs <destination>');
  process.exit(2);
}

const source = 'CHANGELOG.md';
if (!existsSync(source)) {
  throw new Error(`${source} not found - cannot stage the Nextcloud changelog.`);
}

const info = readFileSync('appinfo/info.xml', 'utf8');
const ncver = /<version>([^<]+)<\/version>/.exec(info)?.[1].trim();
// "0.5.45-beta.1" -> baseVer "0.5.45", isPreRelease true.
const baseVer = /^\d+\.\d+\.\d+/.exec(ncver ?? '')?.[0];
if (!baseVer) {
  throw new Error(`Could not parse a semver from info.xml <version> '${ncver}'.`);
}
const isPreRelease = ncver.includes('-');

const lines = readFileSync(source, 'utf8').split(/\r?\n/);
if (lines[lines.length - 1] === '') lines.pop(); // trailing newline, not a line

const idx = lines.findIndex((l) => /^##\s+(?:\[|\d+\.\d+\.\d+)/.test(l));
if (idx < 0) {
  throw new Error(`No release section heading found in ${source}.`);
}

const heading = lines[idx];
const headingVer = /^##\s+\[?(\d+\.\d+\.\d+)\]?/.exec(heading)?.[1];

if (headingVer && headingVer !== baseVer) {
  throw new Error(
    `Changelog/version mismatch: the newest section in ${source} is [${headingVer}], but appinfo/info.xml declares ${ncver}.\n\n` +
      `There is no changelog section describing ${baseVer}, so the Nextcloud App Store would show the wrong release notes.\n\n` +
      `Fix one of the two:\n` +
      `  * add a '## [Unreleased] - ${baseVer}' section to ${source} describing this release, or\n` +
      `  * correct the <version> in appinfo/info.xml if ${headingVer} is what you meant to ship.`,
  );
}

if (isPreRelease) {
  // Pre-releases ("-" in version): App Store parser matches ^## \[Unreleased\]
  if (/^##\s+\[Unreleased\]/.test(heading)) {
    console.log(`Pre-release ${ncver}: keeping '${heading}' for Nextcloud App Store.`);
  } else {
    lines[idx] = '## [Unreleased]';
    console.log(`Pre-release ${ncver}: rewrote '${heading}' -> '${lines[idx]}'`);
  }
} else if (headingVer === baseVer) {
  console.log(`Changelog top section already matches ${baseVer} - keeping '${heading}'.`);
} else {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  lines[idx] = `## ${baseVer} - ${today}`;
  console.log(`Rewrote changelog heading: '${heading}' -> '${lines[idx]}'`);
}

mkdirSync(dirname(destination), { recursive: true });
writeFileSync(destination, `${lines.join('\n')}\n`, 'utf8'); // UTF-8, no BOM
console.log(`Staged changelog to ${destination}`);
