# Security Policy

## Supported Versions

NoteBerg is currently pre-1.0. Only the latest released
version (Nextcloud app, desktop, and Android builds) receives security fixes.
Please make sure you're on the latest release before reporting an issue.

| Version         | Supported          |
| ---------------- | ------------------ |
| Latest release   | :white_check_mark: |
| Older releases    | :x:                |

## Reporting a Vulnerability

Please report security vulnerabilities privately by email to
**noteberg@posteo.org** rather than opening a public GitHub issue.

Include as much detail as you can:
- A description of the vulnerability and its potential impact
- Steps to reproduce, or a proof of concept
- The affected platform (Nextcloud app, Windows/Linux/Android client) and version

This is a hobby project maintained by one person in their spare time, so
please bear with realistic timelines: you can expect an acknowledgement
within 1–2 weeks. Fixes are best-effort — straightforward issues are
typically addressed within a couple of months, but more complex ones may take
longer.

There is no bug bounty program.

## Data & Privacy Notes

NoteBerg stores note data on your device and, if you turn sync on, in the
service you choose: your own Nextcloud server (WebDAV), or the app's own folder
in your OneDrive or Google Drive, optionally encrypted on the device with a
passphrase. There is no NoteBerg backend and no telemetry. Vulnerability
reports about how notes are stored on the device, how they sync with any of
these services, and about the encryption are very much in scope and welcome.

With a passphrase, OneDrive or Google Drive receives only ciphertext
(AES-256-GCM, key derived with PBKDF2-SHA256). Each file is also bound to its
path, so the service cannot swap one file for another, or move a file's
content to another note or attachment, without the app refusing to decrypt
it. What the encryption does not hide or prevent: file and folder names
(generated IDs, not titles), file sizes and modification times, and the service putting back
an older version of the same file, which still decrypts.
