# Changelog

## [Unreleased] - 0.5.45

### Added
- **All platforms**: edit the pages of a note's PDF. The page button now stays with the page you are looking at: delete that page, insert a blank page or pages from another PDF after it, or open Pages to see every page, delete or add several at once, and go to a page with a double click
- **All platforms**: add pages from another PDF to a note that already has one, choosing which pages and where they go (at the start, at the end, or after a page). Each file is kept as it is, so text, drawings and links of the original pages stay in an exported PDF
- **All platforms**: blank pages in A4 or Letter, portrait or landscape, between the pages of a PDF
- **All platforms**: notes without a PDF can use Letter instead of A4, and landscape, for page breaks, export and recognition (the note's Edit dialog in the overview)
- **Linux**: NoteBerg for Linux, as .deb, .rpm and AppImage from GitHub Releases. It has what the Windows app has, including sync, backup and restore, local encryption and the MCP server (AI integration), except the bundled offline handwriting recognition, which stays Windows-only; AI recognition works. Credentials are kept in the system keyring (Secret Service: GNOME Keyring, KWallet). Voice recordings are stored as WAV, about 320 MB per hour; without a microphone, the app says so
- **Windows, Linux, Android**: sync with OneDrive as an alternative to Nextcloud. Settings → Sync Service chooses the service and shows its settings below it; sign in with your Microsoft account (personal accounts; an organisation can use its own app registration under "Advanced"). NoteBerg only uses its own folder in your OneDrive (Apps/NoteBerg), and on your first device you choose whether to encrypt it: with encryption (recommended) everything is encrypted on your device with a passphrase before it is uploaded, you enter that passphrase once on each other device, and a forgotten passphrase cannot be recovered; without it your notes are stored in OneDrive as they are, and Microsoft can read them. Nothing is preselected, and the choice applies to all devices and cannot be changed later without deleting the NoteBerg folder in OneDrive. Notebook sharing and live sync of the open note stay Nextcloud-only. Changing the service uploads all your notes to the new one; what is on the previous service stays there
- **Windows, Linux, Android**: sync with Google Drive, as a third choice in Settings → Sync Service. Sign in with your Google account; NoteBerg can only use its own app data folder in your Drive, which Google keeps hidden from Drive's file list (to delete it: Google Drive on the web → Settings → Manage apps → NoteBerg → Delete hidden app data). As with OneDrive, your first device chooses whether to encrypt the folder with a passphrase (recommended) or store notes as they are, so that Google can read them; the choice applies to all devices. Notebook sharing and live sync of the open note stay Nextcloud-only
- **All platforms**: "Fit to Page" in an image's menu scales and positions the image to fill the page it sits on (undoable)
- **All platforms**: the pen toolbar has a switch for the scratch-out eraser (scribbling over ink with the pen erases it). Switch it off to shade or fill in shapes without the strokes being taken for the erase gesture. On by default, remembered on each device
- **All platforms**: the search in the note overview also finds note titles
- **Android**: once in a long while the app asks for a rating on Google Play, explaining that it helps other people find NoteBerg: only after at least five days of use on this device, with ten notes or more and the first use or the oldest note two weeks ago, right after closing a note, and never during a sync or after a failed one. "Remind me later" asks again after 30 days, "Never ask again" and "Rate now" end it, and it asks three times at most. Counted on the device only. Not shown for the APK from GitHub Releases, which cannot be rated on Google Play; there the "Rate this app" button in Settings → About is gone too
- **Windows, Linux, Android**: when changes cannot be saved because the device's storage is full (or a storage error occurs), a warning appears under the toolbar and stays until saving works again. Before, the note looked saved. When space is already low at startup, a dismissable warning says so
- **Windows, Linux, Android**: a running sync shows how far it is. The footer indicator fills as notes are downloaded, uploaded and saved, and the sync settings show "Downloading 12 of 340 · 3% overall" instead of a bare "Syncing". While the server is still being checked, the bar keeps sliding
- **Windows, Linux, Android**: Settings → AI access has an "Allow plain HTTP endpoints" switch, for a model server reached over plain http (for example one on your local network). It is off by default, because plain http sends your handwriting — and any API key — unencrypted. On the Nextcloud app the administrator's endpoint allowlist decides instead, so there is no per-user switch

### Security
- **Windows, Linux, Android**: "Encrypt Local Data" now also encrypts PDFs, images and audio recordings, notebook descriptions, the text of unfinished AI recognition, and in the MCP access log what an AI assistant asked for (for example the words it searched). Until now these were stored unencrypted on the device, even with the setting on. Files already stored are encrypted in the background when the app starts after the update. Titles, notebook names, tags, dates and the names of recordings and attached files stay unencrypted
- **Windows, Linux, Android**: switching "Encrypt Local Data" on also encrypts the notes you already have, not only those saved afterwards. Switching it off decrypts everything, and resetting the master password decrypts everything first
- The privacy policy said that notes are encrypted before they are uploaded to Nextcloud. They are not; the policy now says so, and covers OneDrive and Google Drive

### Changed
- **All platforms**: deleting a page never deletes what you wrote. A page with anything on it (ink, an image, a text box, the note's text) becomes a blank page of the same size, and the pages below do not move; an empty page is removed. "Delete PDF" works the same way, asks no question and can be undone
- **All platforms**: every page change can be undone, and moves the ink, images, text boxes and recognized words on the pages with them, also when another device draws on the note at the same time. On a note that syncs, a page change syncs the note first when the server can be reached, and works offline as well: page changes made offline on two devices merge with the pages and their content in place
- **All platforms**: text boxes moved or created on another device while pages change there end up on their page
- **All platforms**: Export PDF takes each page from its own file, only the pages the note shows, in the note's order; links between those pages keep working, and links to pages left out are removed
- **Windows, Linux, Android**: searching is much faster with PDFs. The text of a PDF is read once, in the background, and no longer on every search
- **All platforms**: search results appear as they are found, instead of all at the end, with the progress shown above them
- **MCP server**: `search_notes` also finds titles, and returns `{ complete, results }` instead of a list. It answers within 8 seconds; with `complete: false`, large PDFs were still being read and asking again finds more
- **All platforms**: camera captures are inserted directly after cropping without a redundant re-compression step, keeping sharper photos, and the image cropper opens without waiting for automatic corner detection
- **Nextcloud app**: saving a change to images or PDF pages uploads only files the server does not have yet. Before, every save sent the note's PDF again

### Fixed
- **All platforms**: Export PDF draws pen strokes with their pressure, as thick as in the note. Before, every stroke had one, mostly thinner, width
- **All platforms**: a pen stroke could change its shape slightly where its width changes, once it was finished
- **All platforms**: a pen stroke or tap right after confirming a dialog (such as creating a note) was lost on the dialog fading out
- **All platforms**: typing quickly into the second field of a password dialog (master password, backup password) could put the text into the first field; dialogs no longer move the focus once you are typing in them
- **All platforms**: closing a note with a PDF right after opening it could cause an error in the background
- **All platforms**: undoing "Delete PDF" brought the pages back without their PDF, so they stayed empty
- **Nextcloud app**: undoing the deletion of an image left it empty, because its file had already been removed from the server
- **All platforms**: search and the overview no longer keep every PDF they opened in memory for the rest of the session; at most a few recently used PDFs stay open
- **Nextcloud app**: an endpoint the administrator's allowlist permits over plain http (for example a local model server at http://model.lan:8080/v1) was still refused by the app's own client-side check before the request reached the server. The client now defers to the allowlist there, as it always did on the server side
- **All platforms**: AI recognition over an OpenAI-compatible endpoint (for example llama.cpp) could be slow, or fail at the token limit, because the model was thinking before it transcribed. NoteBerg now asks the model not to think, which was about three times faster with Qwen4, and models that do not accept this still work. If a model reaches the limit while thinking anyway, the error says so

### Known limitations
- **All platforms**: deleted pages stay inside the stored PDF file, and so inside backups and shared copies
- **All platforms**: pages cannot be reordered; delete a page and add it again where you want it
- **All platforms**: older app versions show added pages but export them wrongly and show blank pages as empty areas. Update every device before changing pages


## [0.5.44] - 2026-11-16

### Added
- **All platforms**: text boxes. In text mode, tap anywhere on the page (with a finger, pen or mouse) to start typing there. Drag the bar above a box to move it and its right edge to change the width; boxes line up with the page's lines or grid. A tap just below a text continues it; a tap beside it while you are typing closes the box (and the keyboard). Boxes work on PDF pages too, so forms and documents can be filled in. Insert space moves the boxes below the line along with the ink
- **All platforms**: text written before this release stays exactly where it is, next to its handwriting, and can be moved and resized like any box
- **All platforms**: notebook sharing (preview, off by default). Share a notebook with another Nextcloud user to read or edit, from the notebook's menu → Share; they see it under "Shared with me" and can never delete, move or copy it, and "Remove from my list" leaves the share. Turn it on in Settings → Nextcloud Sync (Windows, Android) or Settings → Notebook Sharing (Nextcloud app); turned off, nothing about sharing runs. Needs file sharing between users to be enabled on your Nextcloud. Backups contain only your own notebooks
- **All platforms**: when you and someone else edit the same note, nothing is lost any more. Strokes, images, recordings and tasks of both are kept, and so is text: edits to different paragraphs are combined, and if you both changed the same paragraph both versions stay, the other one marked as a conflicting version, so you can delete the one you do not want
- **All platforms**: tasks have properties. Open a task marker's properties to give it a name (useful when handwriting recognition is missing or wrong), a status (open, in progress, done), a priority (low to urgent) and a due date. The Markers tab can filter tasks (all, active, in progress, overdue, completed) and sort them by due date, priority, status or note title. Due dates and priorities can be switched off in Settings → Tasks
- **Android**: Settings → About has a "Rate this app" button that opens NoteBerg's Google Play page. The app never asks for a rating on its own

### Changed
- **All platforms**: Export PDF lays out typed text exactly as the note shows it (same font, line spacing and position), so it stays next to its handwriting. Before, it was set in a different font and spacing and drifted away from the ink
- **All platforms**: Export PDF and the overview thumbnails show task checkboxes, for typed and for handwritten tasks, ticked or not
- **All platforms**: typed text in an exported PDF can be selected, copied and searched in a PDF viewer (and read by screen readers). Before, it was only a picture of the text. Latin, Greek and Cyrillic text; Chinese, Japanese and Korean text is still shown but not yet searchable
- **Windows, Android**: a note edited on two devices no longer shows a dialog when only its text differs; both versions are merged instead

### Fixed
- **Nextcloud app**: in Firefox, overview thumbnails squeezed empty lines and line breaks in typed text together


## [0.5.43] - 2026-10-14

### Added
- **Windows, Android**: backup and restore. Settings → Backup saves every notebook, note, image, PDF and recording into a single `.zip` file, optionally protected with a password (AES-256), and restores it again. Notes in the recycle bin are included, so the recycle bin survives a restore too
- **Windows, Android**: restoring never overwrites a note in place. When the backup's version of a note replaces the one on the device, the device's copy is kept in the recycle bin with "(replaced)" added to its title. You choose whether to add only what is missing, to prefer the backup where it is newer, or to replace everything, and notes that differ can be reviewed one by one before anything is written
- **Windows, Android**: the Backup section shows when you last backed up, and reminds you when that is more than 30 days ago and your notes have grown noticeably since. If you save a backup over an older one, the older file is replaced only once the new backup is complete, so a cancelled or failed backup leaves it intact
- **Windows, Android**: if a finished recording cannot be stored in the app (for example because storage is full), you are told right away and can save it as a file, to add to the note later with "Import audio file". Before, the recording was lost without notice
- **All platforms**: a Document mode in the camera. It outlines the page live in the viewfinder, straightens it after the shot, and can flatten shadows and uneven lighting so the page looks scanned. Photo mode works as before
- **All platforms**: in perspective crop, the image cropper now finds the page corners by itself instead of starting from the image edges
- **Windows, Android**: a "Recording gain boost" setting (Settings → Appearance), plus a slider next to the level meter to adjust it while recording. A higher value keeps speech audible over steady background noise, such as in a car. The default keeps the previous behaviour

### Changed
- **Windows**: recordings are saved as AAC (`.m4a`) instead of WAV, about 16 times smaller (roughly 43 MB instead of 690 MB per hour). Windows editions without Media Foundation (N editions without the Media Feature Pack) still record WAV
- **Windows, Android**: recordings now have the same level on every device. Both platforms apply the same automatic gain and peak limiter, so a quiet microphone is raised and loud peaks no longer clip. On Android this replaces the device's own audio tuning, which made some phones record far too quietly
- **Windows, Android**: closing a note while it is recording now stops and saves the recording instead of discarding it
- **Android**: the screen stays on while recording. If the app is sent to the background anyway, the recording is stopped and saved, because Android mutes the microphone for apps in the background; the recordings dialog explains why it stopped
- **All platforms**: when a second finger lands while the first is drawing, erasing or moving a selection, the gesture becomes a pinch and the first finger's action is undone, instead of leaving a stray stroke, a partial erase or a half-moved selection behind. A pen stroke carries on when a palm touches the screen
- **Windows**: the app no longer writes microphone permission entries to the registry on every start. Recording no longer goes through the browser engine and does not need them

### Fixed
- **All platforms**: transparent areas of inserted PNG images turned black
- **Windows**: recordings could click, drop out, or play back too fast and too short (for example 20 seconds of audio for 51 seconds recorded) while the computer was under heavy load
- **Windows, Android**: recordings longer than roughly 35 minutes failed to save, and saving a long recording used several times its size in memory
- **Windows**: WAV recordings synced to another device could not be played there
- **Windows, Android**: with local encryption (master password) on, images, PDFs and recordings of a note were never downloaded to a device that did not have them yet. Recordings were affected for unencrypted notes as well
- **Windows, Android**: with local encryption on, a note edited on two devices lost the other device's changes when it synced. Both sides are now merged, as for unencrypted notes
- **Windows, Android**: with local encryption on, a note with a part that could no longer be decrypted on this device (encrypted with an earlier key) could never be uploaded again, so its later edits never reached your other devices. It now uploads your new edits and restores the unreadable part from the copy on Nextcloud
- **All platforms**: undoing a partial erase could leave duplicate strokes behind
- **All platforms**: fast strokes could leave small spikes at the joints between segments, which only disappeared after zooming or reopening the note
- **All platforms**: in some browsers (Firefox on Windows, Chrome and Firefox on Android) a two-finger pan turned into a zoom partway through the gesture, and panning while zooming drifted away from the fingers
- **Windows, Android**: a Nextcloud server address entered without `https://` was not recognised
- **Windows, Android**: Nextcloud sync failed with "Failed to create folder: 409 Conflict" on servers whose accounts come from LDAP or Active Directory, and when logging in with an email address or alias. Existing setups need no action: the correct account is looked up automatically on the next sync
- **Windows, Android**: temporary files from a recording interrupted by a crash were never deleted. They are now removed at startup

## [0.5.42] - 2026-09-15

### Added
- **All platforms**: optional AI handwriting recognition. Handwriting can now be recognized on Android and in the Nextcloud app for the first time, using a vision model you configure yourself — a local one (LM Studio, Ollama) or a cloud API (OpenAI-compatible or Replicate). Recognized text is searchable and syncs to your other devices like any other note content
- **All platforms**: an "AI access" settings section holds the provider, endpoint and API key once, so any future AI feature can use the same connection
- **All platforms**: a model browser next to the model field lists what your provider actually offers, instead of requiring the exact identifier to be typed from memory
- **All platforms**: AI recognition runs as a queue you can leave. Start it from the note toolbar, close the note and keep working; progress is shown per page in the footer, each finished page is saved, and an interrupted run resumes rather than starting over
- **All platforms**: the recognition prompt, language hint, image size and response length are adjustable, for tuning against a particular model
- **Nextcloud**: an administrator can now hold the AI account centrally instead of asking every user to obtain their own. In central mode the provider, model and recognition settings are set once for the instance and users configure nothing
- **Nextcloud**: a monthly page allowance per user, and a usage report in the admin settings showing what each account has spent in a given month. The allowance applies only in central mode — where the organisation is paying — and the recognition dialog shows what is left before a run starts, rather than failing partway through a note
- **Nextcloud**: administrators choose which AI endpoints may be reached. Nothing is permitted until an endpoint is added, so an instance that never configures this makes no outbound AI calls
- **All platforms**: settings are reorganized into sections with a navigation rail, so a setting is found by category instead of by scrolling one long page
- **All platforms**: a new waiting animation based on the app logo replaces the generic spinner

### Changed
- **All platforms**: matches from AI recognition are marked with a bar in the margin spanning the lines they were found on, rather than a highlight box. A vision model locates a word to a group of lines, not to a position, and the marker says only what is actually known. Windows local recognition is unchanged and still highlights the exact word
- **Windows**: the bundled local recognizer remains the default and still runs automatically in the background, offline and free. AI recognition is off until you turn it on
- **Nextcloud**: AI recognition requests are made by the Nextcloud server rather than the browser, so your API key is stored on the server, encrypted, and never reaches the web page

### Fixed
- **All platforms**: a touch that ended without the browser reporting it — an app switch, an incoming call, or a system edge gesture — could leave panning and pinch-zoom broken for the rest of the session, until the note was closed and reopened
- **All platforms**: changing the interface language in settings scrolled the panel back to the top
- **Android**: a Nextcloud server URL with an explicit port (e.g. `https://example.com:8443`) was rejected as "url not allowed on the configured scope"

### Security
- **All platforms**: AI recognition sends nothing until you pick a backend and explicitly agree to the destination host. Agreement is recorded per host, so pointing recognition somewhere new asks again, and can be revoked in Settings. A model on your own machine needs no agreement, because nothing leaves the device
- **All platforms**: only the endpoint you configured can be contacted, checked before every request
- **All platforms**: what gets sent is your handwriting alone, rendered as an image. Typed text, inserted pictures, highlighter strokes and an imported PDF page behind the ink are never drawn into it, and no note titles, notebook names or account details are sent
- **Nextcloud**: under central management the model and the page allowance are enforced on the server, on the path every request crosses, so neither can be bypassed by a modified page
- **Nextcloud**: an AI provider configured in an earlier build is moved from browser storage to the server on first run, and the browser copy of the API key is deleted

## [0.5.41] - 2026-08-19

### Added
- **All platforms**: handwriting drawn on an imported PDF is now exported as real PDF ink annotations instead of being flattened into the page image. The strokes stay vector-sharp at any zoom, and other PDF readers list them as annotations you can select or remove
- **All platforms**: note cards in the overview now show a loading indicator while their preview is being drawn
- **Nextcloud**: a fullscreen button in the note editor hides the Nextcloud header and navigation so the page fills the screen, and Esc leaves again. Where the browser does not allow true fullscreen (notably iOS Safari), the Nextcloud chrome is still hidden
- **All platforms**: inserted images now appear immediately as a placeholder that fills in once the photo has been processed, instead of the canvas sitting unchanged for seconds on a large photo

### Changed
- **All platforms**: lower drawing latency — ink is presented without waiting for the normal frame queue, noticeably shrinking the gap between the pen tip and the ink
- **All platforms**: pen pressure now uses a wider, curved response, so light and firm strokes differ more clearly
- **All platforms**: faster scrolling and repainting in long notes and large imported PDFs
- **All platforms**: memory use while viewing large PDFs is now bounded. Rendered pages are cached with a size limit and released when they scroll out of view, and pages currently on screen are kept, which stops the constant re-rendering that could occur at certain zoom levels

### Fixed
- **All platforms**: buttons that start a longer action — creating a note, restoring or permanently deleting from the recycle bin, and confirming a dialog — could run twice if pressed again before they finished, creating duplicates. They are now blocked while the action runs
- **All platforms**: PDFs containing JPEG 2000 images failed to open, because a required decoder file was missing from the build
- **All platforms**: pages of scanned PDFs could render as blank white instead of showing an error, when an image decoder could not be loaded
- **All platforms**: the note navigator did not update after strokes were added or erased
- **All platforms**: zooming could get stuck, leaving the page re-rendering continuously without ever settling
- **All platforms**: the page could look briefly squashed in one direction while pinch-zooming
- **Android**: the app could close by itself while syncing a note containing a very large PDF, and then do so again on every following sync. Large files are now uploaded in chunks and downloads are limited by total size, so memory no longer runs out
- **Android**: the app could close by itself when zooming far into a large scanned PDF
- **All platforms**: closing a note while an image was still being inserted could lose that image
- **Nextcloud**: the camera button silently did nothing when the server is reached over plain HTTP, where browsers block camera access outright. The reason is now explained, along with denied permission, a missing camera, and a camera already in use
- **Nextcloud**: on phones the settings dialog overhung the page, pushing its close button up behind the Nextcloud header where it could not be reached or scrolled back into view

## [0.5.39] - 2026-08-07

### Added
- **All platforms**: settings now open in a dialog instead of taking over the whole screen, and appearance, language and help settings are available in the Nextcloud app too
- **Windows, Android**: the build number is shown next to the version in settings, along with a link to the project page

### Changed
- **Nextcloud**: writing is much smoother — a burst of strokes is now coalesced into far fewer WebDAV uploads instead of one request per stroke
- **All platforms**: the help overlay is easier to read, and moving between notebooks was improved

### Fixed
- **Android**: the app was drawn underneath the system status bar
- **Android**: the whole app could accidentally zoom while drawing
- **Android**: settings were cramped and could overflow the screen in portrait mode
- **Nextcloud**: several smaller display and packaging issues in the app build

## [0.5.38] - 2026-07-27

### Added
- **Windows only**: **MCP server (AI integration)** — NoteBerg can expose your notebooks to AI assistants such as Claude Desktop over the Model Context Protocol, so you can ask questions about your own notes
  - **Off by default.** You have to enable it and generate an access token before anything is shared
  - **Read-only.** Notebooks and notes can be listed, searched and read — as typed text, recognized handwriting, raw strokes, attached images, audio or PDFs, a rendered image of your handwriting, or a full PDF export. Notebooks and notes are also browsable as MCP resources. No write actions are implemented
  - Listens on `127.0.0.1` only, so it is never reachable from the network or the internet, and only runs while NoteBerg is open
  - Multiple named tokens, one per client, each individually revocable without affecting the others
  - An access log records which token performed which call
  - An **MCP** badge in the footer shows when the server is running and flashes on real traffic; Settings shows the server status with a **Retry** action if it failed to start
  - Setup and the security rationale are documented under `documentation/`
- **All platforms**: imported PDF pages can be inverted in dark mode so annotations stay legible — on by default, and switchable under Settings → Appearance

### Changed
- **All platforms**: reworked stroke and PDF rendering in dark mode so ink and page content keep proper contrast on a dark background. In the Nextcloud app the theme follows your Nextcloud light/dark setting rather than the in-app toggle

### Fixed
- **All platforms**: switching tabs while the note list was still rendering could interleave two renders and leave the list in an inconsistent state

### Security
- **Windows**: tightened the MCP integration's system permissions and hardened its access-token handling

## [0.5.37] - 2026-07-22

### Changed
- **All platforms**: "Mark as Task" now works on every line — it silently did nothing on the first line of a note and on lines just converted back from a bullet or numbered list, because those lines have no surrounding paragraph for the editor to act on. Marking now also applies only to the lines your selection actually touches
- **All platforms**: clearer wording in the first-run help

### Security
- **Nextcloud**: sign-in credentials could be written to browser storage unencrypted if the browser's Web Crypto API was unavailable or encryption failed. Saving now fails rather than silently storing the secret in cleartext. The Windows and Android apps keep credentials in the OS keychain and were never affected
- **All platforms**: the log viewer now inserts log text as plain text rather than as markup, since log entries can contain arbitrary content

## [0.5.36] - 2026-07-18

### Added
- **All platforms**: first-use guided tours for the note editor — one short, arrow-pointed callout at a time introduces each canvas mode (Pan/Draw/Text/Eraser/Lasso), the Options and Add buttons, image selection, and Mark as Task. Tours are shown once per device, with a "Reset help guidance" row in Settings to replay them

### Fixed
- **All platforms**: "Mark as Task" could erase note content (data loss) — converting a text selection that spanned a bullet or numbered list blanked the note, and the loss survived Undo and restarting the app. Each list item now becomes its own task and the list stays intact
- **Android**: audio recording failed on a fresh install — the microphone permission was never requested, so recording failed immediately with no system prompt. It is now requested on first use, and a denied permission shows a message pointing to the system settings

## [0.5.35] - 2026-07-16

### Added
- **All platforms**: added Spanish, French, Italian, Japanese, Korean, Portuguese and Chinese translations, bringing the interface to 9 languages
- **Nextcloud**: the interface falls back to English for languages that have no translation yet, instead of showing an unavailable language as active

### Changed
- **All platforms**: closed remaining translation gaps — the recycle bin, sound recorder, note navigator and camera buttons were still English-only
- **Nextcloud**: fixed button and tab spacing that clashed with Nextcloud's own styling
- **Nextcloud**: the browser's normal right-click menu now works again outside the app's own area

## [0.5.34] - 2026-07-14

### Added
- **Windows**: hovering the mouse over an image now shows its options button, so the media menu is reachable without selecting the image first (touch behaviour unchanged)

### Changed
- **Windows, Android**: handwriting recognition no longer offers a configurable service address — recognition is built into the Windows app, and self-hosting is no longer a supported setup
- **All platforms**: the background picker now highlights the note's current background
- **All platforms**: small visual refinements, including a hover state for the sync indicator in the footer

### Fixed
- **Nextcloud**: the version shown in the Nextcloud App Store no longer drifts apart from the version in the app

## [0.5.33] - 2026-07-06

### Security
- **Windows**: the handwriting recognition service now binds to localhost only; remote access requires an explicit opt-in
- **Windows, Android**: audio recording paths are validated to prevent path traversal, and restricted to the temp and cache directories
- **All platforms**: clearing the master password now also switches off local encryption, instead of leaving saving in a state where it could silently fail
- **All platforms**: master-password key derivation strengthened from 100,000 to 600,000 PBKDF2 iterations for newly created keys. Existing setups keep their stored iteration count and continue to work

### Changed
- **All platforms**: note previews are always redrawn on demand instead of being stored and synced, which removes stale or missing preview images and the sync churn they caused
- **Windows, Android**: reworked conflict and change detection in Nextcloud sync
- **All platforms**: cropped and scanned images are noticeably sharper (higher JPEG quality, smoother resampling and a contrast pass)
- **All platforms**: saving photos, audio and PDFs in a note is faster and shows progress, and closing a note now waits for those saves to finish
- **All platforms**: better keyboard handling (Esc and Enter) in dialogs, and the search field is focused automatically
- **Nextcloud**: supported Nextcloud versions extended to 30–35
- **All platforms**: "Reset master password" is only shown when a master password is actually set
- **Windows**: handwriting recognition settings now show a simple status indicator instead of a service address
- **Android, Nextcloud**: settings now explain that handwriting recognition is a Windows-only feature

## [0.5.29-alpha.4] - 2026-04-20

### Fixed
- **Nextcloud**: the app crashed on load on some Nextcloud versions, due to a jQuery conflict with Nextcloud's own copy
- **Nextcloud**: the text editor toolbar was missing on installations hosted in a subfolder
- **Nextcloud**: WebDAV requests failed on installations hosted in a subfolder (e.g. `/nextcloud/`), so notes could not be saved or loaded

## [0.5.29-alpha.1] - 2026-04-19

### Fixed
- **All platforms**: perspective correction for scanned pages did not work
- **Nextcloud**: the text toolbar icons were missing and the Nextcloud page header was pushed out of shape
- **Nextcloud**: the note options button appeared in the wrong corner of a note card
- **Nextcloud**: hid the version footer, which is not needed inside Nextcloud

## [0.5.28-alpha.4] - 2026-04-19

### Fixed
- **Nextcloud**: the app crashed on load due to a jQuery conflict with Nextcloud's own copy
- **Nextcloud**: the bundled Inter font was rejected by the browser's font sanitizer and is no longer shipped in the Nextcloud build
- **Nextcloud**: undo and redo history was cleared after every save — only external changes from sync reload the note now
- **Nextcloud**: the app's WebDAV folders were not recreated after uninstalling and reinstalling
- **Nextcloud**: a locked file (HTTP 423) caused an endless saving loop; uploads now retry with backoff
- **Nextcloud**: the perspective correction for scanned pages did not work
- **Nextcloud**: the App Store package signature could be corrupted, so the package was rejected as damaged

## [0.5.27] - 2026-04-18

First public alpha release as a Nextcloud app.

### Added
- **Nextcloud**: released in the Nextcloud App Store
- **Windows**: improved audio recording quality, matching the processing used in the browser
- **All platforms**: credentials are stored in the operating system's own keychain
- **All platforms**: end-to-end encryption for Nextcloud sync
