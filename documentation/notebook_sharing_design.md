# Notebook sharing: design

Status: implemented and covered by tests against mock Nextcloud instances; checks
on real servers and devices are listed in §12. Section numbers are stable (code
comments cite them).

Scope: share a **whole notebook** with another Nextcloud user, read-only or
can-edit, on native builds and in the Nextcloud app. §10 is the merge design,
built for sharing and used by every note.

---

## 1. Goals and non-goals

Goals:

- Share one notebook (a folder) with another Nextcloud user: **read-only** or
  **can-edit** (collab).
- Recipients see shared notebooks in **"Shared with me"**, apart from their own.
- Both builds: the Nextcloud app (same origin, `OC.requestToken`, session cookie)
  and native (app password, Basic auth, `OCS-APIRequest`, through the Tauri HTTP
  plugin, so no CORS).
- No stray `{uuid}` folders in the recipient's files (§7).

Non-goals:

- Sharing single notes or quick notes (a note is not a self-contained folder).
- Link, group-created or federated shares: only user shares (`shareType=0`) are
  created.
- Re-sharing.
- Key exchange: the Nextcloud wire format is plaintext (local encryption is
  removed before upload).
- Real-time collaboration (§10).

## 2. Why a folder share

All of a user's data is under `/NoteBerg` (`storagePaths.js`); sharing that would
share everything. So the unit is a **notebook folder**
`/NoteBerg/notebooks/{notebookId}/` (`_notebook.json`, `_tombstones.json`,
`notes/`). Only the global notebook tombstone lies outside, and stays owner-only.
Cross-account write access needs filesystem permissions, which only Nextcloud's
folder share grants. Discovery uses OCS `shared_with_me`; there is no registry
file of our own.

## 3. Share modes and permission bits

Nextcloud bits: `READ=1`, `UPDATE=2`, `CREATE=4`, `DELETE=8`, `SHARE=16`.

| Mode | `permissions` | Recipient sync | Recipient UI |
|---|---|---|---|
| Read-only | `1` | download only | no edit affordances |
| Can-edit | `7` (READ, UPDATE, CREATE) | both ways, never deletes | edit, add notes and media, rename and recolor the notebook |

- No `DELETE`: recipients never delete (§4); the server enforces it.
- No `SHARE`: no re-sharing.
- `CREATE` is needed for new notes, media folders (`MKCOL`) and chunked uploads;
  `UPDATE` to overwrite.
- **Gate on granted permissions**, read back from OCS on every discovery pass
  (`sharePermissions`): `canEdit = (p & UPDATE) && (p & CREATE)`. UPDATE without
  CREATE counts as read-only (media would fail on `MKCOL`).
- **Owner badge**: a "shared" badge when `listSharesForPath` finds a share;
  fetched on demand, cached for the session, refreshed when the share dialog closes
  and on each sync. Not stored.

## 4. Recipient rules

| Action on a received notebook or its notes | Read-only | Can-edit |
|---|---|---|
| open, read, search, see tasks, export, print | yes | yes |
| edit text, strokes, tasks, title; add or remove media and recordings | no | yes |
| create a note in it; rename or recolor it | no | yes |
| delete, purge or restore a note or the notebook | **no** | **no** |
| move or copy a note into or out of it (also assigning a quick note) | **no** | **no** |
| share it further | **no** | **no** |
| leave the share ("Remove from my list", §8) | yes | yes |

Enforced in layers, so one missed button cannot cause damage:

1. **UI**: affordances hidden or disabled (editor, toolbars, context menus,
   move/copy dialogs exclude shared targets, drag and drop, task controls).
2. **Storage** (`storage.js` and `storage.webdav.js`): `deleteNote`,
   `deleteNotebook`, `purgeNote`, `purgeNotebook`, `moveNote`, `copyNote`,
   `restoreNote`, `restoreNotebook` throw `ShareRestrictedError` for shared
   notebooks (and shared targets). Content writes throw for read-only ones.
3. **Background writers** (recognition on close, the AI queue, missing-media
   self-heal) check `canEdit`.
4. **Sync engine**: no upload without `UPDATE`, never `DELETE` or a tombstone in a
   shared root (§5.5).
5. **Server**: the permission bits.

Consequences:

- **Orphaned media**: a recipient cannot delete a removed image's file
  (`cleanupOrphanedMedia`, `cleanupNoteMedia` are skipped for shared roots). It
  stays until the owner's client uploads the note. Accepted.
- Notes the owner trashed are hidden for recipients and not in their trash.
- The owner is unrestricted; changes reach recipients through soft-delete flags
  and tombstones.

---

## 5. Multi-root architecture

### 5.1 Local-only fields on a notebook

```
origin:           "own" | "shared"   // absent = own, no migration
remoteBasePath:   string | null      // OCS file_target, e.g. "/Shared_NoteBerg/{notebookId}"
ownerUid, ownerDisplayName           // for "Shared with me"
sharePermissions: number | null      // as granted (§3)
shareId:          string | null      // the first of shareIds
shareIds:         string[]           // every share mounting the folder (user and group)
normalized:       boolean            // MOVE into /Shared_NoteBerg done (§7.1)
shareEnded:       boolean            // share gone, frozen for stranded changes (§8)
strandedNoteIds:  string[]           // local changes that can no longer be uploaded (§8)
```

They describe this user's relation to the notebook, so they are:

- **never uploaded** (`NOTEBOOK_LOCAL_FIELDS` stripped in `syncNotebooks` and in
  `storage.webdav.js` `createNotebook`/`updateNotebook`); otherwise a collaborator
  would write `origin:"shared"` into the owner's `_notebook.json`;
- **never taken from a download** (kept from the local record);
- **never in backups** (shared notebooks are excluded entirely, §8).

The Nextcloud app holds them in memory only (§9).

### 5.2 Path resolution: a base registry

Every path helper in `storagePaths.js` takes a `notebookId`; `getNotebookFolder(id)`
resolves it through a registry instead of threading base paths through callers.

- `setSharedNotebookBases(Map<id, base>)`, `markShareEnded(id)`.
- Registered id → its base. Unregistered → `/NoteBerg/notebooks/{id}` (own
  notebooks unchanged).
- **Ended id → throws**, never falls back to the own tree (else a late write would
  create the owner's notebook in the recipient's files).
- Native fills it from local records at app start and at every sync (a shared
  record without `remoteBasePath` is not synced). The Nextcloud app fills it from
  discovery.
- Bases from OCS are validated: absolute, safe segments (no `..`, no control
  characters, bounded length). Leaf segments keep `assertSafeId`/`assertSafeFilename`.
- `parseNotebookRelativePath(relPath, notebookId)` parses `_notebook.json`,
  `_tombstones.json`, `notes/{id}.json`, `notes/{id}_media/{file}`; `parsePath`
  delegates to it.
- DAV hrefs are made relative by stripping `/remote.php/dav/files/{uid}`
  (case-insensitive uid), then compared on segment boundaries, so a user named
  `NoteBerg` works. `/Shared_NoteBerg` shares no prefix with `/NoteBerg`.

### 5.3 Native sync runs once per root

```mermaid
flowchart TB
    G["1. root guard on /NoteBerg (§7.4)"] --> D["2. discovery (§7.5)<br/>OCS failure: logged, registrations kept"]
    D --> O["3. own pass: fullSync<br/>shared notebooks and their notes excluded"]
    O --> S["4. one pass per shared notebook not ended<br/>only that notebook, no quick notes,<br/>a failure is logged and skipped"]
```

- Excluding shared notes from the own pass matters: it would otherwise see them as
  missing and self-heal them into `/NoteBerg`.
- Remote state per root: `PROPFIND Depth: infinity`; stock Nextcloud disables it,
  so the shallow walker is the usual path (`walkNotebookRoot(base)`: Depth 1 on
  `base` and `base/notes`; the own walker reuses it). About 2 requests per shared
  notebook per sync: 50 shares ≈ 100 small requests, accepted.
- `hasRemoteChanges(notebookId)` works through the resolver.

### 5.4 Root gone vs. note gone

The most important correctness point: a shared root must never be self-healed into
the recipient's home.

| Situation | Own notebook | Shared notebook |
|---|---|---|
| root PROPFIND 404/403 | n/a | **pass aborted**, nothing classified; re-check OCS (§8): mount moved → new base; share gone → forget or freeze |
| `_notebook.json` missing, root present | upload (self-heal) | no upload, logged, pass skipped (the owner's client heals it) |
| note missing, no tombstone | upload | can-edit: upload; read-only: skip |
| note tombstoned, local clean | delete locally | delete locally |
| note tombstoned, local modified | restore (upload) | **tombstone wins**: note goes to `strandedNoteIds` |
| shared root missing | – | never created (`MKCOL`) by the recipient |

### 5.5 Engine rules for shared roots

- **Read-only**: no uploads. A dirty note (should not happen) is stranded and the
  remote version is not applied over it until the user decides (§8).
- **Can-edit**: normal two-way sync with the §10 merge; no `DELETE`, no tombstones,
  no notebook purge.
- **Permission drop** to read-only: notes with unsynced changes are stranded.

---

## 6. OCS layer

`src/modules/sharing/nextcloudShares.js`, one `ocsFetch()` with two auth modes:
Nextcloud app (same-origin, `OCS-APIRequest: true`, `requesttoken`,
`credentials: "same-origin"`) and native (absolute URL, Basic auth from
`getDavAccount`, Tauri HTTP plugin). All calls use `format=json` and check
`ocs.meta.statuscode` (OCS can answer HTTP 200 with a failure).

| Function | Call (`ocs/v2.php/apps/files_sharing/api/v1/...`) |
|---|---|
| `searchSharees(query)` | `GET sharees?search=…&itemType=folder&lookup=false&perPage=20`: `exact.users` + `users`, without self |
| `createShare(path, shareWith, permissions)` | `POST shares` (`shareType=0`, path `/NoteBerg/notebooks/{id}`, permissions 1 or 7) |
| `listSharesForPath(path)` | `GET shares?path=…&reshares=false` |
| `listSharedWithMe()` | `GET shares?shared_with_me=true` (accepted only) |
| `listPendingShares()` | `GET shares/pending` |
| `acceptPendingShare(id)` | `POST shares/pending/{id}` |
| `updateSharePermissions(id, p)` | `PUT shares/{id}` |
| `deleteShare(id)` | `DELETE shares/{id}`: owner revokes, recipient leaves |

User lookup is **search only** (Nextcloud requires a query and may limit it to
the same group): a type-to-search field.

---

## 7. Recipient folder placement and discovery

### 7.1 Where shares land

The sharer cannot choose where a share lands.

- `share_folder` (server-wide, admin only): optional, not relied on.
- **MOVE after acceptance**: on first registration, `MKCOL /Shared_NoteBerg/`
  (405 ignored), `MOVE` the mount to `/Shared_NoteBerg/{notebookId}/` (`_2`, `_3`,
  ... if taken), set `normalized`. The id, not the title: safe characters, unique,
  never stale on rename. A failed MOVE is retried until it succeeds once; after
  that a user's own move in Files is respected.
- **Address by OCS `file_target`**, refreshed on every discovery pass, never by
  scanning. Paths are percent-encoded per segment in WebDAV URLs (`encodeDavPath`).

### 7.2 Which shares are registered

Only `shared_with_me` items that are a user share (`share_type 0`) of a folder,
whose `{file_target}/_notebook.json` parses with an id passing `assertSafeId`, and
whose id is neither an own notebook nor registered from another owner (collision:
ignored, logged). Other folder shares are never touched. Several entries for one
node (`item_source`) merge into one registration with OR'ed permissions.

### 7.3 Pending shares

- **The app never accepts on its own** (it would override the server's setting).
- Pending folder user shares named like a notebook id (a UUID, maybe with ` (2)`)
  show as invitations in "Shared with me" (`sharing/invitations.js`): "{owner}
  wants to share a notebook with you", **Accept** (then discovery registers it; on
  native a sync fetches its notes) or **Decline** (`DELETE shares/pending/{id}`,
  confirmed). The title is unknown before accepting.
- Pending shares of other folders are left to Nextcloud.

### 7.4 Root guard (security)

Prior art: Nextcloud Notes
[CVE-2024-37317](https://nvd.nist.gov/vuln/detail/cve-2024-37317), a folder shared
before first login took over the app's root.

- Before any own-tree access (native `performSync`; Nextcloud app `initStorage`,
  which creates `/NoteBerg` if absent): `PROPFIND Depth: 0 /NoteBerg` with
  `oc:owner-id`. Owned by someone else → a share: not synced into, moved to
  `/Shared_NoteBerg/{ownerUid}_NoteBerg`, a fresh own root created.
- The own-tree listing also asks for `oc:owner-id`; items under `/NoteBerg` owned
  by others are excluded and, if notebook shares, normalized out by discovery.
- Current uid: native `fetchUserId`, Nextcloud app `OC.getCurrentUser().uid`. A
  uid guessed from the login name (lookup failed) never declares something
  foreign: the guard stops the sync instead, and the own pass excludes nothing
  (`getCurrentUserIdentity().confirmed`). Fallback without `oc:owner-id`: OCS
  `shared_with_me` with `file_target == "/NoteBerg"`.

### 7.5 Discovery

`listPendingShares` → invitations (§7.3) → `listSharedWithMe` → filter and merge
(§7.2) → new: normalize (§7.1) and register → known: refresh base, permissions,
display name → missing from the listing: the "share gone" rule (§8). Runs only
when the OCS listing succeeded.

---

## 8. Share lifecycle

| Event | Owner | Recipient |
|---|---|---|
| share created | `createShare`; badge and recipient list | discovery: accept, normalize, register, shown |
| permissions changed | `updateSharePermissions` | permissions refreshed, UI re-gated. Can-edit → read-only strands unsynced notes and announces `share-access-reduced`: an open editor stores what was typed, then turns read-only. Native keeps those writes (the worker accepts them from an editor opened with edit rights, `OPEN_FOR_EDITING`) as stranded notes; the Nextcloud app cannot save them |
| owner revokes | `deleteShare` | share gone |
| owner trashes notebook | soft delete; the dialog says recipients lose access on purge | hidden; sync continues |
| owner purges notebook | global tombstone, folder deleted, Nextcloud drops the shares | share gone |
| recipient leaves | disappears from the owner's list | confirm (warns about unsynced changes) → `deleteShare` for every id in `shareIds` (one left would mount it again) → forget locally |

**"Share gone" needs two signals:**

```mermaid
flowchart LR
    Q{"OCS listing succeeded<br/>and lacks the share?"} -->|"no"| Keep["keep"]
    Q -->|"yes"| R{"PROPFIND on<br/>remoteBasePath"}
    R -->|"readable"| Lag["keep, retry next pass<br/>(server lag)"]
    R -->|"404/403"| Gone["gone"]
    M["in OCS, root 404"] --> Moved["mount moved:<br/>take the new file_target"]
```

When gone, **native**:

- no unsynced changes → **forget**: delete notes and notebook locally, no
  tombstone, no remote call, unregister, `markShareEnded`;
- unsynced changes → `shareEnded: true`, frozen read-only in "Shared with me":
  "This notebook is no longer shared with you. N notes had changes that could not
  be saved." **Dismiss** forgets it. No copy out (§4); notes can still be exported.

When gone, **Nextcloud app**: the notebook disappears; an open note turns
read-only with the notice (unsaved edits are lost).

**Stranded notes** (share still active): a notice on the notebook ("N notes have
changes the owner's settings no longer allow to save") with **Discard my
changes** (re-download, remote wins). If the share becomes writable again, they
sync and merge normally.

**Shared again** after it was gone: a new share for a frozen id reattaches it.

**Backups** exclude shared notebooks; restore skips entries whose notebook is
locally shared.

---

## 9. Nextcloud app build

`storage.webdav.js` has no local database and no `nextcloudSync.js`: reads go to
WebDAV (15 s read cache).

- **Registry in memory**: `sharing/sharedRoots.js`, discovery shared with native
  (storage injected). Runs in `initStorage` after the root guard, then at most
  every 60 s when notebooks are listed, when the tab becomes visible, and after
  leaving a share. Feeds `setSharedNotebookBases`.
- **Listing**: own notebooks plus each registered root's `_notebook.json`,
  annotated in memory; note functions see shared notebooks through the resolver.
  Trash views exclude them.
- **Writes**: local-only fields stripped, restricted operations throw,
  `cleanupNoteMedia` skipped for shared notebooks; merge-capable writes (§10.4).
- **Share ended while open**: a write failing with 404/403 refreshes the registry;
  if gone, `markShareEnded` makes further writes throw and the editor shows the notice.
- **Owner side**: OCS with cookie and `requesttoken`.

---

## 10. Concurrent editing and merge

**Scope**: asynchronous collaboration on the file-based sync, made safe by
merging. Real-time collaboration (live cursors, streamed strokes, CRDT text, a
relay) is out of scope: Nextcloud cannot push over WebDAV, so it would need a
relay with its own auth (2–3+ months). The merge serves one user's devices too.

### 10.1 Requirements

- A text divergence never discards anything else (strokes, media, tasks).
- No per-user conflict dialog: two users would choose differently.
- Three-way merge against a base version, not two-way.
- Element winners come from logical clocks (§10.7 B), not wall clocks (unreliable
  across users). Where wall clocks still decide (text primary, stroke order), both
  sides are kept and the result is deterministic (§10.3 B, E).

### 10.2 Known limits

1. Delete vs. concurrent edit: the edit vanishes (in shared notebooks only owners
   delete, §10.3 G).
2. Locked app with local encryption: local wins, the remote edits are lost
   (`attemptMergeEncrypted`). Rare; deserves a visible notice.

### 10.3 Text merge (decided: baseline text, not block ids)

Why a baseline: the merge stays in the storage layer. Block ids in the HTML would
couple it to Trumbowyg (Enter clones attributes), force ids on legacy notes, and
rewrite content at every sync.

**A. Field-independent merge.** `attemptMerge` never returns `null` because of
text. `attemptMerge(local, remote, { base, localAuthor, remoteAuthor })`: pure,
worker-safe; encrypted notes keep the main-thread wrapper `attemptMergeEncrypted`.

**B. Three-way block merge of `content`** (`textMerge.js`).

- **Blocks**: top-level elements; `ul`/`ol` split per `li` (rebuilt by grouping
  items of the same list); runs of bare inline nodes form one block; whitespace
  runs dropped. Keys are normalized outer HTML without hint spans.
- **Alignment**: in-house diff3 (LCS with prefix/suffix trimming, bounded at 25M
  cells, ~150 lines, no dependency).

| Situation | Result |
|---|---|
| one side changed | that side |
| both made the same change | it |
| both changed one block differently | **conflict**: primary in place, the other right after it with a hint |
| inserted on one side | kept, placed by its neighbours |
| inserted at the same place by both | both, no hint |
| deleted on one side, unchanged on the other | deleted |
| deleted on one side, edited on the other | the edit (lossless) |

- **Changes of both sides in one region**: each side is aligned with the base on
  its own and turned into changes of base ranges. Changes of different base blocks
  all apply; a change the other side already contains yields to it; a deletion
  around the other side's edit keeps the edit; one base range changed on both sides
  is resolved as a small region of its own, so one conflict does not spread. A
  changed table or row is paired with its base version.
- **Tables** both sides changed merge one level deeper: rows aligned like blocks,
  a row changed on both sides merged cell by cell; only a cell changed differently
  is a conflict (primary text, then the other in a hinted `<div>`, in that cell).
  Compared by content, not attributes. Kept whole twice when shapes differ (column
  added or removed, `colspan`/`rowspan`, nested table, unparseable). Two tables
  without a baseline merge only if they share a row.
- **Convergence**: the output does not depend on which side is local. Primary =
  the note with the later `modified`, tie → smaller content hash. A duplicate
  carries a deterministic conflict id (hash of both versions), so simultaneous
  merges give identical blocks.
- **Idempotency**: hints are ignored when comparing, so the other device sees no
  new conflict after taking the merge.
- **No baseline** (never synced here, restored, missing): `local` vs `remote` by
  LCS; one-sided blocks kept; differing blocks in one gap are conflicts. Noisy
  once, then a baseline exists.
- **Hint**: `<span class="merge-hint" contenteditable="false" data-conflict="<id>" data-by="<uid>">`,
  shown as an amber ⚠ with a tooltip ("Conflicting version — edited by <user>") on
  hover, focus or tap. Icon and transient attributes are added at render and
  stripped in `getContent()`, so stored HTML keeps only `class`,
  `contenteditable`, `data-conflict`, `data-by`. Stripped for recognition, search
  and export. The user resolves by deleting the unwanted block. Read-only
  recipients see it but cannot resolve it.
- Tested by `textMerge.property.test.js`: random paragraph and table edits by two
  writers (convergence, idempotency, nothing lost).

**C. Baseline store `noteBase`** (native; DB version 6, additive). The text as
last known on the server **and acknowledged by this device**.

- **Written** only at sync boundaries: after an upload (the exact content sent,
  even if the user kept typing) and after a download is saved. Not by a
  classify-time merge (the upload after it sets it).
- **Never written** by local edits, etag-only paths or restore.
- **Kept** while the note is in the trash.
- **Removed** with the content record (same transaction where possible): purge,
  permanent delete, forgotten shares, `clearAllData`, `purgeLocalData`.
  `initStorage` drops rows without a live index entry.
- Encrypted with local encryption, read on the main thread; locked → the local-wins
  fallback (§10.2 #2).
- Never uploaded, backed up or merged into notes.
- Backups written after the bump to 6 are refused by older clients
  (`checkCompatibility`): update all clients together.

**D. Dialog policy.** Notes in shared notebooks, and in own notebooks with
recipients, never show the blocking conflict dialog. It remains for other notes,
reachable only with structurally invalid data.

**E. Clock skew**, accepted: stroke order stays by `time[0]` (deterministic, so
convergent); skew only reorders strokes of simultaneous authors.

**F. Author**: `lastModifiedBy` (Nextcloud uid), set on every upload (native,
`fetchUserId`) and PUT (Nextcloud app), labels the hint. A merged remote file is
attributed to its merger. Legacy notes get a generic label.

**G. Delete vs. concurrent edit.** Delete wins for `deleted`. A recipient's edit
of an owner-trashed note syncs into the trashed note (the owner can restore it).
An open note turns read-only with a notice when its deletion arrives. A
recipient's edit of an owner-purged note is stranded (§5.4).

### 10.4 Nextcloud app write path

Writes are read-modify-write of the note file (`_applyNoteUpdate`: GET, overlay,
PUT), and strokes are sent in full on every save. Without care the last PUT
replaces the other writer's work. So:

- `If-Match` on the PUT; on 412, GET again, merge, retry (bounded).
- Merge, not overwrite: `attemptMerge(existing, incoming, { base })`.
- Baseline in memory per open note: the content loaded, then after each PUT the
  content sent (not the editor's newer text). Nothing persisted.

### 10.4a The text of an open note (both builds)

`NoteCanvas/liveText.js`, so the editor never overwrites text it has not seen:

- **Guarded saves (native)**: each `SAVE_CONTENT` carries `expected`, the text it
  replaces. The worker refuses it if storage holds something else (checked before
  and inside the write transaction) and answers `stale`; every save answers
  `saved`/`stale`/`failed`.
- **Reconcile**: on a refused save and on every external `datachange` (sync; on
  the Nextcloud app `source:"merge"`), the stored text is read in write order
  (worker `READ_CONTENT`; Nextcloud app: flush, then GET) and, if not the editor's
  own, merged three-way into the editor and stored. The caret keeps its character
  position; undo history is cleared.
- **Base** = the editor's newest accepted save, in the editor's HTML form. After a
  merge is shown, the stored version stays the base until the merged save is
  accepted, so a second remote version cannot read the user's edits as deletions.
- A stale save reconciles at once, not at the next pause: deferring could lose
  the last edits if the note closes.

### 10.4b Live updates of an open note (both builds)

`NoteCanvas/liveRefresh.js` decides **when** to look; `NoteCanvas._liveCheck`
**what** a look does.

```mermaid
flowchart TB
    T["every 5 s, window visible and online"] --> W{"writing?<br/>stroke, finger down, pen hovering,<br/>or input in the last 2.5 s"}
    W -->|"yes"| Wait["wait for the next pause"]
    W -->|"no"| N{"build"}
    N -->|"native"| L["liveNoteSync.js<br/>Depth 0 PROPFIND of the note file"]
    L -->|"etag changed or local edits"| Plan["worker: liveSyncPlan.js<br/>merge, save, upload"]
    Plan -->|"cannot handle"| Full["full sync of the notebook<br/>at most every 15 s"]
    N -->|"Nextcloud app"| R["remoteNoteChange<br/>Depth 0 PROPFIND"]
    R -->|"changed"| TI["note-file worker:<br/>takeInStoredNote, delta"]
    Plan --> Apply["apply delta if the user still pauses"]
    TI --> Apply
```

- **Cadence**: `LIVE_CHECK_INTERVAL_MS` = 5 s while visible and online; the first
  look after coming back waits `QUIET_MS`. Stops on close.
- **Never while writing**: no request, storage access or redraw during a stroke, a
  finger down, a hovering pen (the earliest sign of writing), or within `QUIET_MS`
  (2.5 s) of the last input. Listeners only record a timestamp. A look that finds
  a change after writing resumed reports `deferred`; a `datachange` during writing
  is held (`pendingLiveUpdate`). Both run at the next pause.
- **Native, open note synced by itself** (`liveNoteSync.js`): one Depth 0 PROPFIND.
  Only if the etag changed or the note holds unsynced edits: download the text (if
  changed), list the media folder; the worker plans the rest (`liveSyncPlan.js`) as
  the full sync would for this note (both changed: merge with baseline, save,
  upload against the server etag; server only: save; device only: upload). The
  main thread sends the upload; the worker marks it synced (unless edited
  meanwhile) and records the baseline; the editor takes in the delta. Everything
  else comes back as "full" and the notebook's full sync runs instead, at most
  every 15 s: local encryption, media to transfer, a moved, restored or never
  uploaded note, an unmergeable conflict, a 404. Never at the same time as a full
  sync (`sync.runExclusiveSync`). Other notes of the notebook wait for close.
- **Native fallback**: `autoSync.syncIfNotebookChanged`: `hasRemoteChanges` (Depth 1
  listing of the notebook's notes by etag) and, on a change, a silent `performSync`.
  Within the sync cooldown, `deferred`.
- **This device's edits go up at the pause (native)**: a look also syncs when the
  open editable note has `synced: false`. A note that could not be uploaded is
  retried after `PUSH_RETRY_MS` (2 min). A viewer's note is never pushed.
- **Nextcloud app**: `remoteNoteChange` (Depth 0, compared with `_noteSync`'s etag,
  skipped while an own save is queued) and, on a change, `takeInStoredNote`: the
  note-file worker GETs, parses and merges, returns the delta. If no own save came
  between (`noteSyncUnchanged`), the user still pauses, the editor's text is
  unchanged and LiveText is not reconciling, the editor applies strokes
  (`_applyTakeIn`) and text (`LiveText.applyMerged`) and adopts the version
  (`adoptRemoteNote`) in one synchronous step. If an own save came between, it
  already merged.
- **Strokes saved at the pause (Nextcloud app)**: `StrokeManager._save` does not
  write on this build; stroke end asks `liveRefresh.whenIdle()` for `forceSave()`,
  one timer `QUIET_MS` after the last input.
- **A merge is a visible change (native)**: `fullSync` reports merged notes as
  `mergedNoteIds`, so the sync announces `datachange` and the editor takes the
  other side in.
- **Take-in, both builds** (`_takeInNote`): decided stroke by stroke (no
  stroke-count gate). New strokes are appended and painted alone
  (`CanvasRenderer.drawAddedStrokes`), undo history kept. Removed or moved strokes,
  media changes or a new background rebuild the canvas. Media compare without
  runtime fields, so PDF notes are not rebuilt each time. Only what the editor holds
  beyond the stored version is written back (writing the merge always made two
  editors hand uploads back and forth).

### 10.4c Writing performance: the main thread is the pen's

No whole-note `JSON.parse`/`stringify`, stroke merge or stroke-list post on the
main thread while a note is open. Measured (jsdom, indicative): 5,000 strokes
(6 MB) parse in 37 ms and merge in 108 ms; 20,000 in 207 and 496 ms; posting
5,000 strokes took ~52 ms per pen lift.

- **Saves carry only unconfirmed strokes** (`StrokeManager`): it tracks the version
  storage holds; a save sends changed strokes and erased ids. Native answers
  `STROKES_SAVED`; unanswered strokes go with the next save. Nextcloud app:
  `updateNoteCoalesced` carries `strokesPartial` (a newer snapshot includes every
  unconfirmed stroke an older one did). Storage merges them by element
  (`noteMerge.resolvePartialStrokes`).
- **Take-ins as deltas** (`liveTakeIn.js`): the editor sends ids and versions, its
  unconfirmed strokes and small fields; the worker rebuilds the editor's note,
  merges (`mergeNoteParts`), and returns strokes added, changed, removed, the new
  order if needed, and small fields. Same strokes on both sides → stroke merge
  skipped. A property test holds the delta equal to a full merge.
- **Where**: native storage worker (`TAKE_IN`, `MERGE_TEXT`, `LIVE_SYNC`,
  `LIVE_SYNC_COMMIT`, after the editor's saves). Nextcloud app: note-file worker
  (`workers/noteFileWorker.js` running `noteFileOps.js`) for saves, take-ins and
  LiveText. `noteFileClient.js` runs them inline when no worker starts (tests, or a
  CSP without `worker-src`): smoothness lost, never correctness. Workers parse HTML
  with linkedom (`textMerge.useHtmlParser`; suite also run as
  `textMerge.linkedom.test.js`).
- **Applying is short and yields to input**: only while the user still pauses
  (text: only if unchanged since the merge was asked); otherwise at the next pause.
- **Measuring on devices**: `utils/perfMonitor.js` (development builds, or
  `localStorage.setItem("noteberg_perf", "1")`) logs long tasks (≥ 50 ms) with the
  steps under way and whether the user was writing; a full sync logs its time.
  Chromium engines only.
- **Raw uploads (native)**: `nc_put_file` takes raw bytes (the HTTP plugin sends
  JSON number arrays, ~1.5 s for 1.3 MB). Narrow: the WebView names only an encoded
  path in the user's files or upload area and the conditions; server and login come
  from stored credentials; PUT only. Fallback: the plugin (`nextcloudSync.putFileRaw`).
- The Nextcloud build emits workers into `js/`; its CSP allows `worker-src 'self'`.

### 10.5 Out of scope

Character-level merge inside a block, CRDT/OT, presence, live strokes while drawn,
per-user undo across sessions, per-stroke authorship, block ids.

### 10.6 Checks and residual risks

- Not verified in a real browser: Trumbowyg and the hint span (jsdom cannot run
  Trumbowyg). The code does not depend on it (`renderMergeHints` re-applies
  `contenteditable` and the label each time; DOMPurify keeps `class`,
  `data-conflict`, `data-by`, tested). **By hand**: type next to a hint, Enter
  beside it, undo and redo across it.
- Edits of adjacent blocks can show as one conflict (as in git); still lossless.
- A locked app with local encryption takes the local-wins fallback (§10.2 #2).
- Hint attribution is per note (§10.3 F).

### 10.7 Element-level merge

**Why.** A merge by note (the newer `modified` wins the whole copy) loses
concurrent element edits:

| Concurrent edits | Merge by note |
|---|---|
| A moves strokes, B saves later with stale copies | A's move undone |
| A inserts space, B draws below it before seeing it | the shift undone |
| A inserts space after B's new strokes landed | B's strokes left behind |
| A part-erases a stroke, B moves it | original deleted, pieces at the old place (accepted) |
| A and B move, crop or reorder one media item | newer note wins; z-order by array |

Rejected: an edit lock (offline editing is a main feature, a lock is never
complete) and a CRDT library (it cannot express "insert space moves what you have
not seen", and would replace the readable note JSON with a binary history).

**Decisions**: delete wins over a concurrent move or part erase of
the same stroke; a stroke crossing an insert-space line is not moved (moves when
`minY > startY`; media when `y > startY`; pages only by page operations).

**A. One merge everywhere.** `mergeNoteParts(a, b)` in `noteMerge.js` (wrapped by
`attemptMerge` for text and bookkeeping), worker-safe, used by native `fullSync`,
the download race in `applySyncResult`, the Nextcloud writer (`_mergeWithRemote`),
the editor's take-in and the native storage worker. Property-tested:
**commutative, associative, idempotent**.

**B. Hybrid logical clock** (`hlc.js`). Each change gets
`<time base36, 9>-<counter base36, 3>-<deviceId>`; string order is time order.
Taking in a version advances the clock past its stamps, so an edit after seeing
another is always larger, whatever the wall clocks. Device id: per installation on
native (`localStorage`), per page load on the Nextcloud app (two tabs, two writers).

**C. Per element** (strokes, media, recordings, tasks; each has `v`, the stamp of
its last change):

| Situation | Result |
|---|---|
| id on one side | kept |
| tombstoned on either side | deleted (delete wins) |
| on both sides | larger `v`; equal `v` = equal content |
| `title`, `background`, `penPresets`, `pdfSource`, `pageFormat` | per field, larger stamp in `fieldVersions` |
| stroke order | `time[0]`, then id |
| media z-order | sortable key `z`, then id |

- **Undo of a delete**: every deletion records its stamp in `note.tombstones[id]`;
  an element brought back carries `restores` = that stamp, and lives while a copy
  restores the newest deletion. `restores` merges on its own (largest of all
  copies), else a copy from a writer who never saw the undo would take it away.
  Ids stay (task links keep working). Limit: two writers delete one element and one
  undoes; the undo wins if its deletion was the later one.

**D. Shifts: insert space and page operations as recorded operations.**

- Each shift appends `{v, y, delta}` to `note.shifts` (stamp = id and device).
  Page operations add `undoes` (§ below), `pages: true` and `seen`.
- Each element records the shifts it has **seen**: `seen`, a vector
  `{deviceId: newest shift stamp seen}`, stamped on every element a device creates
  or changes (absent while a note has no shifts).
- **Normalization**, the last step of every merge, is a function of the element as
  last edited (its *base*) and the set of shifts only, so groupings agree:
  - the base is recovered from the version (`<v>+<shift v>+…` lists shifts applied
    since the edit; their deltas are taken back);
  - every shift the edit had not seen is replayed in `v` order: the element moves
    by `delta` if its top (media `y`) is below the line;
  - `seen` stays what the edit saw; a listed shift counts as applied.
- **The shifting device** stamps what it moved, and what lies below the line but is
  deliberately left in place. An undo of an insert space is the opposite shift.
- **Undo records** (`undoes: <stamp>`): an element that had not seen the undone
  shift moves back by exactly what it moved, zero if it did not move. Needed because
  a removed page's line is its end and its return's line its start. Insert space
  still records a plain opposite shift. Old clients replay the line (display only;
  updated devices repair it).
- **Lines are transformed** (`shiftTransform.js`): a shift's line is
  measured in the note as its device had it. Before it is replayed on an element,
  it is moved through every shift the element's position includes that the shift
  had not seen (recursive, memoized). A delta other than the shift's own is written
  into the version (`<stamp>~<delta>`); an element with unseen shifts ends its
  version in `+=` so old clients' merge (0.5.44 and before) leaves it alone. Positions within 1e-4 are
  equal. A shift without `seen` (old clients) applies raw. Pages follow only
  `pages: true` shifts. Details: [pdf_pages_design.md](pdf_pages_design.md) §9 R10.
- **Text boxes** follow shifts: a box carries `data-y0`, `data-at`, `data-seen`, and
  its `data-y` is `data-y0` with unseen shifts replayed (`boxShifts.js`). A box
  without the record (old clients drop it) is never replayed.
- **Growth** (`noteMerge.elements.test.js` "what insert spaces cost"): one entry
  per shift (< 80 bytes) and one stamp (~25 bytes) on each element it moves without
  the element having seen it; a later edit resets the version. 100 such shifts ≈
  2.5 KB per untouched element. Tombstones: one stamp per deleted id. Normalization
  is O(elements × shifts) per merge. Fine for hundreds of shifts, not tens of
  thousands. Nothing is pruned.
- **Pruning (later)**: a shift can go once no device can still bring an element
  that has not seen it (causal stability): each writer would publish its newest
  seen shift, plus an age limit for writers that never return. Then drop the shift
  and its stamps from versions; tombstones likewise.

**E. Derived data.** Recognition is dropped as a whole when the merged ink differs
from both sides', and rebuilt by the usual triggers.

**F. Storage writes merge (native).** The worker's `SAVE_STROKES`/`MEDIA`/`TASKS`/
`RECORDINGS` merge by element inside the write transaction (presets and PDF source
by stamp), so a stroke drawn during a sync cannot drop the other side's elements.
Encrypted notes: decrypt, merge, re-encrypt before the transaction (a short window
remains).

**G. Migration**: none. No `v` = lowest version, no `seen` = no shift seen, no
`shifts` = none.

**H. Tests and known gaps.**

- Property tests: random edits (draw, erase, part erase, move, insert space, media,
  tasks, text) on 2–3 replicas, merged in random orders and groupings (150
  histories; 1,500 checked once). Invariants: nothing disappears unless tombstoned,
  unseen elements below a shift move exactly once, a deleted id never returns.
- **Gap, apps that do not stamp** (before versioned elements): a stroke they move
  keeps its old stamp, so the merge cannot tell which copy changed and keeps the
  older note's; never lost or doubled. Pinned by `nextcloudSync.mixedversion.test.js`.
- **Gap, associativity**: an erase, its undo and an edit of one element on three
  devices; whether the edit survives depends on grouping (all converge). Pinned by
  a `KNOWN GAP` test in `noteMerge.property.test.js`.
- Tasks and recordings keep the older note's order with new ones appended (not part
  of the convergence guarantee).

**I. Implementation.**

- Modules: `hlc.js`; `noteMerge.js` (`mergeNoteParts`, `mergeElements`,
  `normalize`, `mergeVersionFields`); `shiftTransform.js`; `noteVersions.js`
  (`NoteVersioner`: stamping, `assignStackingOrder`, `versionedUpdates`,
  `stampBoxes`).
- **Stamping is central**: the editor keeps the state it last took in (`adopt()`)
  and before each save stamps what differs (`stamp()`), including deletions,
  restores and stacking order. Strokes compare by point count, three sample points
  and style. Each save stamps only what it writes (`_SAVE_STAMPS`).
- **Media `z`** is derived from array order at save, keeping the longest ordered
  run, so a reorder re-keys one item. Pages take no `z`.
- **Storage** `updateNote` merges bookkeeping with what is stored and stamps scalar
  changes made outside the editor.
- **Local encryption**: `tombstones`, `shifts`, `fieldVersions` are unencrypted
  (stamps, ids and lines, no content).

## 11. Sync features sharing relies on

Per-notebook tombstones inside the notebook folder (owner purges reach
recipients), `If-Match` and `attemptMerge` on native, a plaintext wire format, and
chunked uploads that MOVE into the target path (works inside a share with
CREATE/UPDATE).

## 12. Validation status

| Risk | Automated | Still by hand |
|---|---|---|
| pending shares: auto-accept or not (§7.3) | both policies on the mock (`sharedRoots.test.js`) | a real instance with `shareapi_auto_accept_share` off |
| granted vs. requested permissions (§3) | reduced permissions, UPDATE without CREATE, drop mid-air | edit a share to UPDATE only in the web UI |
| MOVE race (§7.1): brief `{uuid}` at root | failed move usable via `file_target`, retried | open Files while a share is accepted |
| `oc:owner-id` (§7.4) | present, absent (OCS fallback), different case | the oldest supported Nextcloud |
| multi-writer merge (§10) | two interleaved writers on both builds, convergence, retries | two real users on one note (native/native, native/Nextcloud app) |

## 13. Decision log

| # | Decision |
|---|---|
| 1 | Unit of sharing: a notebook folder, by Nextcloud user share. |
| 2 | Read-only = `1`, can-edit = `7`. No `DELETE`, no `SHARE`. |
| 3 | Recipients never delete, move or copy; can-edit may rename and recolor (§4). |
| 4 | Recipients can leave a share; only their access goes. |
| 5 | "Share gone" needs two signals; unsynced changes are frozen with a notice, never copied out. |
| 6 | Recipient folder `/Shared_NoteBerg/{notebookId}`; paths always from OCS `file_target`, percent-encoded per segment. |
| 7 | Sharing fields are local only; absent `origin` = own. |
| 8 | Paths resolve through a base registry; ended shares throw. |
| 9 | Merge baseline in `noteBase` (DB 6) on native; in memory on the Nextcloud app. |
| 10 | The Nextcloud app is fully in scope (sharing and merging writes). |
| 11 | Shared notebooks are not backed up. |
| 12 | Elements merge by per-element HLC versions; one merge function everywhere (§10.7). |
| 13 | Delete wins over a concurrent move or part erase (§10.7). |
| 14 | Insert space and page operations are recorded shifts, replayed on elements that had not seen them; strokes crossing the line stay (§10.7). |
| 15 | No edit lock, no CRDT library (§10.7). |
| 16 | Undo of a delete uses `restores`, not a fresh id (§10.7 C). |
