/**
 * Does the contract suite itself work? A suite that cannot fail proves nothing.
 *
 * 1. The correct in-memory reference passes every check it is not exempt from.
 * 2. Each mutant (a provider that breaks exactly one requirement) is caught by
 *    the check written for that requirement.
 * 3. Every check in the suite is claimed by at least one mutant, so none of
 *    them is decoration.
 */
import { describe, expect, it } from "vitest";
import { createMemoryBackend } from "./memoryBackend.js";
import { CONTRACT, runCheck } from "./providerContract.js";

async function runAll(options) {
  const results = new Map();
  for (const check of CONTRACT) {
    const harness = createMemoryBackend(options);
    if (check.requires && !check.requires(harness.provider.capabilities, harness.provider)) {
      results.set(check.name, "skipped");
      continue;
    }
    try {
      await runCheck(check, harness);
      results.set(check.name, "passed");
    } catch {
      results.set(check.name, "failed");
    }
  }
  return results;
}

const failing = (results) => [...results].filter(([, s]) => s === "failed").map(([n]) => n);

describe("the contract suite", () => {
  it("passes on a correct provider (not retrying, no mtime control)", async () => {
    const results = await runAll({});
    expect(failing(results)).toEqual([]);
    expect([...results.values()].filter((s) => s === "passed").length).toBeGreaterThan(20);
  });

  it("passes on a correct provider that retries and controls mtime", async () => {
    const results = await runAll({ retries: true, mtimeControl: true });
    expect(failing(results)).toEqual([]);
    // The retry checks and the mtime check run here, the no-retry one does not
    expect(
      results.get("a throttled write (429 with Retry-After) is retried and then succeeds"),
    ).toBe("passed");
    expect(results.get("a written modification time shows up in the listing")).toBe("passed");
    expect(results.get("a failed write rejects with the HTTP status and stores nothing")).toBe(
      "skipped",
    );
  });

  it("skips the conditional-write checks for a provider that cannot do them", async () => {
    const results = await runAll({ conditionalWrite: false });
    expect(failing(results)).toEqual([]);
    expect(results.get("a write with a stale etag fails with status 412 and changes nothing")).toBe(
      "skipped",
    );
  });

  // [mutation, extra options, the check that must catch it]
  const MUTANTS = [
    ["missingCapability", {}, "declares an id, every capability"],
    ["etagQuoted", {}, "write then read returns the same text and an etag without quotes"],
    ["sameEtag", {}, "rewriting a file changes its etag"],
    ["etagChangesOnRead", {}, "the etag from write, read, listing, tree listing and etagOf"],
    ["readMissingThrows", {}, "reading a file that is not there gives null content"],
    ["etagOfMissingThrows", {}, "etagOf a file that is not there is null"],
    ["writeCreatesParents", {}, "writing below a folder that does not exist fails with status 409"],
    ["mkdirNoop", {}, "mkdir creates a folder below an existing one"],
    ["ifMatchAlwaysFails", {}, "a write with the current etag succeeds"],
    ["ignoresIfMatch", {}, "a write with a stale etag fails with status 412"],
    ["staleStatus409", {}, "a write with a stale etag fails with status 412"],
    ["requireAbsentIgnored", {}, "requireAbsent creates a file once"],
    ["binaryCorrupts", {}, "binary content round-trips byte for byte"],
    ["neverReserves", {}, "a binary read reserves once"],
    ["textReserves", {}, "a text read never reserves"],
    ["chunkTruncates", {}, "content larger than the chunk size is stored completely"],
    ["removeMissingThrows", {}, "remove deletes a file"],
    ["removeLeavesChildren", {}, "removing a folder removes everything below it"],
    ["mkdirTwiceFails", {}, "mkdir can be called twice"],
    ["listIncludesFolders", {}, "list returns the files one level below"],
    ["pathsRelative", {}, "list returns the files one level below"],
    ["listFoldersIncludesFiles", {}, "listFolders returns only the folders"],
    ["listMissingThrows", {}, "listing a folder that is not there gives an empty list"],
    ["listTreeFlat", {}, "listTree returns every file below the root"],
    ["dropsLastPage", {}, "listings are complete when the server returns them in several pages"],
    ["nameEncoded", {}, "names with spaces, umlauts, CJK"],
    ["mtimeIgnored", { mtimeControl: true }, "a written modification time shows up"],
    ["mtimeOptionThrows", {}, "a provider that cannot set the modification time still accepts"],
    ["failureLosesStatus", {}, "a failed write rejects with the HTTP status"],
    ["failureStoresAnyway", {}, "a failed write rejects with the HTTP status and stores nothing"],
    ["retryNever", { retries: true }, "a throttled write (429 with Retry-After) is retried"],
    ["swallowsFailure", { retries: true }, "a write that keeps failing gives up"],
    ["authIgnored", {}, "without a login the provider says so"],
    ["disconnectKeepsLogin", {}, "disconnect, where a provider offers it"],
  ];

  it.each(MUTANTS)("catches the mutant %s", async (mutation, options, checkPrefix) => {
    const results = await runAll({ mutation, ...options });
    const caught = failing(results);
    expect(
      caught.some((name) => name.startsWith(checkPrefix)),
      `mutant ${mutation} was not caught by "${checkPrefix}"; failing: ${JSON.stringify(caught)}`,
    ).toBe(true);
  });

  it("claims every check in the suite with at least one mutant", () => {
    const claimed = (name) => MUTANTS.some(([, , prefix]) => name.startsWith(prefix));
    const unclaimed = CONTRACT.map((c) => c.name).filter((name) => !claimed(name));
    expect(unclaimed).toEqual([]);
  });
});
