/**
 * src/components/searchTab.test.js
 * The overview's search: results show while the search still runs.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({}));
vi.mock("../i18n/index.js", () => ({
  t: (key, values) => (values ? `${key} ${JSON.stringify(values)}` : key),
}));
vi.mock("../modules/router.js", () => ({ navigateTo: vi.fn() }));
vi.mock("../modules/search/searchNotes.js", () => ({
  searchNotes: vi.fn(
    (query, options) =>
      new Promise((resolve, reject) => {
        env.searches.push({ query, ...options, resolve, reject });
      }),
  ),
}));

let tab;
let container;
const result = (id, matches = {}) => ({
  note: { id, title: `Note ${id}`, modified: 1 },
  titleMatch: false,
  contentMatch: false,
  recognitionMatch: false,
  pdfMatch: false,
  ...matches,
});
const $ = (selector) => container.querySelector(selector);
const titles = () =>
  [...container.querySelectorAll(".search-result-title")].map((el) => el.textContent);
const badges = (id) =>
  [...$(`[data-note-id="${id}"]`).querySelectorAll(".search-result-sources span")].map(
    (el) => el.textContent,
  );
const open = () => {
  container = document.createElement("div");
  tab.renderSearchTab(container);
};
const search = (query) => {
  $("#search-input").value = query;
  $("#search-btn").click();
  return env.searches.at(-1);
};
const finish = async (running, complete = true) => {
  running.resolve({ results: [], complete });
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(async () => {
  env.searches = [];
  vi.resetModules();
  tab = await import("./searchTab.js");
  open();
});

describe("a running search", () => {
  it("shows results below the indicator as they are found", () => {
    const running = search("word");
    expect($(".nb-loader")).not.toBeNull();
    expect($(".search-status")).toBeNull();

    running.onResult(result("1", { titleMatch: true }));
    running.onResult(result("2", { contentMatch: true }));

    expect(titles()).toEqual(["Note 1", "Note 2"]);
    const indicator = $(".nb-loader");
    expect(indicator.compareDocumentPosition($(".search-result-item"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("adds a badge to a note found again, without moving it", () => {
    const running = search("word");
    const first = result("1", { contentMatch: true });
    running.onResult(first);
    running.onResult(result("2", { recognitionMatch: true }));
    const element = $('[data-note-id="1"]');
    running.onResult(Object.assign(first, { pdfMatch: true }));
    expect(titles()).toEqual(["Note 1", "Note 2"]);
    expect($('[data-note-id="1"]')).toBe(element);
    expect(badges("1")).toEqual(["T", "PDF"]);
    expect(badges("2")).toEqual(["✍"]);
  });

  it("says which PDF is being read", () => {
    const running = search("word");
    running.onProgress({ pdf: 3, pdfs: 7, page: 1240, pages: 3984 });
    expect($(".nb-loader__label").textContent).toBe(
      'overview.search.readingPdf {"pdf":3,"pdfs":7,"page":1240,"pages":3984}',
    );
  });

  it("takes the indicator away at the end, and only then says that nothing was found", async () => {
    const running = search("word");
    expect(container.textContent).not.toContain("noResults");
    await finish(running);
    expect($(".nb-loader")).toBeNull();
    expect($(".search-status").textContent).toBe("overview.search.noResults");
  });

  it("keeps what was found when it fails", async () => {
    const running = search("word");
    running.onResult(result("1"));
    running.reject(new Error("boom"));
    await vi.waitFor(() => expect($(".search-error")).not.toBeNull());
    expect(titles()).toEqual(["Note 1"]);
    expect($(".nb-loader")).toBeNull();
  });

  it("escapes titles", () => {
    const evil = result("1");
    evil.note.title = "<img src=x>";
    search("word").onResult(evil);
    expect($(".search-result-title img")).toBeNull();
  });
});

describe("stopping a search", () => {
  it("a new search stops the first one, whose late results do not show", async () => {
    const first = search("one");
    first.onResult(result("1"));
    const second = search("two");
    expect(first.signal.aborted).toBe(true);
    expect(titles()).toEqual([]);

    first.onResult(result("late"));
    second.onResult(result("2"));
    await finish(first, false);
    expect(titles()).toEqual(["Note 2"]);
    expect($(".nb-loader")).not.toBeNull(); // the second one still runs
  });

  it("the clear button stops it and empties the list", () => {
    const running = search("word");
    running.onResult(result("1"));
    $("#search-clear-btn").click();
    expect(running.signal.aborted).toBe(true);
    expect($("#search-results").style.display).toBe("none");
    expect($("#search-input").value).toBe("");
  });

  it("an empty query stops it too", () => {
    const running = search("word");
    $("#search-input").value = " ";
    $("#search-btn").click();
    expect(running.signal.aborted).toBe(true);
    expect($("#search-results").style.display).toBe("none");
  });

  it("opening a note stops it; coming back searches again for the rest", async () => {
    const running = search("word");
    running.onResult(result("1"));
    window.dispatchEvent(new CustomEvent("navigate", { detail: { mode: "notebook" } }));
    expect(running.signal.aborted).toBe(true);
    await finish(running, false);

    open();
    expect($("#search-input").value).toBe("word");
    expect(env.searches).toHaveLength(2);
    expect($(".nb-loader")).not.toBeNull();
  });
});

describe("coming back to the search tab", () => {
  it("shows the finished search as it was, without searching again", async () => {
    const running = search("word");
    running.onResult(result("1", { pdfMatch: true }));
    await finish(running);
    window.dispatchEvent(new CustomEvent("navigate", { detail: { mode: "notebook" } }));
    open();
    expect(titles()).toEqual(["Note 1"]);
    expect(badges("1")).toEqual(["PDF"]);
    expect(env.searches).toHaveLength(1);
  });

  it("goes on showing a search that still runs (another tab was looked at)", async () => {
    const running = search("word");
    running.onResult(result("1"));
    open();
    expect(titles()).toEqual(["Note 1"]);
    running.onResult(result("2"));
    expect(titles()).toEqual(["Note 1", "Note 2"]);
    expect(env.searches).toHaveLength(1);
    await finish(running);
    expect($(".nb-loader")).toBeNull();
  });
});

it("opens the note that is clicked, with the query", async () => {
  const { navigateTo } = await import("../modules/router.js");
  search("word").onResult(result("1"));
  $(".search-result-title").click();
  expect(navigateTo).toHaveBeenCalledWith("notebook", { noteId: "1", searchQuery: "word" });
});
