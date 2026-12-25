# Security and privacy tests

Each security or privacy promise NoteBerg makes, and the test that holds it.

    just test-privacy                     # the suite below (unit + browser)
    just test-mutation --area privacy     # do the tests notice a removed fix?

## Why tests of promises

Module tests can all pass while a promise is broken: a test asking "is the note
record encrypted?" says nothing about PDFs, images, recordings or notes that
existed before the setting was switched on. What "Encrypt Local Data" promises
is *nothing of my content can be read on the device*.

So the tests here check the promise from the outside, without knowing the code:

- **A marker in everything.** A secret word goes into every kind of content
  (text, strokes, tasks, recognized text, image, recording, PDF, a search). Then
  everything that is kept or sent is searched for it, as text, UTF-16 and Base64.
- **The check must see it first.** Before encryption, or in an unencrypted
  folder, the marker has to be found in each place. Otherwise a test that looks
  in the wrong place would pass.
- **New places fail until decided.** Every database and store must be listed with
  how it is protected. A new one fails the test until it is added, with a reason.

## Promises and tests

Wording from [PRIVACY_POLICY.md](../PRIVACY_POLICY.md) and the [README](../README.md).

| Promise | Test | Kind |
|---|---|---|
| With a master password, note contents including PDFs, images and recordings are stored encrypted | `e2e/privacy.e2e.js` "no content can be read anywhere the app keeps data": IndexedDB (all databases), localStorage, sessionStorage, Cache Storage, OPFS; before and after a restart | browser, marker |
| Titles, notebook names, tags, dates and file names are the only readable content (notebook descriptions and MCP log arguments are encrypted) | `e2e/privacy.e2e.js` "every place the app keeps data is known": `INVENTORY` of databases and stores, `NOTE_INDEX_FIELDS` of the note index | browser, inventory |
| Switching on encrypts what exists; off decrypts; reset decrypts first | `src/modules/localEncryption.test.js`, `e2e/search.e2e.js` (files in both directions, reset) | unit, browser |
| No plaintext is written when the app is locked | `src/modules/storage.test.js` "aborts the save when the app is locked", `src/modules/storage.encryption.test.js` | unit |
| OneDrive / Google Drive with a passphrase receive nothing readable, files included | `src/modules/sync_providers/privacy.sync.test.js` (marker, with an unencrypted folder as control), `crossProvider.story.test.js` (every stored file is `NBE1`) | unit, marker |
| Nextcloud: not encrypted before upload | stated, not a protection; nothing to test | — |
| Without sync or AI set up, nothing leaves the device | `e2e/privacy.e2e.js` "nothing leaves the device": browser requests and Tauri HTTP calls | browser |
| AI recognition asks before sending to another host, again for a new host | `src/modules/recognition/consent.test.js`, `recognitionService.test.js` (no call without consent, none for automatic runs) | unit |
| AI recognition sends an image of the ink only | `recognize(strokes)` receives strokes only; `pageRasterizer.test.js` drops highlighter strokes. **Open:** no marker test of the request itself (needs a fake AI server behind Tauri's HTTP plugin) | design, unit |
| A backup with a password restores only with it | `e2e/backup.e2e.js` "a password-protected backup restores only with its password" | browser |
| MCP answers only with a valid token | `src-tauri/src/mcp.rs` tests (`matched_token_name_*`, `constant_time_eq_*`, `has_origin_header_*`) | Rust |
| Master password unlock, keychain | `e2e/security.e2e.js` | browser |

The mutation check (`scripts/mutation/mutants/privacy.mjs`) removes each
encryption fix in turn: the file encryption, the recognition job and PDF text
encryption, each part of switching on, and the sync upload encryption. Each must
make a test fail.

## Readable on purpose, or open

Recorded here so they are decisions, not gaps.

- **MCP access log** (`NoteBergMcpLog`): arguments and error messages are
  encrypted (`mcpAuditLog.encryption.test.js`); tool, time, token
  name and outcome stay readable for the list. No browser test fills the log:
  the e2e app has no MCP server.
- **Notebook description**: encrypted (`storage.encryption.test.js`
  and the marker scan); the notebook name stays readable.
- **Search words** are not stored (the marker scan covers this).
- **Deleted files on disk**: data deleted or overwritten in IndexedDB may stay
  recoverable on the disk until it is overwritten. Full-disk encryption covers it.

## When to run

- On every change: `just fct` runs all of it except the mutation check. The unit
  tests through `just test`, the Rust tests (MCP token) through `just test-rust`, the browser tests with the whole e2e suite through `just test-e2e`
  (Edge on Windows, Playwright's Chromium on Linux). `just test-privacy` runs
  only this suite.
- After a change to `storage.js`, `StorageWorker.js`, `localEncryption.js`,
  `search/pdfText.js`, the sync providers, or anything that opens a database or
  writes to browser storage: also `just test-mutation --area privacy`.
- A new place that keeps data: add it to `INVENTORY` in `e2e/privacy.e2e.js`
  with how it is protected. A new promise: add a row above, with its test.
