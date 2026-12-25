# MCP server: design

Status: read-only surface (§1) released and verified with Claude Desktop. Write
tools (§5) are not built. Section numbers are stable (code comments cite them).
User guide: [mcp.md](mcp.md).

External AI clients (Claude Desktop, Cursor, ...) read notebooks and notes through
a **Model Context Protocol** server. Off by default, token-protected, **desktop
only** (Windows, Linux, macOS; not Android, not the Nextcloud app). The active AI
features (recognition etc.) share none of this:
[ai_integration_design.md](ai_integration_design.md).

---

## ADR-001: the server lives in the desktop app and reads through the webview

**Context.** All note data is in IndexedDB, **owned by the webview**. With local
encryption the key exists only in the unlocked webview session
(`masterPassword.js`). Android is not a target for MCP clients; the Nextcloud app
has no note-parsing layer.

**Decision.** The server runs in the Tauri Rust process on `127.0.0.1` and answers
every request by calling the webview's existing storage code.

- Rust owns the socket, the tokens and the enabled flag (managed state, like
  `RecognitionState`).
- Each call goes Rust → webview (`eval`) → `mcpBridge.js` → existing functions
  (`getAllNotebooks()`, `getNote()`, search, task markers) → back via `invoke`
  (`mcp_respond`) (§3).
- Connections are accepted only after `initStorage()` and auto-unlock.

**Consequences.**

- No second storage implementation: schema, encryption, sync fields and
  migrations stay in one place. Decryption just works; the key never leaves the
  webview.
- No locked state to handle (ADR-002).
- MCP works only while the app is open. Accepted; clients reconnect.
- The Rust → webview → Rust round-trip is the one new piece of plumbing (§3).

**Rejected.**

| Alternative | Why not |
|---|---|
| A. Server in the Nextcloud app (PHP) | blind to encrypted notes; Nextcloud is one sync backend of several; a public route instead of localhost; would duplicate the note format in PHP |
| B. Rust reads IndexedDB directly | undocumented, version-fragile LevelDB in the WebView2 profile; still cannot decrypt |
| C. Move storage to files Rust can read | re-implements schema, encryption, sync in Rust; taxes every overview render, open and edit with IPC for a rare feature; still cannot decrypt |
| D. SQLite projection cache for headless use | a second store, staleness, server-side search; still cannot serve encrypted content. Only if users ask for headless MCP |

## ADR-002: no MCP-specific lock handling

**Context.** With local encryption, content fields are encrypted and index fields
are not. The master password is always in the OS keyring and auto-fetched at
start (`autoUnlockFromKeyring`); there is no lock action in a running session
(`lockApp()` only on `clearMasterPassword()`).

**Decision.** Start the listener after storage is ready and unlocked, then treat
the vault as unlocked for the server's lifetime.

- One invariant: server up ⇔ app running ⇔ vault unlocked.
- The threat model already trusts the local session (any local process can read
  the keyring); encryption protects the IndexedDB file, not against local
  processes. So the boundary MCP must defend is "no remote or foreign process uses
  the port": the **bearer token** (the `127.0.0.1` bind alone does not stop local
  processes).

Rejected: per-tool "locked" errors (unreachable), a separate MCP unlock per
session (friction without security gain; per-write confirmation stays open, §5).

---

## 1. Tools

| Tool | Uses | Notes |
|---|---|---|
| `list_notebooks` | `getAllNotebooks()`, `getAllNotes()`, `summarizeNotebook()` | adds `noteCount`, `lastNoteModified` |
| `list_notes(notebook_id?)` | `getNotesByNotebook()` / `getAllNotes()`, `summarizeNote()` | index only, no decryption |
| `get_note(id, format, attachment_id?)` | `getNote()` | one tool with a format (below) |
| `search_notes(query)` | `searchNotes()` (`modules/search/`) | title, `content`, `recognition.fullText`, PDF text; `*`/`?` wildcards; returns `{ complete, results }` |
| `get_task_markers(notebook_id?)` | `extractTasksFromNote()`, `deriveTaskLabel()` (`overviewMode.js`) | each marker with a label, `notebookId`, `noteModified` |
| `get_task_marker_image(note_id, task_id)` | `renderStrokeArrayToDataUrl()` | one task's strokes as an MCP `image` block, for markers with `label: null` |

- **Curated lists**: `summarizeNote()`/`summarizeNotebook()` (`mcpBridge.js`) drop
  sync fields (`synced`, `lastSyncedEtag`, `version`, `formatVersion`, `encrypted`,
  `background`, legacy `hasThumbnail`). No `hasPdf` on lists: `pdfSource` is in the
  encrypted content, and loading it per note is what lists avoid. `get_note`
  `metadata` includes `attachments` (the note is loaded anyway).
- **Search results**: id, title, notebookId, `modified`, and which source matched
  (`titleMatch`, `contentMatch`, `recognitionMatch`, `pdfMatch`); full content via
  `get_note`. Stops after 8 s (`SEARCH_DEADLINE_MS`, below `BRIDGE_TIMEOUT` 10 s in
  `mcp.rs`) with `complete: false`; what it read is stored, so asking again gets
  further ([search_design.md](search_design.md) §5).
- **No ReDoS**: a glob turned into a regex (`.*` per `*`) takes 41 s for 3
  wildcards on 800 characters, freezing the app, and an LLM can build such
  queries. So matching is a linear two-pointer matcher (`wildcardMatch`,
  `globQueryMatches`): 50 wildcards on 500,000 characters in ~11 ms.
- **Task labels**: text task → the text of its `<span data-task-id>`; stroke task →
  recognized words whose `strokeIds` overlap it; `null` if none.
- **Images are content blocks, never base64 in JSON**: MCP clients render only real
  `{type: "image"}` blocks; base64 in the marker JSON makes Claude Desktop get
  stuck trying to decode it. Hence the separate tool.

### `get_note` formats

| `format` | Returns | Why |
|---|---|---|
| `metadata` | index fields and `attachments` | no decryption |
| `text_html` | `note.content`, unstripped | formatting is user content; clients can strip tags |
| `recognized_text` | `recognition.fullText` | "what does it say" |
| `recognized_words` | `recognition.words` (`{text, boundingRect}`) | spatial questions |
| `strokes_raw` | `note.strokes` | |
| `strokes_images` | one PNG of the **strokes only**, full height | a source for handwriting recognition. No pages: page breaks are rendering conventions, not data. Offscreen canvas with size cap, `drawStroke`/`getThemePalette`, bounds `getStrokeBounds` (as `_renderSelectionToPng`); not `renderNoteSnapshot` (360×500 thumbnail) |
| `note_pdf` | the app's export (`exportNoteToPdf()`) as an embedded resource | real pages, PDF text, ink over original PDF pages. Called with `note.media` directly (no editor needed). May fail in Claude Desktop (a client issue, see [mcp.md](mcp.md)); `strokes_images` is the alternative |
| `attachments_list` | images (`media`), recordings, PDFs, metadata only, each with `kind` (`image`, `recording`, `pdf`) | all three channels |
| `attachment` | one blob by `attachment_id` | `image` → `{type: "image"}`, `recording` → `{type: "audio"}`, `pdf` → `{type: "resource", resource: {uri, mimeType, blob}}` |

- PDF ids: `pdf` for the first, then `pdf-2`, `pdf-3`, ... in order of first page.
  A PDF is returned whole, pages the note no longer shows included
  ([pdf_pages_design.md](pdf_pages_design.md) §5.5).
- The MIME type comes from the stored blob, not `media[].type` (that is the
  placement kind `image`/`pdf-page`).
- **Known issue**: a recording's `mimeType` is unreliable (capture paths tag blobs
  differently); bytes are fine. Needs sniffing or a fix at save time. Images and
  PDFs are verified end to end, recordings not.

**Write tools (later)**: `append_text`, `create_note`, `add_image`, maybe
`add_task_marker` / `set_task_status`. Not `draw_strokes` (pressure, width and
temporal order matter for recognition).

## 1a. Resources

Notebooks and notes are also MCP
[resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)
(`resources/list`, `resources/read`), a browsable index to attach as context.

- Capability `{"resources": {}}`: no `subscribe`, no `listChanged` (no push, §4).
- URIs `noteberg://notebook/{id}` and `noteberg://note/{id}`.
- `resources/read` of a note: `{id, notebookId, title, html, recognizedText}`;
  specific formats via `get_note`.
- Routed (`RouteOutcome::ReadResources`) through the same eval bridge to
  `__resources_list` and `__resource_read` in `mcpBridge.js`, which are not tools:
  not in `KNOWN_TOOLS`, not advertised, not callable by `tools/call` (tested).
- Not found → `-32002`.
- Bridge errors are unwrapped once (`extract_bridge_error_message()` in
  `call_tool`), so clients do not get double-encoded JSON.

---

## 2. Security

| Measure | Detail |
|---|---|
| Off by default | opt-in in Settings |
| Bearer tokens | named and separately revocable (§2a), in the keyring (`secureStorage.js`). **The boundary** |
| `127.0.0.1` only | |
| `Origin` rejected | any request with `Origin` gets 403, checked **first** (§4) |
| Body cap | 1 MiB, 413 (§4) |
| Start | only after storage init and auto-unlock |
| Scopes | read-only now; writes must not be silent (§5) |

**Access log** (`mcpAuditLog.js`): its own IndexedDB database, up to 15,000
entries, can be turned off, cleared separately, and also by `purgeLocalData()`
(wired in `settingsMode.js`). Each entry: tool, time, **token name**, outcome,
duration readable; arguments and error message encrypted with local encryption
(`sealed`, converted by `localEncryption.js`). Not the debug logger
(`utils/logger.js`: memory only, 1,000 entries, JS only, easy to clear).

**Footer badge** (desktop): shown only when enabled **and** listening; flashes on
traffic. Events from `mcpBridge.js`: `mcp-status-changed` (`pushConfigToRust`) and
`mcp-activity` (`handle()`).

**Port in use**: the port is fixed (8765). `McpState.listening` is set only after
a successful bind and reported by `mcp_get_status`; UI gates on
`enabled && listening`. Settings then says "port already in use, close it and
restart" (not the `mcpStatusMismatch` warning, whose Retry cannot free a port).

**An XSS in the webview is a full MCP compromise**: `mcp_set_config` is an
ordinary command, so injected JS can enable the server with its own token; Rust
cross-checks nothing (JS is the source of truth, ADR-002). Fixing it means moving
persistence into Rust. Mitigation: the CSP `connect-src 'self' ipc:
http://ipc.localhost` blocks webview-native exfiltration (free: native remote
requests use the HTTP plugin; the Nextcloud app has its own CSP). Partial only:
injected JS can still use the plugin. `text_html` is raw HTML, not a sanitization
boundary. `'unsafe-eval'` is needed by the `perspective-transform` shim
(`src/shims/perspective-transform.js`, `new Function`); pdf.js is not the reason
(`jbig2_nowasm_fallback` avoids `wasm-unsafe-eval`).

**HTTP plugin allowlist** (`capabilities/*.json`) stays broad: `http://**`,
`https://**` **and** the `*:*` port forms. Nextcloud is user-configured, often on
plain HTTP in a LAN. Private-range patterns are rejected: the scope
matches the URL before DNS, so `http://nextcloud/` or `http://nas.fritz.box/` look
public and would lose sync. `**` wildcards only the host; without `*:*`, explicit
ports fail (the sidecar on `localhost:5089` gets "url not allowed on the
configured scope"). Verified against the plugin's `scope.rs`.

**Known gap**: rejected requests (401, 503) are handled in `mcp.rs` and never reach
the access log; logging them needs a Rust → webview call just for that.

## 2a. Named tokens

A single shared token could neither be revoked per client nor tell the log which
client called. Now:

- **Metadata** `{id, name, created}` in the `mcp_tokens` setting (never the
  secret); each **secret** in its own keyring entry `mcp_token_{id}`.
- **Rust** `McpState` holds `HashMap<secret, name>`, replaced as a whole by each
  `mcp_set_config({ tokens: [{value, name}] })`. `has_valid_token` (constant-time)
  returns the matching name, passed through `eval_bridge`/`call_tool` to the bridge
  and into the log (`tokenName`).
- **Settings**: a list of tokens, each revocable; "Generate new token" asks for a
  name (else an automatic one). The secret is shown once and copied, never again.
- **Log** shows the token name stored with the entry, so revoked tokens keep their
  history.

## 3. Rust → webview → Rust

```mermaid
sequenceDiagram
    participant C as MCP client
    participant R as mcp.rs
    participant W as webview (mcpBridge.js)
    C->>R: POST /mcp (Bearer token)
    R->>R: requestId, park a channel in pending map
    R->>W: eval("__mcpBridge.handle(tool, id, argsJson)")
    W->>W: existing storage functions
    W->>R: invoke("mcp_respond", {id, ok, json})
    R->>C: JSON-RPC response
    Note over R: timeout (BRIDGE_TIMEOUT 10 s) so a silent webview cannot hang a request
```

Arguments are JSON strings (`eval` takes a string). Rejected: `emit`/`listen`
events (same effort, same correlation map).

## 4. Transport

Streamable HTTP per the
[MCP spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
(a long-lived server with several connections; stdio would need a process per
connection). A plain `GET /list_notebooks` proved the bridge first and is gone (404).

- `POST /mcp`, JSON-RPC 2.0: `initialize`, `notifications/initialized` (202, no
  body), `tools/list`, `tools/call`, `resources/*`.
- Responses are always one `application/json` body (no SSE: calls are fast, nothing
  to push). `GET /mcp` → 405, as the spec allows. No `Mcp-Session-Id`.
- **`Origin` check first** (DNS rebinding): a rebinding page has no token, so behind
  the token check it would get 401 and the 403 would never run.
- **Bearer token** before the body is read or dispatched.
- **1 MiB body cap** (`MAX_BODY_BYTES`): the server shares the app's process, so an
  unbounded read could kill the user's session. One byte past the cap is read, so
  an oversize body is a 413, not a parse error.
- Errors: unknown tool `-32601`, missing `name` `-32602`, malformed JSON `-32700`
  with null id, internal `-32603`.
- Claude Desktop's config takes only stdio commands; it connects through the
  `mcp-remote` stdio↔HTTP bridge ([mcp.md](mcp.md)).

## 5. Write consent (open)

A client acts while the user is not watching. Reads: silent with log. Writes,
options:

- confirm each write ("Claude wants to append to 'Meeting notes': allow?"): safest,
  breaks unattended use;
- a write-scoped token granted deliberately, then silent with log;
- hybrid: creates silent, overwrites and deletes confirmed.

## 6. Platforms

- Rust: `#[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]`.
- JS: an explicit allowlist (`isMcpSupportedPlatform()` in `main.js`) matching the
  Rust `cfg`, excluding Android explicitly (its user agent contains "Linux"), so no
  platform is admitted before its Rust side exists. The Nextcloud app is excluded by
  `IS_NEXTCLOUD`.

## 7. Open

1. Write consent (§5).
2. Should `search_notes` run recognition for notes without cached text? Likely not:
   cached text only.
