# Backup and restore: design

A full local backup to one `.zip` and restore from it, **native builds only**
(Windows, Linux, Android). Not in the Nextcloud app (no local data; it reads
WebDAV). Section numbers are stable (code comments cite them).

---

## 1. What it does

- **Backup**: one `.zip` with every notebook, note and file (images, PDFs,
  recordings), optionally password-protected.
- **Restore**: reads it back, non-destructively.
- **Freshness**: remembers the last backup and nudges when it is stale.

Out of scope: the `settings` store (credentials, `encryption_config`, §7),
scheduled or incremental backups, cross-device transfer, choosing notebooks, the
Nextcloud app.

## 2. Rust owns the archive

Building the zip in JS fails at the IPC boundary: bytes as `Array.from(bytes)` are
JSON numbers (~4× larger, a 500 MB backup becomes a ~2 GB string), and a JS zip
library holds the whole archive in the heap. So JS streams entries into Rust:

```mermaid
sequenceDiagram
    participant JS
    participant R as backup.rs
    JS->>R: backup_begin(path, password?)
    Note over R: ZipWriter on {name}.partial, streaming to disk
    loop each entry
        JS->>R: backup_add_text (JSON) or backup_begin_entry + backup_write_chunk
        JS->>JS: progress.update(i, total)
    end
    JS->>R: backup_finish()
    Note over R: central directory, sync_all, rename onto path
    R-->>JS: path, size
```

- Peak memory and IPC payload are one chunk: **8 MiB** (`CHUNK_BYTES`), **2 MiB on
  Android** (`ANDROID_CHUNK_BYTES`, the base64 string is also copied through JNI).
  Cancellation works mid-file; progress can show a per-file percentage.
- **Restore mirrors it**: `restore_open` → manifest and entry list;
  `restore_read_text` for JSON; `restore_read_begin/chunk/end` for binaries. JS
  drives the loop, so every conflict decision is made where the database and UI are.
- `restore_read_begin` decodes (decrypts, inflates) one entry into a staging file
  `noteberg-restore-entry-{pid}.bin` (OS temp dir; Android app cache) and serves
  chunks from it: a 300 MiB PDF costs one chunk of RAM. `restore_read_end` /
  `restore_close` delete it.
- Crate `zip = "8.6"` with `aes-crypto` (WinZip AES-256, never ZipCrypto) and
  `deflate-flate2-zlib-rs` (pure Rust; plain `deflate-flate2` has no backend on
  Android).

### Android: cache, then copy

`rfd` is desktop-only and Android needs the Storage Access Framework. Rust writes to
a path in the app cache; `BackupFilePlugin.kt` does `ACTION_CREATE_DOCUMENT` /
`ACTION_OPEN_DOCUMENT` and the cache ↔ URI copy, deleting the cache file in every
outcome. The Rust code stays the same everywhere. Both directions check free cache
space first (estimate × 1.2, at least 20 MB headroom).

## 3. Archive format

```
manifest.json
notebooks/{notebookId}/_notebook.json
notebooks/{notebookId}/notes/{noteId}.json
notebooks/{notebookId}/notes/{noteId}_media/{fileId}.{ext}
quickNotes/{noteId}.json
quickNotes/{noteId}_media/{fileId}.{ext}
```

- **The sync layout** (`storagePaths.js`) without the root: path builders and id
  validators work unchanged, a backup can be inspected by hand, and a synced
  `NoteBerg` folder plus a `manifest.json` is a valid backup.
- **No tombstones** (sync bookkeeping; restoring them would replay deletions).
- **Recycle bin included** (`deleted` flag kept); purged stubs are not written.
- **Shared notebooks excluded** (they belong to their owner).

### `manifest.json`

```jsonc
{
  "schema": 1,
  "appVersion": "0.5.42",
  "dbVersion": 5,
  "createdAt": 1757944200000,
  "encrypted": false,
  "counts": { "notebooks": 12, "notes": 340, "files": 187 },
  "totalBytes": 524288000
}
```

- Written **last** (exact counts) and **never encrypted** (no content; the restore UI
  needs it before asking for a password). Found by name.
- **Version gate**: a newer `schema` or `dbVersion` is refused; older is accepted.

### Notes are written decrypted

`getNote()` decrypts local encryption before serializing (independently of the sync
module). Ciphertext would be unreadable after exactly the event that makes a backup
necessary: a master-password reset. The zip password protects instead; the UI says
an unencrypted backup is unencrypted.

### Deduplication

The pages of one PDF share a `fileId`; `collectNoteFileIds()` writes each file once
per note (the `seenIds` guard of `syncNoteMedia`).

## 4. Archive password

One unconfirmed password field would be a data-loss trap (a typo found months later).
The dialog mirrors `showMasterPasswordSetup()`: password and confirmation, strength
meter (`calculatePasswordStrength`), an unrecoverable-password warning, and two
plain statements: backups are otherwise unencrypted, and **this password is
independent of the master password**.

- **No hint field**: a useful hint leaks, stored unencrypted next to the data.
- **Stricter floor than the master password**: strength ≥ 50 (master: 30) and at
  least 8 characters, because WinZip AES uses PBKDF2-SHA1 with 1000 iterations.
- **Never stored**: only `backupEncryptByDefault` is remembered.
- Encryption is per entry (WinZip AES-256); the manifest is the one entry without it.

## 5. Restore: non-destructive by construction

### 5.1 Four stages

| Stage | Does |
|---|---|
| `indexArchive()` | validate every entry name and size; nothing read yet |
| `scanRestore()` | dry run: read JSON, diff against local by id |
| `planRestore()` | scan + mode + decisions → actions |
| `applyRestore()` | execute with progress and cancellation |

Deciding (1–3) is separate from writing (4), so every write is known safe first.

### 5.2 Modes

| Mode | Behaviour |
|---|---|
| **Restore missing items only** | existing items untouched, absent ones added; no prompts |
| **Restore from backup, keep replaced notes in recycle bin** (default with conflicts) | backup wins where newer, local otherwise; displaced notes go to the recycle bin (§5.4) |
| **Replace everything** | purge local data, then restore verbatim; confirmed as destructive; refused while sync is connected (§5.6) |

"Missing only" is not the default: in the common cases ("give me the backup version",
"my sync state is bad") every note exists, so it changes nothing and reports success.
Prefer-backup is safe as default because displaced notes are kept (§5.4).

### 5.2.1 UI scales with real conflicts

| Scan result | Flow |
|---|---|
| empty local data | pick file → confirm → progress → done |
| data, no id collisions | the same, plus "nothing existing will be replaced" |
| real conflicts | mode + conflict summary → optional review → progress → done |

A conflict needs **both** `modified` and `version` to differ (`noteStatus()` in
`restore.js`).

### 5.3 Conflict review

Title and both timestamps only (previews would decrypt and render every conflicting
note during the scan). Keep local / keep backup per item, plus select all.

### 5.4 Displace and rename, never overwrite in place

When the backup's version wins over a local note:

1. `copyNote()` deep-copies the local note and its files under a **new id**.
2. The copy's title gets a translated "(replaced)" suffix (`withReplacedSuffix()`),
   **idempotent** (not appended twice in the same locale; a language switch between
   restores can add a second, accepted).
3. The copy is `deleted: true` (in the recycle bin).
4. The backup's note is written at the original id.

Files are not cleaned up during restore (the copy holds its own); normal purging
reclaims them. Displaced notes have no marker in the bin; the completion dialog states
the count and links to the bin (`showRestoreCompleteDialog`).

### 5.5 Notebooks

- Id absent → created.
- Id exists, other title → **local title kept**, notes restored into it, mismatch
  listed in the summary.
- Id exists, soft-deleted → undeleted.

No displacement for notebooks.

### 5.6 Sync

Every restored item re-enters sync as a fresh edit:

```js
{
  ...itemFromArchive,
  synced: false,
  lastSyncedEtag: null,
  version: Math.max(local?.version ?? 0, itemFromArchive.version ?? 0) + 1,
  modified: Date.now(),
}
```

- The max of both versions keeps a note seen at a high version elsewhere from looking
  like a stale fork. Notebooks bump past a purged stub's version too.
- **`restoredAt`**: a restored note against a server copy would classify as "modified
  on both sides" and the merge would re-apply the server's `deletedStrokes`, undoing
  the restore. With `restoredAt` the sync lets **local win outright**, uploading with
  the remote etag as `If-Match` base. `updateNoteEtag()` clears it after the upload;
  it never goes into an upload (`SYNC_ONLY_FIELDS`) or an archive
  (`stripArchiveFields`).

Guardrails, for the whole operation:

- **No restore while a sync runs** (`getIsSyncing()` in `preflightMessage()`).
- **AutoSync suspended** throughout (`suspendAutoSync()` / `resumeAutoSync()`,
  reference-counted, released in `finally`): its listeners could otherwise start a
  sync mid-restore.
- **A sync follows** when a sync provider is connected (`performSync({ silent,
  skipConflictResolution, preferNewer })`, not awaited, shown in the footer).
- **"Replace everything" scans before purging**: every JSON entry is read and
  decrypted (verifying password and AES authentication) before `purgeLocalData()`.
  Media are read only during apply, so a damaged media entry or a full disk shows
  after the purge.
- **"Replace everything" is refused while a sync provider is connected** (Nextcloud,
  OneDrive or Google Drive): purge and re-upload look like a mass deletion. The dialog
  says why, that disconnecting keeps the notes on the server, and offers **Disconnect
  and continue**, which signs out the provider in use (`disconnectSync`).
- Merge-mode restores stay allowed while connected (they only move versions forward).

### 5.7 Media

`{noteId}_media/` entries are written to `files` by the `fileId` in the file name.
UUIDs make collisions with unrelated blobs impractical; an existing key is a no-op
(`checkFileExists()`).

## 6. Freshness

After every **successful** backup (never on cancel or failure):

```jsonc
{
  "lastBackupAt": 1757944200000,
  "lastBackupNoteCount": 340,
  "lastBackupBytes": 524288000,
  "lastBackupEncrypted": true
}
```

- **No file path** (it goes stale; on Android a SAF URI does not outlive the session).
  The completion dialog shows the path once.
- The Backup section header: "Never backed up", "Last backup: 3 days ago (340 notes)",
  or that plus a nudge.
- **Nudge only when both**: older than 30 days (or none), **and** the notes grew by 10 %
  or 10 notes, whichever is smaller. Only in the Backup section, never a modal.
- A future scheduler would read this state: staleness (now) → reminders → automatic.

## 7. Excluded

The `settings` store holds `encryption_config` and credentials (`purgeLocalData()`
keeps it for the same reason). In a backup it would make "a file of your notes" a
plaintext file with credentials. If ever wanted: a separate opt-in with its own
warning, credentials stripped.

## 8. Security

- **Archive ids and names are untrusted**: `..`, backslash, leading `/` or NUL refuse
  the **whole archive** (a crafted name says something about the file). Same
  `assertSafeId` / `assertSafeFilename` as sync.
- **Zip-bomb ceilings**: media entries 1 GiB, JSON entries 64 MiB (read whole, one IPC
  string). A declared ratio above ~1032:1 (deflate's real maximum) beyond a 1 MiB floor
  is refused. Declared sizes are checked against the manifest's `totalBytes` (with
  slack) before reading.
- **Wrong password** is a typed error (`WRONG_PASSWORD`), checked on the AES verifier
  of the first encrypted entry before decoding.
- **No titles or content in logs**, only ids and paths.
- **The Android cache file is deleted in every outcome** (Kotlin and Rust).

## 9. Pre-flight and progress

- **No note open**: an open `NoteCanvas` has writes in flight; its `destroy()` must
  resolve first, or the backup could miss what the user sees.
- **No sync running** (`getIsSyncing()`).
- Restore suspends autoSync and dispatches `notes-updated` at the end.
- **Progress**: entry count plus the current file name (`showProgressDialog`
  `update()` + `setNote()`); `indeterminate()` for finalizing, the scan and the Android
  copy.
- **The destination is replaced only by a complete archive**: `Writer` writes
  `{name}.partial` and renames it after `sync_all`, so a chosen existing backup survives
  cancel, error or a full disk. On Android the picker reports whether the document had
  content (`existing`); such a document is never deleted.
- **Cancel**: a backup deletes its partial file, freshness unchanged. A restore keeps
  what it wrote (valid, re-dirtied); restore is idempotent, so running it again is safe.

## 10. Module map

| File | Does |
|---|---|
| `src/modules/backup_restore/backup.js` | entries, manifest, freshness, size estimate (no UI, no Tauri) |
| `src/modules/backup_restore/restore.js` | index, scan, plan, apply; name validation; bomb guards (no UI, no Tauri) |
| `src/modules/backup_restore/backupArchive.js` | Tauri wrapper for the chunked commands; in-memory archive for tests |
| `src/components/backupSection.js` | settings section and both flows (lazy, native only) |
| `src/components/backupModals.js` | password setup and prompt, modes and review, sync-blocked dialog, summary |
| `src/modules/autoSync.js` | `suspendAutoSync()` / `resumeAutoSync()` |
| `src-tauri/src/backup.rs` | streaming zip writer and reader, AES-256, chunked commands |
| `src-tauri/gen/android/.../BackupFilePlugin.kt` | SAF create and open, cache ↔ URI copy, free space |

`backup.js` and `restore.js` have no UI or Tauri, so the planner is tested against
fixtures without a database or zip.

## 11. Known limits

- Foreground only.
- The staleness thresholds (30 days, 10 % / 10 notes) are a guess.
- Freshness counts notes, not content: rewriting every note gives no nudge.
- Displaced notes have no marker in the recycle bin beyond the completion count.
- Android, overwriting an existing document: SAF has no write-then-rename, so a copy
  failing midway damages the old backup (not deleted; a provider's version history may
  recover it). Most providers create "name (1).zip" instead.
- A killed run leaves `{name}.zip.partial` (never mistaken for a backup, not cleaned up).
- "Replace everything" leaves partial data if apply fails or is cancelled after the purge.
- No limit on backup frequency or size beyond the §8 ceilings.
