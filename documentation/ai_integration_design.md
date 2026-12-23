# AI integration: design

How NoteBerg reaches AI models, and the first feature on top: handwriting
recognition by a vision model. Provider connection, consent, the Nextcloud proxy
and the job queue are feature-neutral, so a later feature (summaries, questions)
is an addition. Section numbers are stable (code comments cite them).

---

## 1. Problem and constraints

Only Windows has local recognition (the .NET `InkAnalyzer` sidecar). Without
another path, handwriting on Android and in the Nextcloud app is never searchable,
and users conclude the app lost their notes.

Constraints:

- Results keep the `note.recognition` shape: search, highlighting and MCP work
  unchanged.
- Nothing leaves the device unless the user explicitly chose a backend that sends it.
- Windows keeps working with no configuration (the sidecar).

## 2. Two layers: provider and task

| Layer | Module | Owns | Scope |
|---|---|---|---|
| Provider | `recognition/aiProvider.js` | provider id, endpoint, API key | the account, shared by every AI feature |
| Task | `recognition/recognitionSettings.js` | method, model (+ Replicate version), prompt, language, image size, token cap, timeout | per feature |

- Which service and credential is not a property of recognition: choosing Windows
  Ink for handwriting must not mean no model access for anything else.
- The **model** is per task (recognition needs a vision model, a summary a text model).
- `isRecognitionReady()` joins both: a reachable provider and a model.
- One writer per setting: `setProviderConfig()` rejects task fields,
  `setRecognitionConfig()` provider fields (enforced in the UI only).

Backends:

| Backend | Module | Kind |
|---|---|---|
| OpenAI-compatible (LM Studio, Ollama, any `/v1/chat/completions`) | `backends/openAiBackend.js` | synchronous |
| Replicate | `backends/replicateBackend.js` | dispatch, then poll; fixed host, token, no endpoint field |
| Windows Ink sidecar | `backends/sidecarBackend.js` | not AI: strokes in, exact word boxes out, offline |

The two AI providers share the pipeline, not the request code.

## 3. Recognition: one request per page

```mermaid
flowchart LR
    Ink["note strokes<br/>(no markers)"] --> Rast["pageRasterizer.js<br/>one PNG per page,<br/>six colour bands"]
    Rast -->|"all blank: refused"| Stop["error"]
    Rast --> Req["one request per page<br/>image + prompt"]
    Req --> Map["map band → yRange<br/>precision: approximate"]
    Map --> Stitch["join fullText,<br/>store recognition"]
```

- **Rasterize** to one PNG per virtual page: mono ink on white, a minimum stroke
  width in image pixels. **Strokes only**: typed text, media and PDF backgrounds
  are never drawn, so never sent.
- No line segmentation, deskewing or confidence scores. **Orientation
  independence** is the main gain: a projection-based segmenter fails silently
  above ~2° of skew; a vision model does not care.
- **Pages align with the break lines on the canvas** (no overlapping slices, no
  de-duplication). Writing across a visible break is the user's risk.
- **Markers are excluded**: rendered mono, a highlighter sweep would be opaque
  black over the word.
- **A blank render is refused**, not sent: otherwise the model rightly reports
  nothing, which looks like a model that cannot read. Single empty pages are fine;
  all blank is not.
- **Legibility is the limit, not context size**: `maxImageEdge` (default 1600 px)
  is a setting; the rasterizer logs the smallest text height (below ~20 px fine
  print is likely missed).

## 4. Geometry: colour bands, not coordinates

Vision models **do not give trustworthy word coordinates**: measured across
models, rows fall on an invented pitch and drift by more than a line. So the
pipeline asks for perception, not measurement:

> Each page image has six pale horizontal bands (blue, green, yellow, orange, red,
> purple), and the model says which band each word sits on.

- Horizontal bands per **image**, not per note (≈ 2.5 lines each on a 15-line page);
  the caller knows which image a word came from.
- **Separation is RGB distance, not hue.** At ~95 % lightness all colours crowd
  together: pink and purple 14 units apart (of 441) get confused, placing lines a
  band too low. The palette's closest pair is ~15 units, pink and purple 38, still
  pale enough that ink is the darkest thing. When changing
  colours, measure the worst pair ("red" and "orange" are the closest).

### Stored shape

```jsonc
{
  "fullText": "the quick brown fox",
  "engine": "openai:qwen2.5-vl-7b-instruct",
  "words": [
    { "text": "the",   "precision": "exact",       "boundingRect": { "x": 120, "y": 240, "width": 48, "height": 22 } },
    { "text": "quick", "precision": "approximate", "boundingRect": null, "yRange": { "top": 900, "bottom": 1050 } }
  ]
}
```

- `precision`: `exact` (sidecar) or `approximate` (AI); absent = exact (no migration).
- `boundingRect` stays `null` on the AI path, so nothing overstates what is known.
- `yRange` is resolved at write time in content space, not a band index: an index
  breaks with a different band scheme and cannot follow moved content, a range
  shifts like strokes (`ShiftContentCommand`, page operations).
- A word without a band has no `yRange`: searchable, not shown on the page.

### Showing a band hit

An exact hit keeps its rectangle. A band hit is a **bar in the margin** across the
band (shading would claim the word is under it), coloured as a match, not as its
band. `regionSearch.js` serves two readers that must differ: the canvas merges
adjacent bands into one span (no seams), the navigator counts each occurrence
(merging for both would show four matches as two).

## 5. Manual start and the job queue

AI recognition **never runs automatically**: `selectBackend({ automatic: true })`
refuses AI backends, in the same gate as consent. A page costs money and minutes;
automatic runs would stall note closing and bill the whole backlog at start.
Refused runs write nothing; the note stays a candidate.

Started from the toolbar, a job goes to `recognition/recognitionQueue.js`; the
dialog can close.

| Property | Why |
|---|---|
| serial | parallel requests slow a local model and hit cloud rate limits |
| persisted | survives closing, Android backgrounding, a closed tab, the same on every platform |
| checkpointed per page | an interruption costs at most one page |
| cancellable | `AbortSignal` down to the HTTP call |
| fingerprinted | the stroke signature at creation; a note edited meanwhile refuses the result |
| one job per note | re-queueing replaces a waiting job's strokes; a running one returns `duplicate` (no second dialog whose Cancel would end the first) |

| Provider | On interruption |
|---|---|
| Replicate | the prediction runs on; its poll URL is stored at dispatch, so the paid result is collected |
| OpenAI-compatible | synchronous, nothing to resume: the page is sent again |

- **A failed page fails the note**: partial text is never stored (`hasRecognition`
  derives from `fullText` and would hide the note from retries). Partial work stays
  in the job.
- **Jobs are never silently dropped**: a job whose note changed while closed, or
  whose provider or model changed, shows as a failed row (pages already paid for;
  the user decides). `failureReason.js` gives a short translatable reason, the full
  message as tooltip. Nothing is re-queued automatically (a writing user would
  re-queue forever, paying each time).
- **The sidecar bypasses the queue** (well under a second).
- **Progress**: `onProgress(phase, current, total, detail)`: `rasterize` →
  `transcribe` → `stitch`, word count; the footer shows page x of n and queue rows.

## 6. Privacy and consent

- **No AI backend is on by default** anywhere. Windows Ink is the default because
  it sends nothing.
- **Consent per destination host** (`recognition_consent_host`): yes to a model on
  your machine is not yes to a cloud API; a new host asks again. Revocable.
- **Loopback needs none** (`localhost`, `127.0.0.1`, `[::1]`): asking would train
  users to dismiss the dialog that matters.
- **What is sent, stated plainly**: images of the handwriting and the prompt. Ink
  only by construction; never title, notebook, other notes or account ids.
- Settings names the tier ("exact" vs "approximate word positions").
- `PRIVACY_POLICY.md` and the Nextcloud `info.xml` say the same.
- The gate is in `selectBackend()`: a backend without consent is treated as
  unconfigured (no upload, then asking).
- **No silent fallback**: an unavailable backend returns null, never another one.

## 7. Endpoint validation and the Tauri allowlist

- The Tauri HTTP allowlist (`src/components/recognition.json`) allows localhost on
  any port and https: an outer bound, **not the check**.
- `recognition/endpointValidation.js` checks every request's destination against
  the configured endpoint; without it any code path could reach any https host.
- It normalizes input: server root, `…/v1` and `…/v1/chat/completions` give the same
  base (one required form produced 200 with a non-JSON body, reported as bad content
  instead of a wrong URL).
- Plain `http` only for loopback.
- **On Nextcloud the server decides** (§7.1); the field is a dropdown of the
  administrator's list, so plain `http` to a remote host is the administrator's
  call there and refused natively.

## 7.1 The administrator's endpoint allowlist (Nextcloud)

Recognition makes the *server* connect to a host a *user* picked: an egress the
administrator never agreed to. `lib/EndpointPolicy.php`, under **Administration →
NoteBerg**:

- an **allowlist of OpenAI-compatible endpoints**;
- a **switch for Replicate** (its host is the constant `REPLICATE_BASE`, never a
  field, so the decision is "may it be used", not "which URL").

`permits()` routes Replicate URLs to the switch, others to the list.

- **Deny by default**: an empty list permits nothing (empty = unrestricted would be
  no control). The feature ships disabled; the empty state and a one-click preset
  for common providers help.
- **Replaces the link-local block** (`169.254.0.0/16`): with nothing reachable until
  named, the metadata address is denied (verified). An administrator entering it
  gets a warning, not a refusal (a controlled DNS name could point anywhere anyway).
- **Match on parsed URL parts, never strings**: `https://api.openai.com.evil.com/`
  and `https://api.openai.com@evil.com/` defeat string matching. Entries: a bare host
  (https, default port, any path) or a URL (scheme pinned, port and path prefix if
  given). Paths match at segment boundaries (`/v1` allows `/v1/chat/completions`,
  not `/v1beta`), as `isAllowedDestination`.
- **No wildcards**: one host per entry, so the field is a `<select>` (invalid input
  impossible). Azure's per-resource hosts would need `*.openai.azure.com`: an
  additive change.
- **The client mirrors**: `show()` reports `allowedEndpoints` and `allowReplicate`;
  the form builds the dropdown and hides Replicate when off. A stored value no longer
  permitted still shows, labelled. A server reporting no list permits nothing (fail
  closed on version mismatch).
- **One boundary, two checks**: `RecognitionController::resolveUrl()` checks every
  request (a narrowed policy applies at once); `RecognitionConfigController::update()`
  refuses with `endpoint-not-permitted` so the error appears at the field.

## 8. Nextcloud: a server-side proxy

From the browser, direct calls fail: providers send no CORS headers, and an https
page cannot reach `http://localhost:1234`. Native builds use the Tauri HTTP plugin.
The Nextcloud app proxies through PHP:

```
POST            /apps/noteberg/api/recognition/dispatch  start one request, returns a token or the result
POST            /apps/noteberg/api/recognition/collect   fetch a dispatched request's result
POST            /apps/noteberg/api/recognition/proxy     forward one request, reply verbatim (sync)
GET|POST|DELETE /apps/noteberg/api/recognition/config    per-user provider config
```

```mermaid
sequenceDiagram
    participant B as browser
    participant P as RecognitionController
    participant C as distributed cache
    participant M as model API
    B->>P: dispatch(body)
    P-->>B: {async: true, token} (connection closed)
    P->>M: upstream request (after fastcgi_finish_request)
    M-->>P: result
    P->>C: store under token
    loop until done
        B->>P: collect(token)
        P->>C: read
    end
```

- **A passthrough, not a job runner**: a server job would need a table, a
  `QueuedJob` and cron (unreliable with AJAX cron). Durability is on the client, the
  same everywhere.
- **Async**: `dispatch` closes the browser connection before the upstream call, so
  `proxy_read_timeout`/`request_terminate_timeout` have nothing to kill (otherwise a
  slow model surfaces as a bare network error). Needs a **distributed cache**
  (`createDistributed()` silently drops writes without one). The client always calls
  `dispatch`; the server answers `async: true` with a token or `async: false` with the
  result, since only it knows whether php-fpm and a cache exist. Splitting one request
  over several short ones is impossible (a chat completion is indivisible).
- `proxy` is the synchronous path for servers without that; the UI says it is
  exposed to timeouts.
- Body forwarded unchanged (except §9.1 checks). Limits: 12 MB; upstream timeout
  55 s by default (below the common 60 s), up to the client's value, max 600 s;
  60 requests per 300 s per user on `dispatch` and `proxy`; CSRF via
  `OC.requestToken`.
- **Polling vs. rate limit**: each Replicate poll is a `dispatch`, so polling every
  1.5 s would exhaust the budget within one page. On Nextcloud it polls every 5 s and
  waits out a `429`.
- **Destination and key come from the user's server-side config**, never the
  request: the key never reaches the browser (no XSS can read it) and this is no open
  fetcher; the config is bounded by §7.1.

## 9. Settings storage

Placed by what a value is (secret, server-relative address, device preference).
Keys: native / Nextcloud where they differ.

| Setting | Key | Native | Nextcloud |
|---|---|---|---|
| provider id | `ai_provider` / `recognition_backend` | IndexedDB `settings` | server, `oc_preferences` |
| endpoint | `ai_endpoint` / `recognition_endpoint` | IndexedDB | server, `oc_preferences` |
| API key | `ai_api_key:<provider>` / `recognition_api_key_<provider>` | OS credential store | server, `ICrypto`-encrypted |
| method, model, Replicate version | `recognition_method`, `recognition_model`, `recognition_replicate_version` | IndexedDB | `localStorage` |
| language, prompt, image size, token cap, timeout | `recognition_language`, `recognition_system_prompt`, `recognition_max_image_edge`, `recognition_max_tokens`, `recognition_timeout_seconds` | IndexedDB | `localStorage` |
| consent host | `recognition_consent_host` | IndexedDB | `localStorage` |
| job queue | – | IndexedDB `recognitionJobs` | `localStorage` `noteberg_recognition_jobs` |
| endpoint allowlist, Replicate switch | `allowed_endpoints`, `allow_replicate` | – | `oc_appconfig` |
| AI mode, central task settings, monthly cap | `ai_mode`, `ai_central_<task>_<name>`, `ai_limit_<task>` | – | `oc_appconfig` |
| usage counter | – | – | table `noteberg_ai_usage` |

- **Secrets never in settings**: native keys go through `secureStorage.js` to the OS
  store (keyring crate; `DeviceKeyPlugin` on Android), **one slot per provider** (a
  shared slot would send one provider's token to another's endpoint). On Nextcloud the key stays on
  the server (the browser fallback in `secureStorage.js` is obfuscation with a
  constant in the bundle), encrypted with `ICrypto` against database dumps.
- **Provider and endpoint are server-relative on Nextcloud** ("localhost" means the
  server). Only these two live there; `getProviderConfig()` reads one copy, never
  both.
- **The rest is per device**: native IndexedDB `settings`; Nextcloud `localStorage`
  with prefix `noteberg_setting_`. The job queue is one key (atomic, short).
- Central mode (§9.1) replaces the per-user rows; never both.
- BYO stores no model on the server; `RecognitionConfigController::destroy()` still
  clears a retired `recognition_model` key.
- No configuration migration (the splits predate any release).

## 9.1 Central administration (Nextcloud)

The usual deployment: the organisation has one account and users share it. Without
central settings, either every user enters a token (few will) or one token is
shared (anyone can pick the most expensive model, unattributed, uncapped).

**Two exclusive modes** (`ai_mode`):

| Mode | Behaviour |
|---|---|
| `byo` (default) | §9: users bring provider, endpoint, key; task settings per device |
| `central` | provider, endpoint, key, model and task settings in `IAppConfig`; users see them read-only |

No "central where the user has none" fallback: unauditable (who spends the money?).

**Model enforced on the server**: the proxy forwards bodies, so a user could POST
any model. `RecognitionController::prepare()` compares the body's model (`model`
for OpenAI-compatible; `version` or path for Replicate) with the configured one and
**fails closed** on an unknown body shape. A deliberate break of the passthrough.

**Monthly cap per user and task**, central mode only (under BYO the user pays;
`monthlyLimit()` returns unlimited there whatever is stored):

- **Requests, not tokens**: Replicate reports no tokens (it bills seconds), and
  tokens are only known after the spend.
- **Counted at dispatch**: a failed request still counts (usually billed anyway).
- **Billable calls only**: `POST` to `/chat/completions` or a Replicate
  `…/predictions` path; listings, schema lookups and polls are `GET`. Decided from
  the request, never a client flag.
- **Per task from the start**: keyed `(uid, task, period)`. Recognition shows its
  unit as **pages**; storage says `units`.

**Counters in a table** (the app's first migration,
`Version000000Date20260904000000`):

```
noteberg_ai_usage
  uid, task, period_key ('2026-09'), units
  unique (uid, task, period_key)
```

Rejected: `IAppConfig` (no atomic increment, so overlapping requests undercount;
non-lazy keys load on every request of every app) and the distributed cache
(evictable: a quota that resets under memory pressure). The **limit is
configuration** (`IAppConfig`), the **count is runtime state** (the table).

**Admin panel**: one section in Nextcloud's admin settings (`Settings/AdminSection.php`,
`Settings/AdminSettings.php`), `AdminConfigController` on `/api/admin/*`, every route
`AuthorizedAdminSetting`. Its script `js-admin/admin.js` is outside the Vite bundle
(the app entry boots the whole editor).

- Shows **actual usage** per account for a month (a cap set blind is useless).
  `UsageReport` is separate from `UsageCounter`, so the request path never touches
  the user backend.
- Rows capped (`MAX_ROWS`), spend first; the true total is reported, so cut rows are
  stated. Deleted accounts still show (the spend was real and must match the bill).
- Scoped to recognition; a second task becomes a route parameter.

**Remaining allowance before the run**: in central mode the recognition dialog shows
what is left and disables Start at zero (else a long note spends the last pages and
fails midway). Display only; `checkAndRecordQuota()` in `prepare()` enforces. A
limit of `0` = unlimited, shown as nothing. Absent natively and in BYO.

**One authority for rules that exist in JS and PHP**:

- The server is authoritative; the client shows what it reports (mode, effective
  settings, allowance) and never re-derives it.
- A rule that must exist twice is tested twice: the endpoint matcher
  (`EndpointPolicy::matches`, `isAllowedDestination`) and model matching; nothing else.
- Client checks only prevent values the server would refuse; `prepare()` is the
  boundary.

## 10. Choosing a model

Identifiers differ per provider (`qwen2.5-vl-7b-instruct` on LM Studio,
`qwen/qwen3-vl-8b-instruct` on OpenRouter, `owner/name` + version on Replicate), and
a typo fails only at run time. `modelCatalog.js` normalizes `GET /models`;
`modelPickerDialog.js` shows it behind a button next to the field.

| Provider | Shape | Describes |
|---|---|---|
| OpenRouter | `{data: [...]}` | id, name, description, input modalities, params |
| LM Studio / Ollama | `{data: [{id}]}` | id only |
| Replicate | `{results: [...], next}` | owner, name, description, `latest_version.id`; no modalities; paged |

- Every descriptive field is optional (local servers are the main case).
- **Unknown type stays `unknown`**, never inferred (a wrong badge misleads; a missing
  one does not).
- The vision filter is off by default, hidden when nothing declares modalities.
- **Replicate search queries the provider** (`GET /v1/search?query=…`, since
  September 2025, beta): the browse listing is a sample of tens of thousands, so a
  local filter missed exact names. `QUERY /v1/models` cannot be sent (proxy is
  GET/POST only). A failed search falls back to the sample and says so. Hits nest the
  model under `model` with the listing's schema, so one normalizer serves both.
  Results are not re-filtered by the query text (the provider ranks on hidden
  fields); type and vision filters still apply. A search that returns before the
  multi-page listing keeps its results; the listing then fills only the filters.
- **The picker fills the field, never replaces it**: no `/models` (404 = no listing),
  newer models and Replicate's tail stay typeable.
- Replicate picks fill the version from `latest_version.id` (else "not found" at run
  time); a blank version never overwrites a pinned one.
- Selecting does not save.
- **Security**: names and descriptions are remote content: rows use `textContent`.
  Replicate's `next` cursor is re-checked against the destination rule on every page
  (a redirected cursor would carry the token off-host).

## 11. The prompt

One prompt for both providers (`recognition/prompts.js`), user-editable.

| Token | Replaced by |
|---|---|
| `{{regionList}}` | the band colours |
| `{{language}}` | the language hint |
| `{{punctuation}}` | transcribe written punctuation, or omit it |
| `{{breaks}}` | record line and paragraph breaks, or not |
| `{{shape}}` | the response example, matching the break setting |

- `{{language}}` is a token, so both providers get the hint the same way and users
  editing the prompt see it. Names in English
  (`Chinese (Simplified)`), not from the UI translation. **`auto` by default**: a model
  told "English" corrects German words into English.
- The last three are **per-run choices** in the dialog, stored on the job (also on
  resume). Punctuation depends on the page (prose vs. keywords); invented punctuation
  is never allowed.
- **Breaks off by default**: models place them badly (missing, the literal word
  "break", differing paragraphs), costing text accuracy. `{{shape}}` keeps example and
  rules consistent.
- Defence in depth: `aiRecognition.js` drops unrequested breaks at write time and
  repairs a literal "break" word (`mapWordToContent`).
- `checkPrompt()` warns (never blocks) when a custom prompt lacks what the parser
  needs (JSON instruction, `words` key, region instruction) or any of the four other
  tokens (a dialog control would silently stop working). It tests for the `{{breaks}}`
  token, not the word. An empty prompt uses the built-in default (and its improvements).

## 12. Storage and sync

`recognition` is a synced note field and `hasRecognition` a derived index flag.

- Recognized on Android, searchable on Windows and Nextcloud via normal sync.
- Compare-before-write in `performRecognition` avoids sync churn.
- `recognition.engine` (`sidecar-uwp`, `openai:<model>`, `replicate:<model>`); a
  recognized note is not recognized again unless its strokes changed (else two
  devices with different backends overwrite each other).
- No migration, no sync or storage change.

## 13. Module map

| Module | Role |
|---|---|
| `recognition/aiProvider.js` | provider id, endpoint, key; Nextcloud server config |
| `recognition/recognitionSettings.js` | task settings; `isRecognitionReady()` |
| `recognition/recognitionService.js` | backend choice, automatic and consent gate, word normalization |
| `recognition/aiRecognition.js` | rasterize → transcribe → bands → stitch |
| `recognition/pageRasterizer.js` | ink → one PNG per page with bands |
| `recognition/regions.js` | bands, band ↔ Y, span merging |
| `recognition/regionSearch.js` | matches → canvas spans and navigator entries |
| `recognition/recognitionQueue.js` | persisted serial queue, checkpoints, resume, cancel |
| `recognition/consent.js` | per-host consent, loopback exemption |
| `recognition/endpointValidation.js` | destination check, normalization, loopback hosts |
| `recognition/prompts.js` | the prompt and its tokens |
| `recognition/providerCheck.js` | reachability test |
| `recognition/modelCatalog.js` | model listings, Replicate search |
| `recognition/failureReason.js` | short reason for a failed job |
| `recognition/backends/*.js` | sidecar, OpenAI-compatible, Replicate, transport |
| `components/modelPickerDialog.js` | browse, filter, search models |
| `components/modals.js` | recognition dialog: per-run choices, allowance |
| `lib/EndpointPolicy.php` | allowlist and Replicate switch, deny by default |
| `lib/AiPolicy.php` | mode, central settings, model enforcement, cap, billable test |
| `lib/UsageCounter.php` | atomic `(uid, task, period)` increment, queries |
| `lib/UsageReport.php` | the admin panel's usage rows |
| `lib/Controller/RecognitionController.php` | the proxy; model and quota enforced here |
| `lib/Controller/RecognitionConfigController.php` | per-user provider config |
| `lib/Controller/AdminConfigController.php` | instance settings and usage report |
| `lib/Settings/AdminSection.php`, `AdminSettings.php` | admin settings registration |
| `lib/Migration/Version000000Date20260904000000.php` | creates `noteberg_ai_usage` |
| `js-admin/admin.js` | admin panel script |

## 14. Known limits

- **Accuracy is the feature**: no fallback if a model reads badly. Measure per model
  against the Windows sidecar.
- **A band, never a box**: 2–3 lines of extent, always `approximate`.
- Words without a band are searchable but not shown.
- Too small `maxImageEdge`: confident text for an illegible image (logged).
- A word across a page break is intact only if written off the break.
- **Cheap fingerprint** (stroke count + last stroke id): a replacement keeping both
  goes unnoticed; stale text, no data loss.
- **Foreground only**: jobs progress while the app is open.
- **Consent per host**: same host = shared consent; port or path changes do not ask.
- **Nextcloud polling** is still bounded by the rate limit; a long run gets slower,
  not lost.
- **Quota counts requests, not cost**, and **is used by failures**.
- **Central mode must learn each provider's body shape** (`permitsModel()` fails
  closed); BYO is unaffected.
