# NoteBerg: architecture

NoteBerg is a note-taking app built with **Tauri v2** (Rust backend, Vite and
vanilla JS frontend). It runs as a desktop app (Windows, Linux, macOS), an Android
app and a Nextcloud web app, with almost all frontend code shared.

```mermaid
flowchart TB
    subgraph FE["Frontend (Vite, vanilla JS)"]
        Canvas["NoteCanvas<br/>drawing, text, media"]
        UI["UI and router<br/>overview, settings, modals"]
        Store["storage.js / storage.webdav.js<br/>sync engine"]
        Worker["StorageWorker.js<br/>saves, merges, live sync"]
    end
    subgraph BE["Tauri backend (Rust)"]
        Keyring["OS keychain"]
        Audio["native audio"]
        Sidecar["recognition sidecar<br/>(Windows)"]
        Backup["backup .zip"]
        Upload["raw uploads<br/>nc_put_file"]
        MCP["MCP server<br/>(desktop, opt-in)"]
    end
    Canvas --> Worker
    Canvas --> Store
    UI --> Store
    FE -->|"Tauri commands"| BE
```

## Platform variants

Chosen by `VITE_PLATFORM`.

| Platform | Value | Storage | Audio | Recognition |
|---|---|---|---|---|
| Desktop | *(unset)* | IndexedDB | native (Windows, Linux) | sidecar (Windows) or AI |
| Android | *(unset)* | IndexedDB | native (Kotlin plugin) | AI only |
| Nextcloud app | `nextcloud` | WebDAV | import and playback only | AI only, via PHP proxy |

---

## Data layer

### IndexedDB schema (native builds, v6)

The index is small and fast to scan; content is loaded only when a note opens.

**`notes`**: index, never encrypted.
```
id, notebookId, title, created, modified, version,
synced, lastSyncedEtag, deleted, purged, previousNotebookId,
restoredAt, encrypted, background, formatVersion, tags,
hasStrokes, hasContent, hasRecognition,
media[]       (id, name, type, size, deleted; no fileIds)
recordings[]  (id, name, duration, deleted; no fileIds)
```

**`noteContent`**: full payload, encrypted when `note.encrypted`.
```
id, content (HTML with text boxes), strokes[], deletedStrokes[],
media[] (id, fileId, name, type, size, x, y, width, height,
         rotation, cropData, pdfPage, deleted), deletedMedia[],
tasks[], deletedTasks[], recognition, penPresets[],
pdfSource   (file of the first PDF page that has one),
pageFormat  ({size: a4|letter, orientation}; absent = A4 portrait; notes without a PDF),
recordings[] (id, fileId, name, duration, created, deleted), deletedRecordings[]
```

**PDF pages** are `pdf-page` media items stacked from y = 0, each naming its
file and page, so pages of several PDFs can follow each other; blank pages have
no file. Page operations (delete, insert blank, add from PDF) move the content
with its page and record line shifts. See [pdf_pages_design.md](pdf_pages_design.md).

| Store | Holds |
|---|---|
| `notebooks` | id, title, description, color, created, modified, version, synced, lastSyncedEtag, deleted, purged, plus local-only sharing fields |
| `files` | `id` (fileId), `data`, `type`, `size`, `created`, `encrypted`. Images, audio, PDFs. A file never changes under its id |
| `settings` | key/value configuration |
| `recognitionJobs` (v5) | the AI recognition queue; local only, never synced. Its text is encrypted with local encryption |
| `noteBase` (v6) | per note, the text as last known on the server: the ancestor of the three-way text merge. Written at sync boundaries only, never uploaded or backed up |
| `NoteBergPdfText` (own database) | cache of PDF text in blocks of 50 pages; never synced or backed up, may be deleted. See [search_design.md](search_design.md) |

There is no stored thumbnail ([Overview thumbnails](#overview-thumbnails)).

### Search

`src/modules/search/`: one search (`searchNotes.js`) for the overview and MCP.
Titles first, then text and handwriting, then PDFs, each result reported as
found. PDF text is read once and stored, in the background too. The Nextcloud
build stores no PDF text. See [search_design.md](search_design.md).

### Storage worker

- **Native:** every IndexedDB write from the canvas goes through
  `StorageWorker.js`, a sequential queue (no read-modify-write races), so drawing
  stays smooth. It encrypts before writing and runs the heavy work of an open
  note: merges (`TAKE_IN`, `MERGE_TEXT`) and its live sync (`LIVE_SYNC`).
- **Nextcloud app:** no storage worker; `workers/noteFileWorker.js` parses, merges
  and takes in note files off the main thread (linkedom as HTML parser).

Messages: [note_editor_architecture.md](note_editor_architecture.md#storage-handoff).

### WebDAV storage (Nextcloud app)

`storage.webdav.js` replaces `storage.js` by Vite alias, with the same exported
functions, so callers are platform-neutral. Files on the server use the layout of
[sync_architecture.md](sync_architecture.md#remote-folder-structure).

---

## Sync

Nextcloud, OneDrive or Google Drive, one at a time, behind one provider contract.
Engine, providers, encryption and merge: [sync_architecture.md](sync_architecture.md).

**Nextcloud login** uses Login Flow v2. Credentials (`serverUrl`, `loginName`,
`appPassword`, `userId`) live in the OS keychain.

- `loginName` is only for Basic auth. WebDAV paths need the internal `userId`
  (different on LDAP/AD and for email or alias logins), read from
  `GET /ocs/v2.php/cloud/user` at login and backfilled for older credentials. If
  the lookup fails, the login name is used and the lookup retried after 5 minutes.
  URLs are built in `getDavAccount()`. The Nextcloud app takes `OC.currentUser`.
- Native uploads use `nc_put_file` (`nc_upload.rs`) with raw bytes: the HTTP
  plugin would send a JSON array of numbers (about 1.5 s for 1.3 MB).

### Merging and live updates

One pure module, `noteMerge.js`, merges two versions of a note for native sync,
the Nextcloud app, the open editor and the storage worker. It never gives up a
whole note because of text.

- **Elements** (strokes, media, tasks, recordings) merge one by one by hybrid
  logical clock stamps (`hlc.js`), independent of wall clocks. A deletion wins
  unless the other side restores the element.
- **Text** (`textMerge.js`) merges three-way against `noteBase`: blocks and table
  rows aligned, different blocks combined, boxes by id. If both changed one block,
  both are kept and one carries a conflict hint. Convergent and idempotent.
- **Open notes** take in other devices' changes (`NoteCanvas/liveRefresh.js`,
  `liveTakeIn.js`, `liveNoteSync.js`) without losing undo history.

Design: [notebook_sharing_design.md](notebook_sharing_design.md) §10.

---

## Notebook sharing

A whole notebook shared as a Nextcloud folder share, read-only or can-edit. Off by
default; when off, no sharing code runs. Recipients see "Shared with me".

- Sharing fields on a notebook (`origin`, `remoteBasePath`, `ownerUid`,
  `sharePermissions`, `shareIds`, ...) are local only: stripped from uploads, never
  taken from a downloaded `_notebook.json`, never backed up.
- Native sync runs once per root (own `/NoteBerg/` and each share's mount point,
  `storagePaths.js`, `sharing/sharedBases.js`); a root guard refuses anything else.
- The Nextcloud app uses the same OCS calls and keeps sharing state in memory.
- Recipients cannot delete, move or copy a shared notebook; "Remove from my list"
  leaves the share.

Modules: `src/modules/sharing/`. Design: [notebook_sharing_design.md](notebook_sharing_design.md).

## MCP server

Desktop only, off by default, read-only. `src-tauri/src/mcp.rs` listens on
`127.0.0.1` behind a bearer token and forwards each request to the webview, where
`mcpBridge.js` answers with the normal storage functions (so encryption, text
boxes and search behave as in the app). Requests are logged (`mcpAuditLog.js`).
Connections are accepted only after storage init and auto-unlock. See
[mcp_design.md](mcp_design.md).

## Backup and restore

Native builds only. Settings → Backup writes all local data into one `.zip`
(optionally AES-256) and restores it without destroying anything. Rust
(`backup.rs`) owns the archive; JS streams one entry or chunk per IPC call, so
neither side holds the whole archive. Android goes through the Storage Access
Framework (`BackupFilePlugin.kt`). Restored notes carry `restoredAt`, so the next
sync uploads them as they are. See [backup_restore_design.md](backup_restore_design.md).

---

## Text

Typed text lives in **text boxes**: `.text-box` wrappers in `note.content` with
`data-box-id`, `data-x`, `data-y`, `data-w` (height follows the text). Text from
before boxes is the implicit main box, wrapped only when the user first moves or
resizes it, so no note is rewritten on open.

- Inside `content`, so merge, search, tasks, MCP and older app versions (which
  show box text as paragraphs) keep working. Boxes merge by id and follow shifts.
- One Trumbowyg instance, on the active box; other boxes are static HTML, as in
  thumbnails and PDF export (`styles/textBoxes.css` shared).

See [text_boxes_design.md](text_boxes_design.md) and
[note_editor_architecture.md](note_editor_architecture.md).

## Drawing

```javascript
{
  id: "uuid",
  x: [x0, x1, ...], y: [y0, y1, ...],   // content pixels
  pressure: [p0, ...],                   // 0.0–1.0
  time: [t0, ...],                       // ms
  colorIndex: 0,                         // theme palette index
  width: 2,                              // content pixels
  pointerType: "pen",                    // pen | touch | mouse
  type: "pen",                           // pen | marker
  _deleted: false,
}
```

Parallel arrays rather than point objects: compact and fast to serialize.

| Mode | Does |
|---|---|
| `pan` | scroll and zoom (default) |
| `draw` | freehand strokes |
| `eraser` | whole strokes or parts |
| `lasso` | select, move, resize, rotate, copy, delete |
| `text` | text boxes; a tap on empty page starts one |
| `insert-space` | shift content down |

A stylus switches to `draw`. In `draw`, scribbling over ink with a pen erases it
(scratch-out); the pen toolbar switches this off, per device (`displayPrefs.js`).
Pen presets (type, color, width) are saved per note
in `penPresets`. Pipeline, rendering and undo: [note_editor_architecture.md](note_editor_architecture.md).

---

## Handwriting recognition

| Backend | Platforms | Trigger | Geometry |
|---|---|---|---|
| Windows Ink sidecar (default on Windows) | Windows | automatic, 2.5 s after the last stroke change; batch at start for unrecognized notes | exact word boxes |
| AI vision model (opt-in) | all | manual, queued | a coloured band, not a box |

The AI backend sends nothing until a provider is configured and the user consents
to its host. Recognition text is searchable and syncs like any note field.

**Sidecar** (`NoteBerg.Recognition`, .NET, started by Tauri): a local HTTP
endpoint using `InkAnalyzer` with `SetStrokeDataKind(Writing)`, which groups words
and lines itself. Strokes go in **temporal order** (do not sort them).
`POST /recognize?language=...` with `[{ id, points: [{x, y, pressure}] }]` returns
a bare array of `{ text, boundingBox }`; the client stores `{ fullText, words }`.

**AI**: started from the toolbar; a persisted serial job
(`recognition/recognitionQueue.js`) rasterizes ink to one PNG per page with six
pale bands, sends one request per page (OpenAI-compatible or Replicate; Nextcloud
via the PHP proxy), and stores words with the band's `yRange`, tagged
`precision: "approximate"`. See [ai_integration_design.md](ai_integration_design.md).

---

## Audio recording

```mermaid
flowchart LR
    Mic["microphone"] --> Cap["capture<br/>WASAPI / ALSA / AudioRecord"]
    Cap -->|"lock-free ring"| DSP["shared DSP chain"]
    DSP --> Enc["encoder<br/>AAC .m4a or WAV"]
    Enc --> Tmp["temp file"]
    Tmp -->|"4 MB chunks"| JS["JS: files store"]
```

### Shared DSP chain

Same chain on every native platform, so recordings sound the same everywhere:

1. Downmix to mono.
2. High-pass 80 Hz (2nd-order Butterworth): removes DC and rumble.
3. Slow AGC: -20 dBFS RMS over 400 ms, gain -6 to +30 dB, up at most 3 dB/s, down
   at most 30 dB/s, interpolated per sample over 10 ms blocks, frozen within 6 dB
   of the noise floor (silence is not amplified).
4. Look-ahead limiter: 5 ms delay, -1 dBFS ceiling, ~80 ms release.
5. 5 ms fades at pause and resume.

Implemented twice: `src-tauri/src/audio_dsp.rs` (Windows, Linux) and `AudioDsp.kt`
(Android; JNI could not be verified without a device build). **Constants must stay
identical**: `AudioDspTest.kt` mirrors the Rust tests.

**Gain boost**: an aggressiveness value 0.0–1.0 lowers the noise-floor margin from
6 dB to 1.5 dB. Default per device (`audioSettings.js`, Settings → Appearance,
default 0.0); the sound dialog's slider overrides it for the running recording
(`native_audio_set_aggressiveness`), read every ~40 ms.

### Windows (WASAPI, `cpal`)

- The capture callback only checks pause and pushes into a lock-free ring
  (`rtrb`, ~8 s of 48 kHz stereo): no allocation, locks or I/O (those caused clicks).
- Worker thread `noteberg-audio`: drains the ring, runs the DSP, encodes, publishes
  the post-DSP peak for the meter.
- Both threads register with MMCSS "Pro Audio". Frames the ring cannot take are
  counted (`lost_frames`) and replaced by the same span of silence, so the
  timeline never shortens (without it, 51 s played back as ~20 s).
- An encoder error sets `worker_failed`, reported through the 100 ms amplitude poll.
- Shutdown order: drop the stream, then clear `running`; the worker ends on
  "ring empty and not running".
- AAC-LC in MP4 (`.m4a`, mono, 96 kbps, Media Foundation `IMFSinkWriter`), ~43 MB
  per hour. WAV fallback where Media Foundation is missing (Windows N).

### Linux (ALSA, `cpal`)

Same module as Windows (`desktop_audio`), with these differences:

- PipeWire and PulseAudio through their ALSA plugin (`default` device).
- No priority boost.
- Always WAV (mono, device rate, ~318 MB/hour at 44.1 kHz): no AAC encoder is sure
  to be installed.
- Without a microphone, `default` may open and stay silent or block: `start()`
  opens it on its own thread and fails with "No audio input device found" after 3 s
  without a buffer (5 s in all).

Other platforms: `native_audio_start` returns an error.

### Android (`AudioRecorderPlugin`)

- `AudioRecorderEngine`: `AudioRecord` with `VOICE_RECOGNITION` (bypasses OEM AGC
  and noise gating), mono PCM16, 48 kHz or 44.1 kHz → DSP → `MediaCodec` AAC-LC
  48 kbps → `MediaMuxer` MP4. Timestamps from samples, so pauses splice cleanly.
- Fallback when the engine fails: `MediaRecorder` (VOICE_COMMUNICATION, 44.1 kHz,
  32 kbps, no gain stage).
- Commands: `start` (returns `{ pipeline, fallbackReason? }`, logged), `stop`,
  `pause`, `resume`, `cancel`, `getAmplitude` (also `failed`), `setAggressiveness`.
- **No foreground service**: recording belongs to an open note. The app holds
  `FLAG_KEEP_SCREEN_ON` while recording, so the background microphone restriction
  never engages (a wake lock would not help: it keys off process importance). A
  microphone service would need a Play Console declaration for every release.
- When the app goes to the background, the recording is stopped and saved
  (`stopRecordingForBackground`) and the sound dialog says why. Android only:
  Windows hides the page when minimized while capture carries on.

### Handing the file to JS

- `native_audio_stop` returns a path; JS reads it in 4 MB chunks
  (`native_audio_file_size`, `native_audio_read_chunk` as `tauri::ipc::Response` =
  ArrayBuffer, `native_audio_delete`): one base64 transfer fails past ~403 MB.
- The temp file is deleted only after the blob is stored. If reading or storing
  fails, `recordingRecovery.js` offers "Save as file…" (`native_audio_export`: `rfd`
  dialog on desktop, SAF through `BackupFilePlugin` on Android). Declined files stay
  until the startup sweep.
- `sweep_orphaned_recordings()` at start deletes temp files of a killed run
  (`noteberg_rec_*` in the OS temp dir; `rec_*` only in the Android app cache).
- Closing a note mid-recording stops and **saves** (`RecordingManager.destroy()`,
  awaited by `NoteCanvas.destroy()`).

### Other builds

- No browser recording path: `RecordingManager` always uses the native one in Tauri.
- Nextcloud app: no recording code; `SoundDialog.js` renders "New recording" only
  with `__TAURI_INTERNALS__`. Import and playback (including `.m4a`) work.

Recordings are blobs in `files` (WebDAV on Nextcloud), metadata in
`noteContent.recordings`: `{ id, fileId, name, duration, created, deleted }`.

---

## Media and files

Images, recordings and PDFs are blobs in `files`, keyed by a `fileId` UUID, and
sync into the note's media folder. Extensions by MIME type: `image/jpeg→.jpg`,
`image/png→.png`, `audio/mp4→.m4a`, `audio/wav→.wav`, `application/pdf→.pdf`, ...

Media items carry positions in content coordinates:
`{ id, fileId, name, type, size, x, y, width, height, rotation, cropData, pdfPage, deleted }`.

### Overview thumbnails

Not stored. `renderNoteSnapshot(canvas, note)` (`utils/noteRenderer.js`) draws a
360×500 preview on demand: background, media (images, first PDF page), text boxes,
task checkboxes and strokes. Not stored because a stored thumbnail changes with
every edit (etag churn on Nextcloud); `_migrateThumbnailsToNoteContent()` (`storage.js`,
v5) strips old ones.

---

## Security

### Credentials

Sync credentials (Nextcloud; OneDrive and Google Drive tokens) live in the OS
keychain only: Windows Credential Manager (`keyring`), macOS Keychain, Linux Secret
Service, Android Keystore-backed AES-256-GCM (`DeviceKeyPlugin`).

### Local encryption (master password)

One setting for everything on the device (`encrypt_local_data`).

| | |
|---|---|
| Key derivation | PBKDF2-SHA256, 600,000 iterations, 16-byte salt (100,000 kept only to read older keys, per-user `iterations`) |
| Cipher | AES-256-GCM, 12-byte random IV |
| Encrypted | note `content`, `strokes`, `media`, `tasks`, `recognition`; every file in `files` (chunked format of `syncCrypto.js`); stored PDF text; recognition job text; notebook `description`; MCP log arguments and errors |
| Not encrypted | the `notes` index (overview renders without key): titles, notebook names, tags, dates, names of recordings and files |

- Switching on or off: `localEncryption.js` converts everything in the background,
  record by record; `local_encryption_applied` tracks completion, the next start
  continues. Installations from before files were encrypted convert the same way.
- Reset of the master password decrypts everything first and keeps the password if
  that fails.
- The master password is kept in the keychain for auto-unlock.
- A notebook description reads as empty if undecryptable and cannot be written
  while locked.
- A save of an encrypted note while locked is dropped and logged, never written in
  plaintext.

### Encryption when syncing

- **Nextcloud:** none. Local encryption is removed before upload (the Nextcloud app
  must read the notes).
- **OneDrive and Google Drive:** optional per folder, with a passphrase of its own,
  independent of local encryption. See [sync_architecture.md](sync_architecture.md#encryption).

---

## Platform details

| Platform | Details |
|---|---|
| Windows | WebView2; microphone pre-granted through the WebView2 profile (`SetPermissionState`, `PermissionRequested`); sidecar polled for readiness, URL via `get_recognition_url`; WASAPI audio; PDF save dialog via `rfd`; Credential Manager |
| Android | plugins `AudioRecorderPlugin`, `DeviceKeyPlugin` (keystore), `PdfSavePlugin` (FileProvider + `ACTION_VIEW`), `BackupFilePlugin` (SAF); `patch-android` removes an auto-added `MODIFY_AUDIO_SETTINGS` permission; min SDK 26 |
| Nextcloud app | PHP app (`appinfo/`, `lib/`, `templates/`), id `noteberg`; Vite bundle served by `templates/index.php`; CSP allows `worker-src 'self' blob:`; recognition proxied by `lib/Controller/RecognitionController.php` (CORS, mixed content; API key stays server-side, per user); `just build-nc` → Vite → `occ integrity:sign-app` → signed tar.gz |

### What the Nextcloud app leaves out

| Subsystem | Native | Nextcloud app | Why |
|---|---|---|---|
| Authentication | app password in keychain | session cookie | the user is logged in; `@nextcloud/axios` sends the headers |
| Local encryption | optional | off | the server controls access |
| Sync engine | etags, conflicts, merge | none: `storage.webdav.js` reads and writes WebDAV; writes still merge with the server version (`noteFileOps.js`, in a worker) and open notes take in changes | the app *is* the server; only concurrent editors need merging |
| Settings | everything | AI access, recognition, sharing | theme and language come from Nextcloud |
| Recognition | sidecar or AI | AI via PHP proxy | the sidecar is Windows-native |
| Audio recording | native | import and playback | no recording UI |
| Tombstones | IndexedDB and WebDAV | WebDAV | native clients on the same folder must see deletions |

---

## Key decisions

| Decision | Why |
|---|---|
| `notes` / `noteContent` split | overview renders without decrypting or loading content |
| Worker for IndexedDB writes and open-note work | drawing never waits on a save, parse, merge or upload |
| Etag-based sync | unchanged files are not downloaded; standard WebDAV |
| Stroke arrays `x[]`, `y[]`, `pressure[]` | compact, fast to serialize |
| Native audio, AAC on Windows | browser WebM has no duration and poor quality; AAC is ~16x smaller than 48 kHz stereo WAV |
| Sidecar as the Windows default | offline, free, exact word positions |
| AI recognition manual and queued | a page costs money and minutes; an automatic trigger would stall closing and bill the whole backlog |
| AI words on a colour band, not a box | model coordinates drift by more than a line; naming a band is perception, not measurement |
| Nextcloud recognition via PHP proxy | CORS and mixed content; the API key stays out of the browser |
| Text boxes inside `note.content` | older versions show them; merge, search, tasks, MCP, export already read `content` |
| One editor instance | memory and DOM do not grow with the number of boxes |
| Three-way text merge against a stored baseline | merge stays in the storage layer; no ids for legacy notes |
| Hybrid logical clock stamps | merge results independent of wall clocks and of who merges |
| Sharing by Nextcloud folder share | no server component of our own; sharing state stays local |
| MCP server in Rust, data via the webview | the webview owns IndexedDB and the key; no second copy |
| Sync providers behind one contract, encryption as a wrapper | the engine stays provider-neutral; a new provider gets encryption by construction |
| OS keychain for credentials | no plaintext secrets; hardware-backed on Android |
| Nextcloud Login Flow v2 | the main password never enters the app; the app password can be revoked |
