/**
 * How a page operation runs (pdf_pages_design.md D9, D13): offline first, it is
 * never refused for want of the server; it is synced around when it can be.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jobs = [];
vi.mock("../../../modules/recognition/recognitionQueue.js", () => ({ getJobs: () => jobs }));
vi.mock("../../modals.js", () => ({ showAlertDialog: vi.fn(() => Promise.resolve()) }));
const isAuthenticated = vi.fn(() => Promise.resolve(true));
vi.mock("../../../modules/nextcloudSync.js", () => ({ isAuthenticated }));
const performSync = vi.fn(() => Promise.resolve());
vi.mock("../../../modules/sync.js", () => ({
  performSync,
  whenSyncIdle: vi.fn(() => Promise.resolve()),
}));

const { refusedBeforeAsking, runPageOperation } = await import("./pageOperationRunner.js");
const { showAlertDialog } = await import("../../modals.js");

/** An open note that syncs (signed in), its editor's sync a stand-in. */
function editor(liveSync) {
  return {
    noteId: "n1",
    noteData: { id: "n1" },
    readOnly: false,
    strokeManager: { worker: {}, forceSave: vi.fn(() => Promise.resolve()) },
    _saveMediaChanges: vi.fn(() => Promise.resolve()),
    _mediaSaveRunning: null,
    _liveSyncOpenNote: vi.fn(liveSync),
  };
}

let online;
beforeEach(() => {
  vi.clearAllMocks();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  jobs.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe("runPageOperation", () => {
  it("runs offline, without a message and without asking the server", async () => {
    online = false;
    const nc = editor(() => Promise.resolve("synced"));
    const operation = vi.fn(() => "done");

    await expect(runPageOperation(nc, operation)).resolves.toBe("done");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(nc._liveSyncOpenNote).not.toHaveBeenCalled();
    expect(showAlertDialog).not.toHaveBeenCalled();
  });

  it("runs when the sync before it fails", async () => {
    const nc = editor(() => Promise.reject(new Error("server unreachable")));
    const operation = vi.fn(() => "done");

    await expect(runPageOperation(nc, operation)).resolves.toBe("done");
    expect(operation).toHaveBeenCalledTimes(1);
    expect(showAlertDialog).not.toHaveBeenCalled();
  });

  it("syncs before and pushes after when the server can be reached", async () => {
    const order = [];
    const nc = editor(() => {
      order.push("sync");
      return Promise.resolve("synced");
    });
    await runPageOperation(nc, () => order.push("operation"));
    expect(order).toEqual(["sync", "operation", "sync"]);
  });

  it("does not start a second operation while one is running", async () => {
    const nc = editor(() => Promise.resolve("synced"));
    let release;
    const first = runPageOperation(
      nc,
      () => new Promise((resolve) => (release = () => resolve("first"))),
    );
    // The first one is waiting in its operation (after the sync before it)
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const second = vi.fn(() => "second");
    await expect(runPageOperation(nc, second)).resolves.toBeUndefined();
    expect(second).not.toHaveBeenCalled();
    release();
    await expect(first).resolves.toBe("first");
    // Free again afterwards, also after a failing operation
    await expect(runPageOperation(nc, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(runPageOperation(nc, () => "third")).resolves.toBe("third");
  });

  it("takes in the server's changes before the operation when a full sync is needed", async () => {
    const order = [];
    const outcomes = ["full", "synced", "synced"];
    const nc = editor(() => Promise.resolve(outcomes.shift()));
    nc._takeInExternalChange = vi.fn(async () => order.push("taken in"));
    performSync.mockImplementation(async () => order.push("full sync"));
    await runPageOperation(nc, () => order.push("operation"));
    // The change made elsewhere is in the note before the pages are changed
    expect(order).toEqual(["full sync", "taken in", "operation"]);
  });

  it("runs the operation on a local copy when the full sync fails", async () => {
    const outcomes = ["full", "unchanged"];
    const nc = editor(() => Promise.resolve(outcomes.shift()));
    performSync.mockRejectedValue(new Error("down"));
    const operation = vi.fn(() => "done");
    await expect(runPageOperation(nc, operation)).resolves.toBe("done");
    expect(showAlertDialog).not.toHaveBeenCalled();
  });

  it("does not run for a read-only note, and not when the note was closed during the sync", async () => {
    const readOnly = { ...editor(() => Promise.resolve("synced")), readOnly: true };
    const operation = vi.fn();
    await expect(runPageOperation(readOnly, operation)).resolves.toBeUndefined();
    const nc = editor(async () => {
      nc.noteData = null;
      return "synced";
    });
    await expect(runPageOperation(nc, operation)).resolves.toBeUndefined();
    expect(operation).not.toHaveBeenCalled();
  });

  it("is still refused while AI recognition works on the note (D9)", async () => {
    jobs.push({ noteId: "n1", state: "running" });
    const nc = editor(() => Promise.resolve("synced"));
    const operation = vi.fn();

    await expect(runPageOperation(nc, operation)).resolves.toBeUndefined();
    expect(operation).not.toHaveBeenCalled();
    expect(showAlertDialog).toHaveBeenCalled();
  });
});

describe("refusedBeforeAsking (before a file is picked or a dialog filled in)", () => {
  it("refuses with the message while AI recognition works on the note", async () => {
    jobs.push({ noteId: "n1", state: "queued" });
    await expect(refusedBeforeAsking(editor())).resolves.toBe(true);
    expect(showAlertDialog).toHaveBeenCalledTimes(1);
  });

  it("lets it go on otherwise, offline included", async () => {
    online = false;
    jobs.push({ noteId: "other", state: "running" });
    await expect(refusedBeforeAsking(editor())).resolves.toBe(false);
    expect(showAlertDialog).not.toHaveBeenCalled();
  });
});
