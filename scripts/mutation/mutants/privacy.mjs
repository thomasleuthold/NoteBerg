/**
 * Mutants for the privacy promises (documentation/security_tests.md): each takes
 * one piece of encryption out and expects a test to notice. The browser-level
 * checks (e2e/privacy.e2e.js) are not run here; these protect the same fixes
 * at unit level, where the runner can reach them.
 *
 * Fields: see sync-providers.mjs.
 */

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `from`/`to` are source text, with its template literals

const STORAGE_TESTS = ["src/modules/storage.encryption", "src/modules/storage.test"];

export default [
  // ─── On the device ─────────────────────────────────────────────────────────
  {
    id: "file-encrypted-at-rest",
    file: "src/modules/storage.js",
    from: "data: key ? await encryptBlob(key, blob) : blob,",
    to: "data: blob,",
    tests: STORAGE_TESTS,
  },
  {
    id: "recognition-job-text-encrypted",
    file: "src/modules/storage.js",
    from: "key ? { ...job, bandResults: await encryptObject(job.bandResults, key) } : job,",
    to: "job,",
    tests: STORAGE_TESTS,
  },
  {
    id: "pdf-text-encrypted",
    file: "src/modules/search/pdfText.js",
    from: "content = key\n      ? { sealed:",
    to: "content = false\n      ? { sealed:",
    tests: ["src/modules/search/pdfText"],
  },
  {
    id: "notebook-description-encrypted",
    file: "src/modules/storage.js",
    from: "return { ...notebook, description: await encryptObject(notebook.description, key) };",
    to: "return notebook;",
    tests: STORAGE_TESTS,
  },
  {
    id: "mcp-log-arguments-encrypted",
    file: "src/modules/mcpAuditLog.js",
    from: "record = key ? await seal(entry, key) : { ...entry, arguments: null, errorMessage: null };",
    to: "record = entry;",
    tests: ["src/modules/mcpAuditLog"],
  },
  {
    id: "mcp-log-locked-keeps-no-arguments",
    file: "src/modules/mcpAuditLog.js",
    from: ": { ...entry, arguments: null, errorMessage: null };",
    to: ": entry;",
    tests: ["src/modules/mcpAuditLog"],
  },
  {
    id: "switch-on-converts-notes",
    file: "src/modules/localEncryption.js",
    from: "await attempt(`note ${id}`, () => convertNoteEncryption(id));",
    to: "void id;",
    tests: ["src/modules/localEncryption"],
  },
  {
    id: "switch-on-converts-files",
    file: "src/modules/localEncryption.js",
    from: "await attempt(`file ${id}`, () => convertFileEncryption(id));",
    to: "void id;",
    tests: ["src/modules/localEncryption"],
  },
  {
    id: "switch-on-converts-notebooks",
    file: "src/modules/localEncryption.js",
    from: "await attempt(`notebook ${id}`, () => convertNotebookEncryption(id));",
    to: "void id;",
    tests: ["src/modules/localEncryption"],
  },
  {
    id: "switch-on-converts-mcp-log",
    file: "src/modules/localEncryption.js",
    from: "const { unreadable } = await convertAuditLogEncryption();",
    to: "const unreadable = 0;",
    tests: ["src/modules/localEncryption"],
  },
  {
    id: "switch-on-converts-recognition-jobs",
    file: "src/modules/localEncryption.js",
    from: "await attempt(`recognition job ${job.id}`, () => saveRecognitionJob(job));",
    to: "void job;",
    tests: ["src/modules/localEncryption"],
  },

  // ─── Sync with a passphrase ────────────────────────────────────────────────
  {
    id: "sync-upload-encrypted",
    file: "src/modules/sync_providers/crypto/encryptedProvider.js",
    from: "return inner.write(path, await encryptBlob(key, blob, { chunkSize }), options);",
    to: "return inner.write(path, blob, options);",
    tests: ["src/modules/sync_providers/privacy.sync", "src/modules/sync_providers/crossProvider"],
  },
];
