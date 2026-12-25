/**
 * The page operation in the Nextcloud app (pdf_pages_design.md D13, §4.3): the
 * server's copy is looked at and taken in before the pages change, so a change
 * made on another device (also a text box, which arrives by the live text) is
 * seen by the operation; when the server cannot be asked the operation runs
 * all the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../modules/recognition/recognitionQueue.js", () => ({ getJobs: () => [] }));
vi.mock("../../modals.js", () => ({ showAlertDialog: vi.fn(() => Promise.resolve()) }));

// Run by vitest.config.nextcloud.js (VITE_PLATFORM=nextcloud), not the default config
const { runPageOperation } = await import("./pageOperationRunner.js");
const { showAlertDialog } = await import("../../modals.js");

let online;

beforeEach(() => {
  vi.clearAllMocks();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
});
afterEach(() => vi.restoreAllMocks());

/** An open note whose live checks answer `outcomes`, one per call. */
function editor(outcomes, order = []) {
  return {
    noteId: "n1",
    noteData: { id: "n1" },
    readOnly: false,
    strokeManager: { forceSave: vi.fn(async () => order.push("strokes saved")) },
    textEditorLayer: { forceSave: vi.fn(() => order.push("text saved")) },
    _pendingTextSave: null,
    _mediaSaveRunning: null,
    pendingLiveUpdate: false,
    applyLiveUpdate: vi.fn(async () => order.push("update applied")),
    liveText: { reconcile: vi.fn(async () => order.push("text reconciled")) },
    _liveCheckNextcloud: vi.fn(async () => {
      order.push("checked");
      return outcomes.shift() ?? "unchanged";
    }),
  };
}

describe("runPageOperation in the Nextcloud app", () => {
  it("saves what the editor holds, then looks at the server, then runs", async () => {
    const order = [];
    const nc = editor(["unchanged"], order);
    await runPageOperation(nc, () => order.push("operation"));
    expect(order.slice(0, 4)).toEqual(["strokes saved", "text saved", "checked", "operation"]);
    expect(nc._liveCheckNextcloud).toHaveBeenCalledWith({ force: true });
  });

  it("takes in a change made elsewhere before the operation sees the note", async () => {
    const order = [];
    // The first look finds a reconcile of the live text under way ("deferred"):
    // that, and an update waiting for it, are taken in, then it looks once more
    const nc = editor(["deferred", "synced"], order);
    nc.pendingLiveUpdate = true;
    await runPageOperation(nc, () => order.push("operation"));
    expect(order.slice(2, order.indexOf("operation") + 1)).toEqual([
      "checked",
      "text reconciled",
      "update applied",
      "checked",
      "operation",
    ]);
    expect(nc.pendingLiveUpdate).toBe(false);
  });

  it("runs the operation anyway when the server cannot be asked or the look fails", async () => {
    for (const outcome of ["failed", "deferred"]) {
      const nc = editor([outcome, outcome]);
      const operation = vi.fn(() => "done");
      await expect(runPageOperation(nc, operation)).resolves.toBe("done");
      expect(operation).toHaveBeenCalledTimes(1);
    }
    const throwing = editor([]);
    throwing._liveCheckNextcloud.mockRejectedValue(new Error("500"));
    const operation = vi.fn(() => "done");
    await expect(runPageOperation(throwing, operation)).resolves.toBe("done");
    expect(showAlertDialog).not.toHaveBeenCalled();
  });

  it("does not ask the server offline, and runs", async () => {
    online = false;
    const nc = editor(["synced"]);
    const operation = vi.fn(() => "done");
    await expect(runPageOperation(nc, operation)).resolves.toBe("done");
    expect(nc._liveCheckNextcloud).not.toHaveBeenCalled();
    expect(showAlertDialog).not.toHaveBeenCalled();
  });

  it("waits for its own pending saves before it looks", async () => {
    const order = [];
    const nc = editor(["unchanged"], order);
    nc._pendingTextSave = new Promise((resolve) =>
      setTimeout(() => {
        order.push("text save done");
        resolve();
      }, 5),
    );
    await runPageOperation(nc, () => {});
    expect(order.indexOf("text save done")).toBeLessThan(order.indexOf("checked"));
  });
});
