# Privacy Policy for NoteBerg

**Last updated:** December 17, 2026

**NoteBerg** is an open-source note-taking application designed with privacy as a core principle. This Privacy Policy explains how our app handles your information.

## 1. Data Storage and Ownership
*   **Local Storage**: All your notes, drawings, and media are stored locally on your device.
*   **Sync**: You can optionally synchronize your data with your own Nextcloud server, your Microsoft OneDrive or your Google Drive. We do not operate a central sync server and **we do not have access to your data**.
*   **Handwriting Recognition**: On Windows, handwriting recognition runs entirely on your device via a bundled local service — stroke data never leaves your computer. This is the default and requires no configuration.

    You may optionally configure an AI recognition backend instead, either a model running on your own machine (for example LM Studio or Ollama) or a third-party cloud service. If you point recognition at a service outside your device, NoteBerg asks for your explicit agreement, naming the destination host, before sending anything. Recognition stays off until you agree, and agreement is recorded per destination — pointing recognition somewhere new asks again. You can revoke it at any time in Settings.

    When an AI backend is in use, what is sent is an image of your handwriting only — the ink is drawn on a blank background, so typed text, inserted pictures, highlighter strokes, and any imported PDF page behind your writing are not part of the image. The note title, notebook name, other notes, and your account identity are not included. Nothing is sent when the configured backend runs on your own machine.
*   **Encryption on your device**: You can optionally protect your notes with a master password. The contents of your notes, including PDFs, images and audio recordings, are then stored encrypted on your device. Titles, notebook names, tags, dates and the names of recordings and attached files are not encrypted, so that the app can show its overview.
*   **Encryption when syncing**: With Nextcloud, NoteBerg does not encrypt your notes and files before uploading them, so anyone with administrative access to that server may be able to read them. With OneDrive or Google Drive, you can choose to encrypt the contents of your notes and files with a passphrase before they leave your device.

## 2. App Permissions
To provide its features, the app requires the following permissions:

*   **Camera**: Used only when you explicitly choose to take a photo to insert into a note. These photos are stored with your notes. We do not collect, analyze, or share your camera data.
*   **Microphone**: Used only when you explicitly choose to record audio to attach to a note. Recordings are stored locally with your notes. We do not collect, analyze, or share your audio data.
*   **Network / Internet**: Used to communicate with the sync service you have set up (Nextcloud, OneDrive or Google Drive, including signing in) and, only if you configure and explicitly agree to one, an AI handwriting recognition endpoint of your choosing. The bundled Windows recognizer runs locally and does not use the network. NoteBerg sends your notes to no other servers.

## 3. Analytics and Tracking
**NoteBerg** contains **no tracking code**, advertisements, or third-party analytics (e.g., Google Analytics, Firebase). We do not collect usage data.

## 4. Children's Privacy
Our application does not knowingly collect or solicit personal information from anyone under the age of 13.

## 5. Changes to This Policy
We may update our Privacy Policy from time to time. Thus, you are advised to review this page periodically for any changes.

## 6. Contact Us
If you have any questions or suggestions about our Privacy Policy, do not hesitate to [open an issue on our GitHub repository](https://github.com/thomasleuthold/NoteBerg/issues).

---

*This app is open source. You can review the source code to verify these claims.*
