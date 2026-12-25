// Look at, and optionally empty, NoteBerg's hidden app data folder in a Google Drive.
// For test leftovers (the live tests work in `_live-...` and `_rec-...` folders and clean up
// after themselves, but a run that was interrupted leaves them), or to start over.
//
//   node scripts/google-appdata-cleanup.mjs <token-file>            list what is there (changes nothing)
//   node scripts/google-appdata-cleanup.mjs <token-file> --test     delete only the test folders (_live-*, _rec-*)
//   node scripts/google-appdata-cleanup.mjs <token-file> --all      delete EVERYTHING in the app data folder
//
// <token-file> is the login of scripts/google-live-login.mjs. The Desktop client's secret is
// read as there (secrets/google-desktop-client.json). Deleting a folder deletes its contents
// a moment later (Google does that by itself).
//
// --all removes the notes NoteBerg has synced to this Google account as well: use it only
// when nothing in there is wanted.

import { createGoogleLiveSession } from "../src/modules/sync_providers/googledrive/liveTestSupport.js";

const [tokenFile, flag] = process.argv.slice(2);
if (!tokenFile) {
  console.error("Usage: node scripts/google-appdata-cleanup.mjs <token-file> [--test|--all]");
  process.exit(2);
}
if (flag && flag !== "--test" && flag !== "--all") {
  console.error(`Unknown option ${flag}`);
  process.exit(2);
}

const API = "https://www.googleapis.com/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";
const { http, tokenStore } = createGoogleLiveSession(tokenFile);
const token = await tokenStore.getAccessToken();
const call = (method, path, query = {}) =>
  http(`${API}${path}?${new URLSearchParams(query)}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });

// Everything in the app data folder, any depth
const files = [];
let pageToken = null;
do {
  const response = await call("GET", "/files", {
    spaces: "appDataFolder",
    q: "trashed = false",
    pageSize: "1000",
    fields: "nextPageToken,files(id,name,mimeType,size,parents,createdTime)",
    ...(pageToken ? { pageToken } : {}),
  });
  if (!response.ok) {
    console.error(`Could not list: ${response.status} ${await response.text()}`);
    process.exit(1);
  }
  const body = await response.json();
  files.push(...body.files);
  pageToken = body.nextPageToken ?? null;
} while (pageToken);

const root = (await (await call("GET", "/files/appDataFolder", { fields: "id" })).json()).id;
const byId = new Map(files.map((f) => [f.id, f]));
const childrenOf = (id) => files.filter((f) => f.parents?.[0] === id);
const top = childrenOf(root);
const orphans = files.filter((f) => f.parents?.[0] !== root && !byId.has(f.parents?.[0]));

const count = (id) => childrenOf(id).reduce((n, c) => n + 1 + count(c.id), 0);
const bytes = (id) => childrenOf(id).reduce((n, c) => n + Number(c.size ?? 0) + bytes(c.id), 0);

console.log(`${files.length} items in the app data folder.\n`);
for (const f of top.sort((a, b) => a.name.localeCompare(b.name))) {
  const kind = f.mimeType === FOLDER ? "folder" : "file  ";
  const inside =
    f.mimeType === FOLDER
      ? `, ${count(f.id)} items inside, ${bytes(f.id)} bytes`
      : `, ${f.size ?? 0} bytes`;
  console.log(`  ${kind} ${f.name}  (created ${f.createdTime})${inside}`);
}
if (orphans.length)
  console.log(
    `\n  + ${orphans.length} items whose folder is already deleted (Google removes them by itself)`,
  );

const isTest = (f) => /^_(live|rec)-/.test(f.name);
const doomed = flag === "--all" ? top : flag === "--test" ? top.filter(isTest) : [];
if (!flag) {
  console.log(
    "\nNothing was changed. Run again with --test (only _live-*/_rec-* test folders) or --all.",
  );
  process.exit(0);
}
console.log(
  `\nDeleting ${doomed.length} top-level item(s)${flag === "--all" ? " (EVERYTHING)" : ""}...`,
);
for (const f of doomed) {
  const response = await call("DELETE", `/files/${encodeURIComponent(f.id)}`);
  console.log(
    `  ${response.ok || response.status === 404 ? "deleted" : `FAILED ${response.status}`}  ${f.name}`,
  );
}
console.log("\nDone. Google deletes what was inside the folders within a few seconds.");
process.exit(0);
