# Sync architecture

`sync.js` (`performSync`) runs the sync; the engine in `nextcloudSync.js`
(`fullSync`) decides what to upload, download, merge and delete. Local storage is
IndexedDB (`storage.js`). The remote store is a **provider** behind
one contract: Nextcloud, OneDrive or Google Drive (native apps on Windows, Linux,
Android; the Nextcloud app uses Nextcloud only, through `storage.webdav.js`).

```mermaid
flowchart LR
    Trigger["start, auto-sync,<br/>sync button"] --> PS["performSync<br/>sync.js"]
    PS --> FS["fullSync<br/>nextcloudSync.js"]
    FS -->|"listTree, read, write"| P["provider"]
    FS -->|"uploaded, downloaded,<br/>conflicts, deletions"| PS
    PS -->|"save, mark synced,<br/>resolve conflicts"| DB[("IndexedDB")]
```

---

## Provider architecture

Status: released. Google Drive sign-in and sync are tested by hand on Android.

### Components

#### Nextcloud

Behaviour unchanged; the code moved behind the contract. No sync encryption (the
Nextcloud web app would have to ask for the password). The only provider with
sharing and live sync.

```mermaid
flowchart TB
    subgraph APP["App: UI and orchestration"]
        Settings["settingsMode.js<br/>provider picker, account"]
        Auto["autoSync.js<br/>periodic, on change"]
        Sync["sync.js<br/>performSync"]
        Live["liveNoteSync.js<br/>open note, off main thread"]
    end

    subgraph ENGINE["Sync engine (nextcloudSync.js)"]
        Full["fullSync and syncNotes<br/>classify, merge, tombstones"]
        Media["syncNoteMedia and downloadNoteMedia<br/>media byte budget"]
    end

    Local[("IndexedDB<br/>storage.js")]

    subgraph IFACE["sync_providers: the seam"]
        Reg["registry<br/>getProvider and capabilities"]
        Contract["SyncProvider contract<br/>read, write, remove, mkdir<br/>list, listFolders, listTree, etagOf"]
    end

    subgraph NC["Nextcloud provider"]
        NCP["nextcloudProvider.js<br/>WebDAV: PROPFIND, PUT, MKCOL<br/>chunked upload, If-Match"]
        NCAuth["nextcloudAuth.js<br/>login flow v2, app password"]
        Share["sharing/<br/>OCS, davOps, share roots<br/>capability sharing"]
    end

    subgraph PLAT["Tauri and platform"]
        HTTP["plugin-http"]
        RawPut["nc_put_file<br/>raw byte upload"]
        Keystore["secureStorage<br/>OS keystore"]
    end

    NCS[("Nextcloud server<br/>WebDAV and OCS")]

    Auto --> Sync
    Sync --> Full
    Live -->|"worker"| Contract
    Settings --> Reg
    Settings -->|"sign in"| NCAuth

    Full <--> Local
    Full --> Contract
    Media --> Contract
    Reg -->|"selects"| NCP
    Contract -.->|"implemented by"| NCP

    NCP --> NCAuth
    NCP --> HTTP
    NCP --> RawPut
    NCAuth --> Keystore
    Share --> HTTP
    HTTP --> NCS
    RawPut --> NCS
```

#### OneDrive and Google Drive

OAuth, an adapter per service, and an encryption choice per folder: the provider
is wrapped in `encryptedProvider.js` or `plainProvider.js` (the engine does not
know which). The service-neutral part (passphrase, key, status, connection test)
is `cloudService.js`. No sharing, no live sync.

```mermaid
flowchart TB
    subgraph APP["App: UI and orchestration"]
        Settings["settingsMode.js<br/>provider picker, account"]
        Auto["autoSync.js<br/>periodic, on change"]
        Sync["sync.js<br/>performSync"]
    end

    subgraph ENGINE["Sync engine (nextcloudSync.js)"]
        Full["fullSync and syncNotes<br/>classify, merge, tombstones"]
        Media["syncNoteMedia and downloadNoteMedia<br/>media byte budget"]
    end

    Local[("IndexedDB<br/>storage.js")]

    subgraph IFACE["sync_providers: the seam"]
        Reg["registry<br/>getProvider and capabilities"]
        Contract["SyncProvider contract<br/>read, write, remove, mkdir<br/>list, listFolders, listTree, etagOf"]
    end

    subgraph OD["Cloud providers"]
        Enc["encryptedProvider.js or plainProvider.js<br/>chunked AES-GCM, key check<br/>chosen once per folder"]
        Keys["keyManager.js<br/>passphrase, key in keystore"]
        ODP["onedriveProvider.js<br/>Graph app-folder paths<br/>upload sessions, 429 retry<br/>parent-folder guard"]
        GDP["driveProvider.js<br/>Drive v3 app data folder<br/>path-to-ID cache, resumable upload"]
        OAuth["oauth/<br/>PKCE, token store<br/>rotation, one refresh in flight"]
        Svc["cloudService.js<br/>onedriveService.js, googleDriveService.js<br/>sign in, test, passphrase"]
    end

    subgraph PLAT["Tauri and platform"]
        HTTP["plugin-http<br/>no Origin header"]
        Redirect["desktop loopback listener<br/>Android deep-link plugin"]
        Keystore["secureStorage<br/>OS keystore"]
    end

    GRAPH[("Microsoft Graph<br/>OneDrive app folder")]
    GAPI[("Google Drive API<br/>app data folder")]

    Auto --> Sync
    Sync --> Full
    Settings --> Reg
    Settings -->|"sign in"| OAuth

    Full <--> Local
    Full --> Contract
    Media --> Contract
    Reg -->|"selects"| Enc
    Contract -.->|"implemented by"| Enc

    Enc --> ODP
    Enc --> GDP
    Enc --> Keys
    Keys --> Keystore
    Svc --> OAuth
    Svc --> Keys
    Settings --> Svc
    ODP --> OAuth
    ODP --> HTTP
    GDP --> OAuth
    GDP --> HTTP
    OAuth --> Redirect
    OAuth --> Keystore
    HTTP --> GRAPH
    HTTP --> GAPI
```

### Provider decisions

Numbers are stable (code comments cite them).

| # | Decision |
|---|---|
| D1 | A `SyncProvider` interface between engine and remote. Nextcloud is the first adapter, with no behaviour change. |
| D2 | The interface is **path-based** (`list`, `read`, `write`, `delete`, `mkdir`). ID-based Google Drive hides IDs behind a path cache. The engine thinks in paths and etags. |
| D3 | Providers declare **capabilities**; UI and engine gate on flags, never on provider names. |
| D4 | OneDrive first: path-addressable with `If-Match`, the closest to WebDAV. |
| D5 | **App-folder scopes only**: `Files.ReadWrite.AppFolder` (Microsoft), `drive.appdata` (Google). Narrow consent, no Google audit. Files are not visible in Google Drive's UI; OneDrive shows `Apps/NoteBerg`. |
| D6 | OAuth 2.0 code flow with **PKCE**, public client. Desktop: loopback redirect. Android: custom scheme through the deep-link plugin. |
| D7 | **Encryption is the user's choice**, made once per folder by its first device, nothing preselected (§ Encryption). Off for Nextcloud. |
| D8 | **One active provider.** Switching is a fresh full upload; Nextcloud credentials stay. No migration. |
| D9 | Sharing and live sync stay Nextcloud-only (`sharing`, `liveSync`). |
| D10 | Android syncs in the **foreground only** (open, close, a foreground timer). No WorkManager. |
| D11 | **Bring your own Microsoft app registration** (advanced setting): `clientId` and `authority` (tenant), for work or school tenants that block unverified apps. The app folder is `Apps/<registration name>`, so all devices need the same client ID (export in the UI). Redirects and scopes are fixed in code; the UI lists what the registration needs. Not for Google: its Android client is bound to package and signing SHA-1. |
| D12 | **Google Drive** (§ Google Drive). |
| D13 | A write below a missing folder **fails with 409** and creates nothing, on every provider: an upload for a notebook another device purged must not bring it back. OneDrive needs a guard (Graph creates parents). |
| D14 | Token and API requests carry **no `Origin` header**: Microsoft's token endpoint rejects it (AADSTS90023). Done with the HTTP plugin's `unsafe-headers` feature (`onedrive/http.js`). |
| D15 | **Test first**: an executable provider contract runs against every provider and is itself tested with broken providers; mocks are checked against recorded real responses. |
| D16 | Encryption is a **provider wrapper** (`crypto/encryptedProvider.js`), not engine code. It passes the same contract. |
| D17 | **Switching provider resets the sync state** (`storage.resetSyncState`): every own note and notebook becomes "not uploaded", etags dropped, content and shared notebooks untouched. If the reset fails, nothing is switched. |
| D18 | **Tokens in chunks**: refresh token and account live in the OS keystore split over several entries (`secureChunks.js`; Windows Credential Manager holds at most 2,560 bytes per secret). The access token lives in memory only. |
| D19 | **Sign-in survives Android killing the app**: PKCE verifier and state are kept in localStorage for 15 minutes; the redirect starts the app and `resumeSignInOnStart` finishes. |
| D20 | OneDrive's folder guard trusts a known folder for 30 s. A folder deleted elsewhere within that time can be recreated by a write; after it, writes fail with 409 again. |
| D21 | `disconnect()` is part of the provider: "disconnect sync" (also before a restore that replaces everything) signs out the provider in use. |

Out of scope: generic WebDAV and local-synced-folder adapters (both fit the
interface), delta feeds, sharing through other providers, iOS and macOS. Rejected:
"sync to a folder watched by the cloud's own client", unusable on Android under
scoped storage.

### Who owns what

| Concern | Engine | Provider |
|---|---|---|
| What to sync: classify, merge, tombstones, conflict dialogs | yes | no |
| Folder layout under `/NoteBerg/...` (`storagePaths.js`) | yes | no |
| Where that tree lives (WebDAV root, `Apps/NoteBerg`, Drive app data) | no | yes |
| Login, token refresh, credential storage | no | yes |
| Retries, throttling, upload chunks and sessions | no | yes |
| Media in-flight byte budget | owns it | calls `reserve` before reading a binary body |
| Encryption of synced content | no | the wrapper (D16) |

### Contract

Each line is a check in `src/modules/sync_providers/__contract__/`, run on every
provider.

- Write, read, listing and `etagOf` give the same etag string for one version, without quotes.
- A write with `ifMatch` or `requireAbsent` that loses fails with `status 412` and changes nothing.
- A write below a missing folder fails with 409 and creates nothing (D13).
- Reading, listing or deleting something missing is not an error (`{content: null, etag: null}`, empty list).
- Deleting a folder removes everything below it; `mkdir` is idempotent.
- A binary read reserves memory once, before the body, and hands back the release.
- Listings are complete when the server pages them.
- Names with spaces, umlauts and CJK, binary content and files above the chunk threshold round-trip.
- Transient failures (429 with `Retry-After`, 5xx) are retried within limits, then surface as errors.
- Declared capabilities match behaviour.

### Capabilities

| Flag | Nextcloud | OneDrive | Google Drive | When false |
|---|---|---|---|---|
| `sharing` | true | false | false | share UI and OCS code hidden |
| `liveSync` | true | false | false | open-note live sync off |
| `conditionalWrite` | true | true | false (checked before the write) | server cannot detect conflicts; last writer wins, merged on next sync |
| `strongEtag` | false (oscillation) | true | true (`md5Checksum`) | informational: the oscillation fix compares `modified` on every provider |
| `mtimeControl` | true (`X-OC-Mtime`) | false | true (`modifiedTime`) | engine does not rely on remote mtime |
| `deltaListing` | false | false | false | full listing every sync |
| `resumableUpload` | false | false | true | large uploads restart from zero |
| `retriesTransient` | false | true | true | engine sees 429/5xx itself |

### Provider details

| | OneDrive (Graph) | Google Drive (v3) |
|---|---|---|
| Root | app folder `approot:` = `/Apps/NoteBerg` (from the registration name, fixed at first use) | app data folder (root named "App Data"), invisible in the Drive UI |
| Addressing | paths; names case-insensitive | IDs behind a path cache; folders re-checked by ID after 30 s |
| Etag | `eTag` (`"{guid},N"`, N counts versions) | `md5Checksum` (same bytes keep the md5 and raise `version`) |
| Conditional write | `If-Match` (412); `requireAbsent` = `conflictBehavior=fail` (409, reported as 412) | `If-Match` ignored: `ifMatch`/`requireAbsent` checked by asking Drive before the write |
| Folders | PUT creates parents: guard per D13, D20 | explicit; a listing below a deleted folder is an empty 200 |
| Large files | upload sessions, chunks a multiple of 320 KiB | resumable upload, 256 KiB multiples (a smaller chunk ruins the session) |
| Listing | walks folder by folder (no delta yet) | `listTree` is one paged query over the whole app data folder (`pageSize` ≤ 1000, `spaces=appDataFolder` required) |
| Throttling | 429 + `Retry-After` (capped at 60 s) | 403/429 quota errors |

Google Drive specifics (`driveProvider.js`):

- **Duplicate names** (two devices create the same file at once): the oldest
  `createdTime` wins, the rest are removed (a folder's contents move first).
- **Few requests**: what a listing or own write showed (path, ID, md5, size) is
  trusted for 5 minutes (`indexTtlMs`). A read is one request, a plain write one,
  an update with an etag a look by ID plus the write. What Drive contradicts (404)
  is forgotten. File IDs are reserved 100 at a time (`generateIds`) and reused
  after a failed create (a repeated create is a 409).
- **Listing lag** (measured 0.3 s): own writes and deletes are laid over listings
  for 10 s (`listingGraceMs`); overlay entries the listing lacks are confirmed by ID.
- **Deleting a folder** deletes its contents a second or two later. Meanwhile the
  provider leaves out files whose parent is gone and sweeps any still listed later.
- Google's latency is about 0.3 s per request.

### Encryption

```mermaid
flowchart TB
    First{"folder has<br/>_keycheck.json or _plain.json?"}
    First -->|"neither, empty folder"| Choose["first device chooses:<br/>passphrase or plain"]
    First -->|"neither, data from before any choice"| Blocked["blocked"]
    First -->|"key check"| Ask["ask passphrase,<br/>verify against key check"]
    First -->|"plain marker"| Plain["follow: unencrypted"]
    Choose -->|"encrypted"| WK["write _keycheck.json"]
    Choose -->|"plain"| WP["write _plain.json"]
```

- A folder has exactly one of key check or plain marker. Two devices choosing at
  the same moment both fail and retry. The mode cannot be changed later: delete
  the folder and start again.
- Encrypted: key from the passphrase, kept in the OS keystore (`keyManager.js`).
  **No recovery** for a forgotten passphrase, stated in the UI.
- Format "NBE1" (`syncCrypto.js`): AES-256-GCM in 1 MiB chunks; key from
  PBKDF2-HMAC-SHA256, 600,000 rounds. Each chunk is bound to its position, to
  being the last, and to the file's path (`syncPathContext`: lowercased, NFC,
  normalized slashes). Cut, repeated, reordered or moved content fails to decrypt.
  An older version of the same file is not detected (would need version
  counters or a signed manifest).
- Visible to the service: file names (note and file ids), folders, sizes, etags.
- **Folder check**: before each sync, `fullSync` calls the provider's optional
  `verifyFolder()` (`cloudService.js`): it compares the key check or marker with
  this device's key or choice. A folder deleted on the service, or set up with
  another passphrase by a device that won a simultaneous setup, fails: the device
  forgets key and mode (not the sign-in), the sync stops before listing anything,
  and settings show the passphrase screen. Otherwise a device still holding its
  key would fill a reset folder without a key check, which no new device could join.

### Authentication

- Authorization code + PKCE, `offline_access`. Access tokens last about an hour.
- Desktop (Windows, Linux) receives the redirect on a loopback port; Android
  through the deep-link plugin (`eu.noteberg.app://oauth/microsoft`; Google:
  the reverse client ID as scheme, `com.googleusercontent.apps.<id>:/oauth2redirect`).
- **Microsoft rotates the refresh token** on every refresh: the new one is saved
  before it is used, and one refresh runs at a time across main thread and workers.
  A lost rotated token means signing in again.
- Google: one Cloud project `noteberg` with a Desktop client (loopback; Google
  wants its client secret in the token request, which it does not treat as
  confidential) and an Android client for `eu.noteberg.app`. Release keystore and
  Play App Signing share one SHA-1, so one Android client covers both installs.
  Both clients share one app data folder. Google does not rotate refresh tokens.
- The Google consent screen must stay in Production: in Testing, refresh tokens
  expire after 7 days.
- Microsoft: one Azure registration "NoteBerg" (multi-tenant and personal, public
  client), redirects `http://localhost` and the Android scheme.
- Keep `@tauri-apps/api` and `@tauri-apps/plugin-deep-link` in step with the Rust
  crates: a mismatched npm package breaks `tauri android build`.

### Secrets and live tests

- **Google Desktop client secret**: not in git. Put the Desktop client's JSON from
  the Cloud Console at `secrets/google-desktop-client.json`; desktop builds embed
  it (`vite.config.js`), the Nextcloud and Android builds need none. A file of
  another client is refused; a build without it warns that Google Drive sign-in
  will not work. Overrides: `GOOGLE_CLIENT_JSON` (path) or
  `VITE_GOOGLE_DESKTOP_CLIENT_SECRET` (CI).
- **Live contract runs** (opt-in, not in `npm run test`), in a throwaway
  sub-folder deleted afterwards:

  ```
  node scripts/onedrive-live-login.mjs <token-file>
  ONEDRIVE_LIVE_TOKEN_FILE=<token-file> npx vitest run src/modules/sync_providers/onedrive/onedriveProvider.live.test.js

  node scripts/google-live-login.mjs <token-file>      # GOOGLE_LOGIN_HOST=localhost for a localhost redirect
  GOOGLE_LIVE_TOKEN_FILE=<token-file> npx vitest run src/modules/sync_providers/googledrive/driveProvider.live.test.js
  ```

  With `ONEDRIVE_LIVE_RECORD=<file>` or `GOOGLE_LIVE_RECORD=<file>` they also
  record the real answers the mocks imitate; compare them with
  `__fixtures__/mockGraphServer.js` and `mockDriveServer.js`. In the Drive mock,
  tests titled SEEN state what the real Drive did, ASSUMED ones are still guesses.

### Tests

| Layer | Checks |
|---|---|
| Provider contract | the contract above on every provider and on the encryption wrapper; itself tested with 33 broken variants, each claimed by a check |
| Mock servers | stateful WebDAV mock; Graph mock checked against recorded real responses; Drive mock checked by the live run |
| Cross-provider story | the same multi-sync story gives the same outcomes on Nextcloud, OneDrive, Drive (plain and encrypted) and the in-memory reference |
| Regression net | 15 `nextcloudSync.*` test files and a golden wire trace: Nextcloud requests stay byte-identical |
| OAuth | RFC 7636 PKCE vector, state check, rotation, one refresh, 401 then one retry, no `Origin`, resume after kill |
| Crypto | format rebuilt with Node's crypto, tampering and truncation |
| Capability gating | UI and engine react to flags only |

A coverage threshold for `src/modules/sync_providers/**` in `vitest.config.js`
keeps new provider code tested.

### Open questions

1. **Token and API requests from Rust instead of the WebView?** It would keep
   tokens out of the WebView and drop the plugin's global `unsafe-headers`
   switch, at the cost of native commands to maintain. The current way works and
   is isolated in `onedrive/http.js`.
2. **Delta feeds.** In the interface, but the engine takes a full listing. Worth
   it on mobile data?
3. **Rename the engine** (`nextcloudSync.js`): a separate mechanical commit, 49
   files mention it.
4. **Switching provider** uploads everything again (D17). Acceptable for large
   note sets? Switching back to Nextcloud merges with what is still there.

---

## Remote folder structure

```
/NoteBerg/
  _keycheck.json or _plain.json              ← OneDrive and Google Drive only
  notebooks/
    _tombstones.json                         ← deleted notebook IDs
    {notebookId}/
      _notebook.json                         ← notebook metadata
      _tombstones.json                       ← deleted note IDs of this notebook
      notes/
        {noteId}.json                        ← full note JSON
        {noteId}_media/
          {fileId}.pdf                       ← one per source PDF (a note can use several)
          {fileId}.png                       ← images, recordings
  quickNotes/
    _tombstones.json
    {noteId}.json
    {noteId}_media/{fileId}.{ext}
```

## Local storage split

`splitNote()` in `storage.js` stores each note as two records:

| Store | Contents | Used for |
|---|---|---|
| `notes` (index) | id, title, modified, version, synced, lastSyncedEtag, deleted, purged, tags, media `[{id, name, type, size, deleted}]`, recordings `[{id, name, duration, deleted}]` | sync decisions, overview |
| `noteContent` | strokes, content, media and recordings **with fileIds** and positions, pdfSource, deletedMedia, tasks | rendering, editing |

The index has **no `fileId`**: file operations must load the content record with
`getRawNote()`.

## Entry points

| Trigger | Call |
|---|---|
| auto-sync (periodic, on change), app start | `performSync({ silent: true, preferNewer: true })`: conflicts resolved by timestamp |
| sync button | `performSync({ silent: false, skipConflictResolution: false })` |

## performSync (`sync.js`)

1. Return `null` if a sync runs or nobody is signed in.
2. Load index stubs: `getAllNotebooksForSync()`, `getAllNoteMetadataForSync()`.
3. `fullSync()` returns `{uploaded, downloaded, noteEtagsToUpdate, conflicts, notebooksToDelete, notesToDelete}`.
4. Conflicts: automatic (newer wins) with `preferNewer`, else a dialog per
   conflict; then sync again.
5. Mark uploads synced: `saveNotebook({...nb, synced: true})`; notes by
   `updateNoteEtag(id, etag)` (index only, no `datachange`).
6. Save downloads: merge if the local note changed *during* the sync; only update
   the etag if version and `modified` are equal; else `saveNote`. Strip
   `_currentFileEtag` (and a legacy `thumbnail`).
7. Update etags that changed without newer content (oscillation).
8. Remove notebooks and notes deleted remotely.
9. Dispatch `datachange` and `sync-conflicts`.

## fullSync (`nextcloudSync.js`)

### 1. Remote state

`verifyFolder()` first where the provider has it (§ Encryption). Then one
`listTree` of `/NoteBerg/` with etag and mtime (Nextcloud: one `PROPFIND
Depth: infinity`, falling back to a walk per folder). The only full scan.

### 2. Notebooks

| Situation | Action |
|---|---|
| local purged | delete remote, write tombstone |
| local only, not tombstoned | upload (self-heal) |
| local only, tombstoned | modified: restore (upload); clean: delete locally |
| remote only | download |
| both, local modified | upload |
| both, remote etag changed | download |
| both unchanged | skip |

### 3. Notes

As notebooks, plus:

| Situation | Action |
|---|---|
| both modified, local has `restoredAt` | **local wins** (restored from backup, not uploaded since): uploaded with the remote etag as `If-Match` base; a merge would undo the restore. Marker cleared by `updateNoteEtag()`. See [backup_restore_design.md](backup_restore_design.md) §5.6 |
| both modified, local note locally encrypted | `attemptMergeEncrypted()`: decrypt on the main thread, merge, save (re-encrypted), queue. Local wins only when locked or undecryptable |
| both modified | `attemptMerge()`: success → save and queue upload; failure → conflict list |
| remote etag changed, `modified` equal | etag oscillation: take the etag, no download |
| remote version lower (stale fork) | merge even though local is synced |

`attemptMerge()` refuses encrypted notes because it must run in the Web Worker,
which has no key.

### 4. Upload (5 notes at a time)

```
1. decryptNoteFields()      unwrap local encryption, per field
2. syncNoteMedia()          upload binaries
3. cleanupOrphanedMedia()   delete remote files no longer referenced
4. strip internal fields    synced, lastSyncedEtag, encrypted, _currentFileEtag,
                            previousNotebookId, restoredAt
5. PUT note JSON            If-Match: {etag}
```

A **412 fails the upload**; the note stays `synced=false`, and the next sync
downloads, merges and uploads again. It is never force-overwritten (that would
lose the concurrent remote edit).

**Fields that cannot be decrypted** (a key this device no longer has) are taken
from the server: `decryptNoteFields()` reports them instead of failing the note
(which would fail every sync forever); it throws only when locked. Such a field
holds no local edits, since `saveNote` re-encrypts everything it writes.
`fillUndecryptableFieldsFromServer()` fetches the server copy (one extra GET):

| Server copy | Outcome |
|---|---|
| has the field | taken from the server, upload proceeds, local copy healed |
| 404, unreadable or without the field | uploaded with the field empty |
| unreachable (network, 5xx) | upload skipped, retried next sync |

`attemptMergeEncrypted()` applies the same rule before merging. Known gap: a
moved note's old server file is deleted before the upload, so a moved note with
an unreadable field goes up with it empty.

### 4b. Legacy PDF healing

Notes with `pdf-page` items but no `pdfSource` (written by old versions): load
content, `syncNoteMedia()`, set `pdfSource`.

## Media

**Upload** (`syncNoteMedia`, every uploaded note):

1. Skip if `note.media` is an encrypted blob.
2. Create the folder chain `{notebookId}/notes/{noteId}_media` (405 = exists).
3. List the media folder.
4. Unique fileIds of `note.media` (the pages of one PDF share one; blank pages
   have none), `pdfSource` and `recordings`.
5. Upload what is missing, 3 at a time.

A 500-page PDF is 500 `pdf-page` items and one file: deduplication matters.

**Download** (`downloadNoteMedia`, after a note's JSON): for each unique fileId
not in IndexedDB, find it in the media folder listing, download, `saveFile`.

**Missing files** (`mediaCheckQueue`): notes not downloaded (unchanged etag) are
still checked for missing binaries (new install, cleared storage). A note enters
when its stub has non-empty or encrypted `media`, a non-deleted or encrypted
`recordings`, or a `pdfSource`. Then: skip if the remote media folder is empty,
`getRawNote()`, decrypt if locally encrypted, `downloadNoteMedia()`. The gate errs
towards looking: a false positive costs one check, a false negative loses the
files (the stub has no fileIds and encrypted fields are blobs).

The in-flight media byte budget (`MAX_INFLIGHT_MEDIA_BYTES`, 64 MiB) bounds
concurrent bytes, not requests: five 1000-page PDFs at once would kill the
Android WebView.

## Tombstones

| File | Holds |
|---|---|
| `notebooks/_tombstones.json` | deleted notebook IDs |
| `notebooks/{id}/_tombstones.json` | deleted note IDs of that notebook |
| `quickNotes/_tombstones.json` | deleted quick note IDs |

Purging a note deletes its file and media folder and appends its ID. A device
holding a tombstoned note deletes it if unmodified, otherwise uploads it again.

## Merge (`attemptMerge`)

Returns `null` (conflict) when a side is locally encrypted (on the main thread
only while locked), has encrypted content blobs, or is a stub with
`hasStrokes=true` but no strokes loaded. Otherwise `noteMerge.js` (pure code, used
by native sync, the Nextcloud app, the open editor and the storage worker) merges
field by field; the result does not depend on which side is local:

| Field | Strategy |
|---|---|
| title, background, pen presets, PDF source, page format | larger stamp in `fieldVersions` |
| content (text) | three-way merge against `noteBase` (`textMerge.js`): blocks and table rows aligned, different blocks combined, boxes matched by id; same block changed on both sides: both kept, one marked. Never `null` |
| strokes, media, tasks, recordings | per element: one side only → kept; deleted on either side → deleted unless the survivor restores it; both → larger version stamp (`hlc.js`) |
| tags | union |

`noteBase` is written only at sync boundaries. Merge design and live updates:
[notebook_sharing_design.md](notebook_sharing_design.md) §10.

## Etag oscillation

Nextcloud sometimes alternates two etags for an unchanged file. When the remote
etag differs from `lastSyncedEtag` but `modified` is equal and the local note is
synced, the new etag is taken without downloading.

## Concurrency

| Operation | At once |
|---|---|
| notebook uploads, note uploads, note downloads | 5 |
| media uploads | 3 |
| `mediaCheckQueue`, purged note deletions | 5 |

## Known gaps

- **`deletedMedia` grows**: removing a PDF adds an entry per page; never pruned.
- **Self-heal of a plain note whose notebook folder is missing**: only
  `syncNoteMedia()` creates the folder chain, and it returns early for notes
  without media. Such a note's upload fails with 409 and retries until the folder
  exists again (a notebook sync or a note with media). A note orphaned by a remote
  notebook purge cannot heal alone. Fix: create the folder chain in the note
  upload too.
- **Nextcloud app CSP** blocks `WebAssembly.instantiate()`: pdf.js's JBig2 decoder
  uses an inlined pure-JS build (`jbig2_nowasm_fallback.js`) patched into the
  worker at build time.
