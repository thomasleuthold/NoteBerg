# NoteBerg

> **Beta software** — NoteBerg is a personal note-taking app developed with AI assistance. It is not production-ready. Expect rough edges, breaking changes, and missing features.

A cross-platform note-taking app with handwriting support, text editing, and sync through Nextcloud, OneDrive or Google Drive.

## Features

### Handwriting & Drawing
- ✍️ Handwriting input with active stylus and pressure sensitivity
- 🖊️ Pen tool with customizable colors
- 🖍️ Marker/highlighter tool
- ⬜ Lasso selection — move, resize, rotate, copy selected strokes
- 🔲 Eraser tool for stroke removal
- ↩️ Unlimited undo/redo across all operations
- ☑️ Mark handwritten notes as task, with a name, status, priority and due date
- 🌐 Background patterns — ruled lines and grid

### Text Editing
- 📝 Rich text editor (WYSIWYG) with formatting, tables, colors, and font sizes
- 🗂️ Text boxes anywhere on the page: tap to type, drag to move, change the width; they snap to the page's lines and grid, and work on PDF pages too
- 🖼️ Pasted or dropped images become page images at the cursor, ready to move, resize and crop
- 🔄 Automatic mode switching between drawing and text editing
- ☑️ Task checkboxes inline with notes

### Handwriting Recognition
- 🔍 Windows: automatic background recognition via a bundled local recognition service — offline, free, exact word positions
- 🤖 All platforms: optional AI recognition with a vision model you configure yourself — a local one (LM Studio, Ollama) or a cloud API (OpenAI-compatible, Replicate)
- ✋ AI recognition is off by default and always started manually from the note toolbar; nothing is sent anywhere until you pick a backend and explicitly agree to the destination
- 💬 Recognition text used for full-text search across all notes — see [ai_integration_design.md](documentation/ai_integration_design.md)

### AI Integration
- ✨ A shared, off-by-default AI provider connection (endpoint, model, API key) configured once in Settings — AI handwriting recognition (above) is its first consumer, with more planned
- ✨ MCP server: optional, off-by-default, lets AI assistants (e.g. Claude Desktop) read your notebooks over a local, token-protected connection (desktop app only) — see [mcp.md](documentation/mcp.md)

### Media & Import/Export
- 📄 PDF import — annotate PDFs with pen and text; delete pages (what you wrote stays, on a blank page), insert blank pages (A4 or Letter, portrait or landscape) and add chosen pages from other PDFs, all undoable
- 🖼️ Image insertion with cropping, automatic corner detection, perspective correction, and Fit to Page; Document mode in the camera outlines the page live, straightens it and flattens shadows
- 🎙️ Audio recording straight into a note (Windows, Linux, Android), with automatic gain leveling
- 📤 PDF export with automatic A4 or Letter pagination (portrait or landscape), images, strokes (as real PDF ink annotations on imported PDFs), task checkboxes, and background patterns; typed text keeps its layout and is selectable and searchable in a PDF viewer

### Organization
- 🗂️ Notebooks for hierarchical organization
- 📋 Note overview with thumbnail previews
- 🔍 Full-text search across titles, handwriting, typed text and PDFs
- ☑️ Markers tab — browse task markers across all notes, filter by state and sort by due date, priority or status
- 🗑️ Recycle bin with soft delete and permanent deletion

### Sync & Storage
- 🔄 Nextcloud sync via Login Flow v2 (OAuth2) + WebDAV
- ☁️ OneDrive or Google Drive sync (Windows, Linux, Android): NoteBerg uses only its own app folder, optionally encrypted on the device with a passphrase
- 💾 Offline-first — all data stored locally in IndexedDB
- 🔀 Conflict resolution with automatic and manual merge — edits to the same note on two devices are combined, not replaced
- 🤝 Notebook sharing (preview, off by default): share a notebook with another Nextcloud user to read or edit; open notes pick up the other person's changes
- 📦 Backup & restore (Windows, Linux, Android): save all notebooks, notes, images, PDFs and recordings into a single `.zip` file, optionally password-protected (AES-256), and restore without silently overwriting existing notes
- ⚡ Background sync with change detection

### Security & Encryption
- 🔐 Optional master password with PBKDF2 (600,000 iterations) + AES-256-GCM encryption
- 🔒 Optional encryption of note contents on the device, including PDFs, images and recordings

### UI & Platform
- 🌙 Dark mode / light mode with system preference detection
- 🖥️ Windows app — download the installer from [GitHub Releases](https://github.com/thomasleuthold/NoteBerg/releases) (unsigned build; Windows may warn about an unknown publisher)
- 🐧 Linux app — .deb, .rpm and AppImage from [GitHub Releases](https://github.com/thomasleuthold/NoteBerg/releases). The bundled offline handwriting recognition is Windows-only; AI recognition works. macOS is not available yet.
- 📱 Android app — available via [Google Play](https://play.google.com/store/apps/details?id=eu.noteberg.app)
- 🌐 Nextcloud app — available in the [Nextcloud App Store](https://apps.nextcloud.com/apps/noteberg)
- 🔡 Internationalization — English, German, Spanish, French, Italian, Japanese, Korean, Portuguese, Chinese

## Security

> ⚠️ **This app is in beta and has not undergone a security audit. Do not use it to store highly sensitive data.**

Current security implementation:

- **Sync credentials** (the Nextcloud server URL, username and app password; the OneDrive and Google Drive sign-in) are stored using the native OS keychain — Windows Credential Manager on Windows, the Secret Service (GNOME Keyring, KWallet) on Linux, Android Keystore on Android. They are never stored in plaintext.
- **Master password** (optional) protects the contents of your notes on the device, including PDFs, images and recordings, with PBKDF2 (600,000 iterations) + AES-256-GCM encryption. Titles, notebook names, tags, dates and the names of recordings and attached files are not encrypted. The master password itself is stored in the OS keychain.
- Each security and privacy promise has a test that checks it from the outside: see [security_tests.md](documentation/security_tests.md).
- The app was built largely via **AI-assisted development** and has evolved through many iterations including testing, but has not undergone a formal security audit. Bugs in the encryption or key management code may exist.
- **Sync**: with Nextcloud, notes and files are not encrypted before upload, so an administrator of that server may be able to read them. With OneDrive or Google Drive, you can choose to encrypt them with a passphrase before they leave the device.
- Nextcloud sync uses Login Flow v2, which always generates a dedicated app password — your main Nextcloud password is never entered into or stored by the app.

## Quick Start

### Desktop

```bash
npm install
npm run tauri dev
```

### Android

See [ANDROID_BUILD_WINDOWS.md](documentation/ANDROID_BUILD_WINDOWS.md) for detailed setup.

```bash
npm run tauri android dev
```

### Nextcloud

Install from the [Nextcloud App Store](https://apps.nextcloud.com/apps/noteberg) or run locally with the dev container (requires Podman):

```bash
npm install
just nc-up                  # Start Nextcloud dev container at http://localhost:8080
npm run dev:nextcloud       # Start Vite in watch mode
```

## Development

```bash
# Desktop
npm run dev                  # Frontend only (Vite)
npm run tauri dev            # Full Tauri app

# Android
npm run tauri android dev

# Nextcloud
npm run dev:nextcloud        # Frontend watch mode (NC build)
just nc-up                   # Nextcloud dev container at http://localhost:8080

# Build
npm run tauri build          # Desktop app
just build-l                 # Linux .deb, .rpm and AppImage in builds/linux
npm run tauri android build  # Android APK
just build-nc                # Nextcloud app package (requires nc-up + noteberg.crt)

# Linting / formatting / testing (Biome)
just fct                     # Format, check, and every test suite, then a summary (needs nc-up, a JDK and the Android SDK)
npm run lint                 # Lint only
npm run format               # Format only
```

## Project Structure

```
NoteBerg/
├── src/
│   ├── components/         # UI components
│   ├── modules/            # Core logic (storage, sync, canvas, encryption)
│   └── styles/             # CSS files
├── src-tauri/              # Tauri/Rust backend
├── src-recognition-backend/ # Windows handwriting recognition service (C#)
├── public/                 # Static assets
└── documentation/          # Build guides and design docs
```

## Technology Stack

- **Framework**: Tauri v2 (Rust + Web)
- **Frontend**: Vanilla JavaScript (ES6+)
- **Build**: Vite
- **Storage**: IndexedDB via `idb`
- **Sync**: Nextcloud (Login Flow v2 + WebDAV), OneDrive (Microsoft Graph), Google Drive
- **Drawing**: HTML5 Canvas with PointerEvent API
- **Text editor**: Trumbowyg
- **PDF rendering**: PDF.js
- **PDF generation**: pdf-lib, html2canvas (text-layer rendering for export), @pdf-lib/fontkit (searchable text layer)
- **HTML sanitization**: DOMPurify

## Documentation

- [ANDROID_BUILD_WINDOWS.md](documentation/ANDROID_BUILD_WINDOWS.md) — Android build setup on Windows
- [architecture_design.md](documentation/architecture_design.md) — Architecture and design decisions
- [note_editor_architecture.md](documentation/note_editor_architecture.md) — Note editor internals (stroke recording, canvas layers, undo/redo)
- [sync_architecture.md](documentation/sync_architecture.md) — Sync engine and providers (Nextcloud, OneDrive, Google Drive)
- [ai_integration_design.md](documentation/ai_integration_design.md) — AI integration: provider configuration, consent, and AI handwriting recognition
- [mcp.md](documentation/mcp.md) — MCP server setup: connect Claude Desktop and other AI assistants to your notebooks

## Thank You

NoteBerg stands on the shoulders of many excellent open-source projects. A sincere thank you to all their contributors:

| Project | Use |
|---|---|
| [Tauri](https://tauri.app/) | Cross-platform desktop/mobile app framework |
| [Vite](https://vitejs.dev/) | Frontend build tool |
| [idb](https://github.com/jakearchibald/idb) | IndexedDB wrapper |
| [i18next](https://www.i18next.com/) | Internationalization |
| [jQuery](https://jquery.com/) | DOM utilities (required by Trumbowyg) |
| [Trumbowyg](https://alex-d.github.io/Trumbowyg/) | Lightweight WYSIWYG text editor |
| [DOMPurify](https://github.com/cure53/DOMPurify) | HTML sanitization for synced/imported note content |
| [PDF.js](https://mozilla.github.io/pdf.js/) | PDF rendering in the canvas |
| [pdf-lib](https://pdf-lib.js.org/) | PDF export generation |
| [html2canvas](https://html2canvas.hertzen.com/) | Text-layer rendering for PDF export |
| [@pdf-lib/fontkit](https://github.com/Hopding/fontkit) | Font embedding for the searchable text in exported PDFs |
| [Inter](https://rsms.me/inter/) | Typeface of typed text (SIL Open Font License 1.1) |
| [perspective-transform](https://github.com/fhguilherme/perspective-transform) | Image perspective correction |
| [Feather Icons](https://feathericons.com/) | UI icon set |
| [cpal](https://github.com/RustAudio/cpal) | Cross-platform audio capture (Windows WASAPI, Linux ALSA) |
| [hound](https://github.com/ruuda/hound) | WAV audio encoding |
| [rtrb](https://github.com/mgeier/rtrb) | Lock-free ring buffer for desktop audio capture |
| [zip](https://github.com/zip-rs/zip2) | `.zip` archive creation and reading with AES-256 encryption (backup & restore) |
| [keyring](https://github.com/hwchen/keyring-rs) | OS keychain access (Windows, macOS, Linux) |
| [rfd](https://github.com/PolyMeilex/rfd) | Native file save/open dialogs (desktop PDF export and backup/restore) |
| [tiny_http](https://github.com/tiny-http/tiny-http) | Local HTTP server powering the MCP server (AI integration) |
| [serde](https://github.com/serde-rs/serde) / [serde_json](https://github.com/serde-rs/json) | Rust serialization framework |
| [base64](https://github.com/marshallpierce/rust-base64) | Base64 encoding/decoding (Rust) |
| [ureq](https://github.com/algesten/ureq) | HTTP client for checking the recognition sidecar's readiness |
| [windows-rs](https://github.com/microsoft/windows-rs) | Rust bindings to the Windows API (audio capture, WebView2 interop) |
| [webview2-com](https://github.com/wravery/webview2-rs) | Rust bindings for WebView2 COM APIs |
| [Biome](https://biomejs.dev/) | Linting and formatting |
| [Vitest](https://vitest.dev/) | Unit testing framework |
| [Playwright](https://playwright.dev/) | Browser end-to-end testing |
| [Testing Library](https://testing-library.com/) | DOM testing utilities |
| [jsdom](https://github.com/jsdom/jsdom) | DOM environment for tests |
| [cross-env](https://github.com/kentcdodds/cross-env) | Cross-platform environment variables for npm scripts |
| [ESLint](https://eslint.org/) | JavaScript/TypeScript linter |
| [Prettier](https://prettier.io/) | Code formatter |
| [node-fetch](https://github.com/node-fetch/node-fetch) | Fetch API for Node.js (dev proxy) |
| [vite-plugin-singlefile](https://github.com/richardtallent/vite-plugin-singlefile) | Inlines the build into a single HTML file |

And a special thanks to the [Nextcloud](https://nextcloud.com/) project for providing an open, self-hostable sync platform that makes apps like this possible without depending on proprietary cloud infrastructure.

## License

MIT
