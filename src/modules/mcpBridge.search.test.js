/**
 * src/modules/mcpBridge.search.test.js
 * The MCP tool search_notes must answer before the server gives up (BRIDGE_TIMEOUT
 * in mcp.rs, 10 s), also when PDFs still have to be read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ answers: [] }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command, args) => {
    if (command === "mcp_respond") env.answers.push({ ...args, json: JSON.parse(args.json) });
  }),
}));
vi.mock("../components/overviewMode.js", () => ({}));
vi.mock("../utils/noteRenderer.js", () => ({}));
vi.mock("./pdfExport.js", () => ({}));
vi.mock("./storage.js", () => ({ getSetting: async () => false, setSetting: async () => {} }));
vi.mock("./mcpAuditLog.js", () => ({ appendAuditEntry: async () => {} }));
vi.mock("./search/searchNotes.js", () => ({
  searchNotes: vi.fn((query, options) => env.search(query, options)),
}));

import { initMcpBridge } from "./mcpBridge.js";

const hit = (id, matches) => ({
  note: { id, title: `Note ${id}`, notebookId: null, modified: 5 },
  titleMatch: false,
  contentMatch: false,
  recognitionMatch: false,
  pdfMatch: false,
  ...matches,
});
const call = async (args) => {
  window.__mcpBridge.handle("search_notes", "r1", args);
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
  env.answers.length = 0;
  initMcpBridge();
});
afterEach(() => vi.useRealTimers());

describe("search_notes", () => {
  it("returns every match once the search is done", async () => {
    env.search = async () => ({ results: [hit("1", { titleMatch: true })], complete: true });
    await call({ query: "word" });
    await vi.waitFor(() => expect(env.answers).toHaveLength(1));
    expect(env.answers[0].json).toEqual({
      complete: true,
      results: [
        {
          id: "1",
          notebookId: null,
          title: "Note 1",
          modified: 5,
          titleMatch: true,
          contentMatch: false,
          recognitionMatch: false,
          pdfMatch: false,
        },
      ],
    });
  });

  it("answers in time with what it has, and stops the search", async () => {
    let signal;
    env.search = (_query, options) => {
      signal = options.signal;
      options.onResult(hit("1", { contentMatch: true }));
      return new Promise(() => {}); // a PDF that takes minutes
    };
    await call({ query: "word" });
    await vi.advanceTimersByTimeAsync(7000);
    expect(env.answers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(env.answers).toHaveLength(1));
    expect(env.answers[0]).toMatchObject({ ok: true, json: { complete: false } });
    expect(env.answers[0].json.results.map((r) => r.id)).toEqual(["1"]);
    expect(signal.aborted).toBe(true);
  });

  it("needs a query", async () => {
    await call({});
    await vi.waitFor(() => expect(env.answers[0]).toMatchObject({ ok: false }));
  });
});
