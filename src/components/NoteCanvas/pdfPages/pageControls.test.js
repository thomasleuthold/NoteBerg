/**
 * The floating page button and its menu (pdf_pages_design.md §5.1): the button
 * is placed again when another control appears, changes or goes, or the
 * window resizes (none of which scrolls); the menu closes on Escape and with
 * the note.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closePageMenu,
  renderPageButton,
  showPageMenu,
  stopPageButton,
  updatePageButton,
} from "./pageControls.js";

function editor() {
  const containerElement = document.createElement("div");
  const scroller = document.createElement("div");
  scroller.className = "note-canvas__scroller-container";
  containerElement.appendChild(scroller);
  document.body.appendChild(containerElement);
  const nc = {
    readOnly: false,
    containerElement,
    pagesInOrder: () => [{ id: "p1", x: 0, y: 0, width: 1200, height: 1700 }],
    _getFrameContext: vi.fn(() => ({
      scrollLeft: 0,
      scrollTop: 0,
      zoom: 1,
      offsetX: 0,
      viewportWidth: 1400,
      viewportHeight: 900,
    })),
  };
  return { nc, scroller };
}

const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

beforeEach(() => {
  document.body.innerHTML = "";
});
afterEach(() => closePageMenu());

describe("the page button", () => {
  it("is placed again when another control appears or changes, without a scroll", async () => {
    const { nc, scroller } = editor();
    renderPageButton(nc);
    const placed = nc._getFrameContext.mock.calls.length;

    // The navigator's toggle appears, then opens (a class change)
    const toggle = document.createElement("button");
    toggle.className = "note-navigator__toggle-btn";
    scroller.appendChild(toggle);
    await frame();
    expect(nc._getFrameContext.mock.calls.length).toBe(placed + 1);
    toggle.classList.add("note-navigator__toggle-btn--open");
    await frame();
    expect(nc._getFrameContext.mock.calls.length).toBe(placed + 2);
    stopPageButton(nc);
  });

  it("is placed again when the window resizes", async () => {
    const { nc } = editor();
    renderPageButton(nc);
    const placed = nc._getFrameContext.mock.calls.length;
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(nc._getFrameContext.mock.calls.length).toBe(placed + 1);
    stopPageButton(nc);
  });

  it("sorts the pages again only when the media list changed, not every frame", () => {
    const { nc } = editor();
    const items = [];
    nc.mediaManager = { version: 1, getItems: () => items };
    nc.pagesInOrder = vi.fn(() => [{ id: "p1", x: 0, y: 0, width: 1200, height: 1700 }]);
    renderPageButton(nc);
    const sorted = nc.pagesInOrder.mock.calls.length;
    for (let i = 0; i < 5; i++) updatePageButton(nc);
    expect(nc.pagesInOrder.mock.calls.length).toBe(sorted);
    nc.mediaManager.version = 2;
    updatePageButton(nc);
    expect(nc.pagesInOrder.mock.calls.length).toBe(sorted + 1);
    stopPageButton(nc);
  });

  it("ignores changes of anything else, and stops with the note", async () => {
    const { nc, scroller } = editor();
    renderPageButton(nc);
    const placed = nc._getFrameContext.mock.calls.length;
    const other = document.createElement("div");
    other.className = "text-box";
    scroller.appendChild(other);
    other.classList.add("text-box--active");
    await frame();
    expect(nc._getFrameContext.mock.calls.length).toBe(placed);

    stopPageButton(nc);
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(nc._getFrameContext.mock.calls.length).toBe(placed);
  });
});

describe("the page menu", () => {
  it("closes on Escape", () => {
    const { nc } = editor();
    showPageMenu(nc, { id: "p1" }, 100, 100);
    expect(document.getElementById("pdf-options-menu")).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.getElementById("pdf-options-menu")).toBeNull();
  });

  it("closes from outside (the note closes), and for good", () => {
    const { nc } = editor();
    showPageMenu(nc, { id: "p1" }, 100, 100);
    closePageMenu();
    expect(document.getElementById("pdf-options-menu")).toBeNull();
    // Closed before its outside-press listener was due: none is added later
    const add = vi.spyOn(document, "addEventListener");
    return new Promise((r) => setTimeout(r, 5)).then(() => {
      expect(add).not.toHaveBeenCalledWith("pointerdown", expect.any(Function));
      add.mockRestore();
    });
  });
});
