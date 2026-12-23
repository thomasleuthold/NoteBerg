/**
 * Mutants for the sync providers, the OAuth session and the sync engine's
 * provider handling. One entry per FIX that must stay fixed: `from` is the
 * exact text of the fix, `to` is the code without it. If the tests still pass
 * with `to`, nothing protects the fix.
 *
 * Fields: id, file, from, to, tests (vitest path filters), all (replace every
 * occurrence), equivalent (a reason: no test can tell this mutant from the original).
 */

const SP = "src/modules/sync_providers/";
const OD = `${SP}onedrive/onedriveProvider.js`;
const TS = `${SP}oauth/tokenStore.js`;
const SC = `${SP}oauth/secureChunks.js`;
const ENG = "src/modules/nextcloudSync.js";
const OD_TESTS = [`${SP}onedrive/`];
const ENG_TESTS = [
  "src/modules/nextcloudSync",
  `${SP}gating`,
  `${SP}crossProvider`,
  "src/modules/sync.test",
];

export default [
  // ─── OAuth: redirect, token store, secret storage ──────────────────────────
  {
    id: "redirect-state-filter",
    file: `${SP}oauth/redirectReceiver.js`,
    from: "const url = matchingState(urls);",
    to: "const url = matching(urls);",
    tests: [`${SP}oauth/redirectReceiver`],
  },
  {
    id: "auth-passes-state",
    file: `${SP}oauth/microsoftAuth.js`,
    from: "receiver.wait(state)",
    to: "receiver.wait()",
    tests: [`${SP}oauth/microsoftAuth`, `${SP}onedrive/onedriveService`],
  },
  {
    id: "token-stale-persist-guard",
    file: TS,
    from: "if (gen !== null && gen !== generation) return false;",
    to: "",
    all: true,
    tests: [`${SP}oauth/tokenStore`],
  },
  {
    id: "token-generation-bump",
    file: TS,
    from: "generation++;",
    to: "",
    all: true,
    tests: [`${SP}oauth/tokenStore`],
  },
  {
    id: "token-inflight-guard",
    file: TS,
    from: "if (inFlight === run) inFlight = null;",
    to: "inFlight = null;",
    tests: [`${SP}oauth/tokenStore`],
  },
  {
    id: "token-write-serialized",
    file: TS,
    from: "const run = writeChain.then(fn, fn);",
    to: "const run = fn();",
    tests: [`${SP}oauth/tokenStore`],
  },
  {
    id: "chunks-generation",
    file: SC,
    from: "const newGen = old?.gen === 1 ? 2 : 1;",
    to: "const newGen = 1;",
    tests: [`${SP}oauth/secureChunks`, `${SP}oauth/tokenStore`],
  },
  {
    id: "chunks-malformed-null",
    file: SC,
    from: "if (parsed.parts < 1) return null;",
    to: "",
    tests: [`${SP}oauth/secureChunks`],
  },
  {
    id: "chunks-failed-write-cleanup",
    file: SC,
    from: "await removeParts(key, newGen, written).catch(() => {});",
    to: "",
    tests: [`${SP}oauth/secureChunks`],
  },

  // ─── local state on a provider switch ──────────────────────────────────────
  {
    id: "reset-clears-noteBase",
    file: "src/modules/storage.js",
    from: "await baseStore.delete(noteId);",
    to: "",
    tests: ["src/modules/storage.test"],
  },
  {
    id: "reset-keeps-shared-base",
    file: "src/modules/storage.js",
    from: "if (sharedNoteIds.has(noteId)) continue;",
    to: "",
    tests: ["src/modules/storage.test"],
  },
  {
    id: "switch-waits-idle",
    file: `${SP}syncProviderSetting.js`,
    from: "await whenSyncIdle();",
    to: "",
    tests: [`${SP}syncProviderSetting`],
  },
  {
    id: "switch-suspends-autosync",
    file: `${SP}syncProviderSetting.js`,
    from: "suspendAutoSync();\n  try {",
    to: "try {",
    tests: [`${SP}syncProviderSetting`],
  },
  {
    id: "switch-exclusive-slot",
    file: `${SP}syncProviderSetting.js`,
    from: "switched = await runExclusiveSync(async () => {",
    to: "switched = await (async () => {",
    tests: [`${SP}syncProviderSetting`],
  },

  // ─── OneDrive provider ─────────────────────────────────────────────────────
  {
    id: "feed-evict-known-folders",
    file: OD,
    from: "instead of outliving TTL.\n    knownFolders.clear();",
    to: "instead of outliving TTL.",
    tests: OD_TESTS,
  },
  {
    id: "createFolder-conflict-fail",
    file: OD,
    from: '"@microsoft.graph.conflictBehavior": "fail",',
    to: "",
    tests: OD_TESTS,
  },
  {
    id: "feed-deleted-entries",
    file: OD,
    from: "if (item.deleted) byId.delete(id);\n      else byId.set(id, item);",
    to: "byId.set(id, item);",
    tests: OD_TESTS,
  },
  {
    id: "feed-dedupe-iterate",
    file: OD,
    from: "for (const item of byId.values()) {",
    to: "for (const item of items) {",
    tests: OD_TESTS,
  },
  {
    id: "resumable-false",
    file: OD,
    from: "resumableUpload: false,",
    to: "resumableUpload: true,",
    tests: OD_TESTS,
  },
  {
    id: "session-412",
    file: OD,
    from: "if (response.status === 412 || (response.status === 409 && requireAbsent)) {",
    to: "if (response.status === 409 && requireAbsent) {",
    tests: OD_TESTS,
  },
  {
    id: "read-404-null",
    file: OD,
    from: "if (response.status === 404) {\n          release?.();\n          return { content: null, etag: null };\n        }",
    to: "",
    tests: OD_TESTS,
  },
  {
    id: "session-queue",
    file: OD,
    from: "const run = sessionUploadQueue.then(fn, fn);",
    to: "const run = fn();",
    tests: OD_TESTS,
  },
  {
    id: "onedrive-getUserId-id",
    file: OD,
    from: "return account?.id ?? null;",
    to: "return account?.email ?? null;",
    tests: OD_TESTS,
  },
  {
    id: "folder-id-cache-mkdir",
    file: OD,
    from: "if (getKnownFolder(rel)) return true; // known to be there",
    to: "",
    tests: OD_TESTS,
  },
  {
    id: "graph-retryafter-cap",
    file: `${SP}onedrive/graphClient.js`,
    from: "if (retryAfter > maxRetryAfterMs) return response;",
    to: "",
    tests: OD_TESTS,
  },
  {
    id: "graph-jitter",
    file: `${SP}onedrive/graphClient.js`,
    from: "(0.75 + 0.5 * random())",
    to: "1",
    tests: OD_TESTS,
  },
  {
    id: "android-chunk-sizes",
    file: `${SP}onedrive/onedriveService.js`,
    from: "? { chunkSize: ANDROID_CHUNK_SIZE, uploadChunkBytes: ANDROID_UPLOAD_CHUNK_BYTES }",
    to: "? {}",
    tests: [`${SP}onedrive/onedriveService`],
  },
  {
    id: "service-encrypted-flag",
    file: `${SP}onedrive/onedriveService.js`,
    from: "get: () => current().encrypted,",
    to: "get: () => undefined,",
    tests: [`${SP}onedrive/onedriveService`, `${SP}gating`, `${SP}crossProvider`],
  },

  // ─── the sync engine's use of a provider ───────────────────────────────────
  {
    id: "engine-userid-via-provider",
    file: ENG,
    from: 'return typeof provider?.getUserId === "function" ? provider.getUserId() : null;',
    to: 'return (await import("./sync_providers/nextcloud/nextcloudAuth.js")).getCurrentUserId();',
    tests: ENG_TESTS,
  },
  {
    id: "engine-pinned-write",
    file: ENG,
    from: "return provider.write(path, content, { mtime, ifMatch: etag, requireAbsent });",
    to: "return getProvider().write(path, content, { mtime, ifMatch: etag, requireAbsent });",
    tests: ENG_TESTS,
  },
  {
    id: "engine-pinned-read",
    file: ENG,
    from: "return provider.read(path, { binary: asBinary, reserve: acquireMediaBudget });",
    to: "return getProvider().read(path, { binary: asBinary, reserve: acquireMediaBudget });",
    tests: ENG_TESTS,
  },
  {
    id: "engine-pinned-remove",
    file: ENG,
    from: "return provider.remove(path);",
    to: "return getProvider().remove(path);",
    tests: ENG_TESTS,
  },
  {
    id: "engine-media-budget",
    file: ENG,
    from: "const release = await acquireMediaBudget(budgetCost);",
    to: "const release = () => {};",
    tests: ENG_TESTS,
  },
  {
    id: "engine-media-budget-2x",
    file: ENG,
    from: "(provider.encrypted ? 2 : 1)",
    to: "1",
    tests: ENG_TESTS,
  },
  {
    id: "engine-notauth-msg",
    file: ENG,
    from: 'throw new Error("Not authenticated");',
    to: 'throw new Error("Not authenticated with Nextcloud");',
    tests: ENG_TESTS,
  },
  {
    id: "wrap-forwards-getUserId",
    file: `${SP}SyncProvider.js`,
    from: "base.getUserId = () => resolve().getUserId?.() ?? Promise.resolve(null);",
    to: "",
    tests: [SP, "src/modules/nextcloudSync"],
  },

  // ─── encryption ────────────────────────────────────────────────────────────
  {
    id: "crypto-iter-bound",
    file: `${SP}crypto/syncCrypto.js`,
    from: "keycheck.iterations > MAX_ITERATIONS ||",
    to: "",
    tests: [`${SP}crypto/syncCrypto`],
  },
  {
    id: "crypto-iter-int",
    file: `${SP}crypto/syncCrypto.js`,
    from: "!Number.isInteger(keycheck.iterations) ||",
    to: "",
    tests: [`${SP}crypto/syncCrypto`],
  },
  {
    id: "crypto-salt-min",
    file: `${SP}crypto/syncCrypto.js`,
    from: "if (salt.length < MIN_SALT_BYTES) {",
    to: "if (false) {",
    tests: [`${SP}crypto/syncCrypto`],
  },
  {
    id: "enc-remove-requires-key",
    file: `${SP}crypto/encryptedProvider.js`,
    from: "async remove(path) {\n      await requireKey();",
    to: "async remove(path) {",
    tests: [`${SP}crypto/`],
  },
  {
    id: "enc-list-requires-key",
    file: `${SP}crypto/encryptedProvider.js`,
    from: "async list(path, options) {\n      await requireKey();",
    to: "async list(path, options) {",
    tests: [`${SP}crypto/`],
  },
  {
    id: "enc-reserve-2x",
    file: `${SP}crypto/encryptedProvider.js`,
    from: "reserve(bytes * 2)",
    to: "reserve(bytes)",
    tests: [`${SP}crypto/`],
  },
  {
    id: "marker-case-insensitive",
    file: `${SP}crypto/keyManager.js`,
    from: "HIDDEN_META_PATHS.has(item.path?.toLowerCase())",
    to: "HIDDEN_META_PATHS.has(item.path)",
    tests: [`${SP}crypto/`],
  },

  // ─── settings screens ──────────────────────────────────────────────────────
  {
    id: "settings-nc-auth",
    file: "src/components/settingsMode.js",
    from: "const sharingNeedsAccount = !IS_NEXTCLOUD && !nextcloudAuthenticated;",
    to: "const sharingNeedsAccount = !IS_NEXTCLOUD && !authenticated;",
    tests: ["src/components/settingsMode"],
  },
  {
    id: "ui-busy-guard",
    file: "src/components/syncProviderSection.js",
    from: "if (!btn || btn.disabled) return;",
    to: "if (!btn) return;",
    tests: ["src/components/syncProviderSection"],
    equivalent:
      "a disabled button never receives the click, so the guard only repeats what `disabled` does",
  },
  {
    id: "ui-busy-disable",
    file: "src/components/syncProviderSection.js",
    from: "    btn.disabled = true;\n    try {",
    to: "    try {",
    tests: ["src/components/syncProviderSection"],
  },
];
