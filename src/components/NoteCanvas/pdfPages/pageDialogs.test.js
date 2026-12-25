/**
 * The page dialogs' lifetime (pdf_pages_design.md §4.3, §5): one at a time, and
 * closed from outside when the note closes or its page list changes
 * elsewhere, so nothing waits on a dialog nobody can answer and nothing offers
 * pages that are gone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../modules/pdfManager.js", () => ({
  loadPdfPage: vi.fn(),
  // A thumbnail names the page it shows
  renderThumbnail: vi.fn(async (page) => {
    const canvas = document.createElement("canvas");
    canvas.dataset.page = String(page?.n ?? "");
    return canvas;
  }),
}));

const { chooseBlankFormat, choosePdfPages, closePageDialog, openPagesDialog } = await import(
  "./pageDialogs.js"
);
const { renderThumbnail } = await import("../../../modules/pdfManager.js");

const overlays = () => document.querySelectorAll(".pages-dialog-overlay");
const pressEscape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));

beforeEach(() => {
  closePageDialog();
  document.body.innerHTML = "";
});

describe("page dialogs", () => {
  it("closes the open one from outside, as cancelled", async () => {
    const chosen = chooseBlankFormat({ size: "a4", orientation: "portrait" });
    expect(overlays()).toHaveLength(1);
    expect(closePageDialog()).toBe(true);
    await expect(chosen).resolves.toBeNull();
    expect(overlays()).toHaveLength(0);
    expect(closePageDialog()).toBe(false);
  });

  it("says why when the page list changed elsewhere", async () => {
    const nc = { _showPageNotice: vi.fn() };
    const chosen = chooseBlankFormat({});
    closePageDialog({ changed: true, nc });
    await expect(chosen).resolves.toBeNull();
    expect(nc._showPageNotice).toHaveBeenCalledTimes(1);
    // Nothing open: nothing to say
    closePageDialog({ changed: true, nc });
    expect(nc._showPageNotice).toHaveBeenCalledTimes(1);
  });

  it("closes the previous one properly when another opens", async () => {
    const first = chooseBlankFormat({});
    const second = chooseBlankFormat({});
    await expect(first).resolves.toBeNull();
    expect(overlays()).toHaveLength(1);
    // The first one's Escape listener went with it: Escape closes the second only
    pressEscape();
    await expect(second).resolves.toBeNull();
    expect(overlays()).toHaveLength(0);
  });

  it("treats the Pages dialog like the others", () => {
    const nc = {
      pagesInOrder: () => [
        { id: "p1", type: "pdf-page", blank: true, width: 600, height: 800, y: 0 },
      ],
    };
    openPagesDialog(nc, "p1");
    expect(overlays()).toHaveLength(1);
    expect(closePageDialog()).toBe(true);
    expect(overlays()).toHaveLength(0);
  });
});

/** An IntersectionObserver the test drives: what is in view is what it says. */
class FakeObserver {
  static last = null;
  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.observed = new Set();
    FakeObserver.last = this;
  }
  observe(el) {
    this.observed.add(el);
  }
  unobserve(el) {
    this.observed.delete(el);
  }
  disconnect() {
    this.observed.clear();
  }
  show(slots, isIntersecting = true) {
    this.callback(slots.map((target) => ({ target, isIntersecting })));
  }
}

/** A PDF of `count` pages, page 3 landscape; counts its page reads. */
function fakePdf(count) {
  const reads = [];
  return {
    reads,
    numPages: count,
    async getPage(n) {
      reads.push(n);
      const [w, h] = n === 3 ? [842, 595] : [595, 842];
      return { n, getViewport: () => ({ width: w, height: h }) };
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const tile = (n) => document.querySelector(`[data-thumb="${n}"]`);

describe("choosing pages of a long PDF (DESIGN §5.2, §10)", () => {
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    renderThumbnail.mockClear();
  });

  it("opens having read one page, not all of them", async () => {
    const doc = fakePdf(400);
    const chosen = choosePdfPages(doc, [], "end");
    await settle();
    expect(overlays()).toHaveLength(1);
    expect(doc.reads).toEqual([1]);
    closePageDialog();
    await chosen;
  });

  it("observes in the dialog's scroller, and draws the tile that came into view last first", async () => {
    const doc = fakePdf(400);
    const chosen = choosePdfPages(doc, [], "end");
    await settle();
    const io = FakeObserver.last;
    expect(io.options.root?.classList.contains("pages-dialog__body")).toBe(true);
    // Pages 1 to 5 come into view; then the user flings to page 300 while
    // page 5 is drawn, and 1 to 4 leave the view
    io.show([1, 2, 3, 4, 5].map(tile));
    io.show([tile(300)]);
    io.show([1, 2, 3, 4].map(tile), false);
    await settle();
    await settle();
    const drawn = renderThumbnail.mock.calls.map(([page]) => page.n);
    expect(drawn).toEqual([5, 300]);
    // Drawn ones are no longer watched; the ones that left are, for later
    expect(io.observed.has(tile(300))).toBe(false);
    expect(io.observed.has(tile(1))).toBe(true);
    closePageDialog();
    await chosen;
  });

  it("gives a tile its own page's proportions when its page is read", async () => {
    const doc = fakePdf(10);
    const chosen = choosePdfPages(doc, [], "end");
    await settle();
    // Page 1's proportions for all, until read
    expect(tile(3).style.height).toBe(tile(1).style.height);
    FakeObserver.last.show([tile(3)]);
    await settle();
    expect(Number.parseInt(tile(3).style.height, 10)).toBeLessThan(
      Number.parseInt(tile(1).style.height, 10),
    );
    closePageDialog();
    await chosen;
  });
});

/** A click on a tile, with the modifiers the user held, or by touch. */
function click(el, { ctrl = false, shift = false, touch = false } = {}) {
  const event = new MouseEvent("click", { bubbles: true, ctrlKey: ctrl, shiftKey: shift });
  if (touch) Object.defineProperty(event, "pointerType", { value: "touch" });
  el.dispatchEvent(event);
}
const pageTile = (id) => document.querySelector(`.pages-dialog__tile[data-key="${id}"]`);
const selectedIds = () =>
  [...document.querySelectorAll(".pages-dialog__tile--selected")].map((el) => el.dataset.key);
const toolbar = () => document.querySelector(".pages-dialog__bar");
const deleteButton = () => document.querySelector('[data-action="delete"]');

/** A note of four blank pages (no thumbnails to draw), and the operations the dialog starts. */
function noteOfPages(ids = ["p1", "p2", "p3", "p4"]) {
  return {
    pagesInOrder: () =>
      ids.map((id, i) => ({
        id,
        type: "pdf-page",
        blank: true,
        width: 600,
        height: 800,
        y: i * 800,
      })),
    noteData: {},
    goToPage: vi.fn(),
    deletePages: vi.fn(),
    insertBlankPageWithDialog: vi.fn(),
    addPdfPagesFromPicker: vi.fn(),
  };
}

describe("the Pages dialog: selection (DESIGN 5.1)", () => {
  it("shows the page in view as selected, for the eye and for assistive technology", () => {
    openPagesDialog(noteOfPages(), "p2");
    expect(selectedIds()).toEqual(["p2"]);
    expect(pageTile("p2").getAttribute("aria-pressed")).toBe("true");
    expect(pageTile("p1").getAttribute("aria-pressed")).toBe("false");
    expect(deleteButton().disabled).toBe(false);
  });

  it("starts with nothing selected and Delete off when no page is in view", () => {
    openPagesDialog(noteOfPages(), null);
    expect(selectedIds()).toEqual([]);
    expect(deleteButton().disabled).toBe(true);
  });

  it("selects one page with a click, replacing the selection", () => {
    openPagesDialog(noteOfPages(), "p1");
    click(pageTile("p3"));
    expect(selectedIds()).toEqual(["p3"]);
  });

  it("adds and removes pages with ctrl, and selects a range with shift", () => {
    openPagesDialog(noteOfPages(), "p1");
    click(pageTile("p3"), { ctrl: true });
    expect(selectedIds()).toEqual(["p1", "p3"]);
    click(pageTile("p1"), { ctrl: true });
    expect(selectedIds()).toEqual(["p3"]);
    click(pageTile("p1"), { ctrl: true });
    click(pageTile("p4"), { shift: true }); // from the last one clicked, p1
    expect(selectedIds()).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("toggles a page with a tap on touch, so several can be chosen on a phone", () => {
    // Slower than a double tap
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
    openPagesDialog(noteOfPages(), null);
    click(pageTile("p2"), { touch: true });
    click(pageTile("p4"), { touch: true });
    expect(selectedIds()).toEqual(["p2", "p4"]);
    click(pageTile("p2"), { touch: true });
    expect(selectedIds()).toEqual(["p4"]);
    click(pageTile("p4"), { touch: true });
    expect(deleteButton().disabled).toBe(true);
    clock.mockRestore();
  });

  it("proposes the page after the last one selected as the target", () => {
    openPagesDialog(noteOfPages(), "p1");
    const select = document.querySelector(".pages-dialog__target-select");
    expect(select.value).toBe("after:p1");
    click(pageTile("p3"));
    expect(select.value).toBe("after:p3");
  });
});

describe("the Pages dialog: toolbar and actions", () => {
  it("keeps its controls above the scrolling pages, in one row in the asked order", () => {
    openPagesDialog(noteOfPages(), "p1");
    const bar = toolbar();
    // Outside the scroller: it does not scroll away with the thumbnails
    expect(document.querySelector(".pages-dialog__body").contains(bar)).toBe(false);
    const kinds = [...bar.children].map((el) => {
      if (el.matches(".pages-dialog__target")) return "target";
      if (el.matches(".pages-dialog__count")) return "count";
      return el.dataset.action ?? "button";
    });
    // insert empty, insert from, after page X, the count, delete
    expect(kinds).toEqual(["button", "button", "target", "count", "delete"]);
    // No footer below the pages any more
    expect(document.querySelector(".pages-dialog__footer")).toBeNull();
  });

  it("deletes the selected pages, in document order, and stays open", async () => {
    const nc = noteOfPages();
    openPagesDialog(nc, "p1");
    click(pageTile("p4"), { ctrl: true });
    click(pageTile("p2"), { ctrl: true });
    deleteButton().click();
    await settle();
    expect(nc.deletePages).toHaveBeenCalledWith(["p1", "p2", "p4"]);
    expect(overlays()).toHaveLength(1);
  });

  it("inserts at the target it shows", async () => {
    const nc = noteOfPages();
    openPagesDialog(nc, "p2");
    toolbar().querySelectorAll("button")[0].click();
    await settle();
    expect(nc.insertBlankPageWithDialog).toHaveBeenCalledWith({ after: "p2" });
    openPagesDialog(nc, "p3");
    toolbar().querySelectorAll("button")[1].click();
    await settle();
    expect(nc.addPdfPagesFromPicker).toHaveBeenCalledWith({ after: "p3" });
  });

  it("offers the start as a target as well", async () => {
    const nc = noteOfPages();
    openPagesDialog(nc, "p2");
    document.querySelector(".pages-dialog__target-select").value = "start";
    toolbar().querySelectorAll("button")[0].click();
    await settle();
    expect(nc.insertBlankPageWithDialog).toHaveBeenCalledWith("start");
  });

  it("does not open the browser's context menu over the dialog", () => {
    openPagesDialog(noteOfPages(), "p1");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    pageTile("p1").dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves no listener behind when it closes", () => {
    const remove = vi.spyOn(document, "removeEventListener");
    const handle = openPagesDialog(noteOfPages(), "p1");
    handle.close();
    expect(remove).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(overlays()).toHaveLength(0);
    remove.mockRestore();
  });
});

describe("choosing pages of a PDF: selection and target", () => {
  beforeEach(() => vi.stubGlobal("IntersectionObserver", FakeObserver));

  it("starts with every page selected and adds them where the target says", async () => {
    const chosen = choosePdfPages(fakePdf(3), noteOfPages().pagesInOrder(), { after: "p2" });
    await settle();
    expect(selectedIds()).toEqual(["1", "2", "3"]);
    document.querySelector('[data-action="add"]').click();
    await expect(chosen).resolves.toEqual({ selection: [1, 2, 3], target: { after: "p2" } });
  });

  it("selects none, then single pages by tap (checkbox tiles toggle), then all", async () => {
    const chosen = choosePdfPages(fakePdf(3), [], "end");
    await settle();
    const [all, none] = document.querySelectorAll(".pages-dialog__bar > button");
    none.click();
    expect(selectedIds()).toEqual([]);
    expect(document.querySelector('[data-action="add"]').disabled).toBe(true);
    click(pageTile("2"));
    click(pageTile("3"));
    expect(selectedIds()).toEqual(["2", "3"]);
    expect(pageTile("2").querySelector("input[type=checkbox]").checked).toBe(true);
    expect(pageTile("1").querySelector("input[type=checkbox]").checked).toBe(false);
    all.click();
    expect(selectedIds()).toEqual(["1", "2", "3"]);
    document.querySelector('[data-action="add"]').click();
    await expect(chosen).resolves.toEqual({ selection: [1, 2, 3], target: "end" });
  });

  it("adds only the selection, at the start when asked", async () => {
    const chosen = choosePdfPages(fakePdf(4), noteOfPages().pagesInOrder(), "start");
    await settle();
    document.querySelectorAll(".pages-dialog__bar > button")[1].click(); // none
    click(pageTile("2"), { ctrl: true });
    click(pageTile("4"), { shift: true }); // a range from the last click
    expect(selectedIds()).toEqual(["2", "3", "4"]);
    document.querySelector('[data-action="add"]').click();
    await expect(chosen).resolves.toEqual({ selection: [2, 3, 4], target: "start" });
  });

  it("is cancelled by its Cancel button", async () => {
    const chosen = choosePdfPages(fakePdf(2), [], "end");
    await settle();
    document.querySelector(".pages-dialog__footer .btn-secondary").click();
    await expect(chosen).resolves.toBeNull();
  });
});

describe("the blank page dialog", () => {
  it("proposes the format it is given and returns the one chosen", async () => {
    const chosen = chooseBlankFormat({ size: "letter", orientation: "landscape" });
    const size = document.querySelector('[data-field="size"]');
    const orientation = document.querySelector('[data-field="orientation"]');
    expect([size.value, orientation.value]).toEqual(["letter", "landscape"]);
    size.value = "a4";
    orientation.value = "portrait";
    document.querySelector('[data-action="insert"]').click();
    await expect(chosen).resolves.toEqual({ size: "a4", orientation: "portrait" });
  });

  it("returns nothing when cancelled", async () => {
    const chosen = chooseBlankFormat({});
    document.querySelector(".pages-dialog__footer .btn-secondary").click();
    await expect(chosen).resolves.toBeNull();
  });
});

describe("the Pages dialog: checkboxes and staying open", () => {
  it("shows a checkbox per page, checked for the selected ones, clicks still select one", () => {
    openPagesDialog(noteOfPages(), "p2");
    const checked = (id) => pageTile(id).querySelector("input[type=checkbox]").checked;
    expect([checked("p1"), checked("p2")]).toEqual([false, true]);
    click(pageTile("p3"));
    expect([checked("p2"), checked("p3")]).toEqual([false, true]);
  });

  it("toggles a page with its checkbox and leaves the others selected", () => {
    openPagesDialog(noteOfPages(), "p2");
    const checkbox = (id) => pageTile(id).querySelector("input[type=checkbox]");
    checkbox("p3").click();
    expect(selectedIds()).toEqual(["p2", "p3"]);
    expect([checkbox("p2").checked, checkbox("p3").checked]).toEqual([true, true]);
    checkbox("p2").click();
    expect(selectedIds()).toEqual(["p3"]);
    expect([checkbox("p2").checked, checkbox("p3").checked]).toEqual([false, true]);
    // A near miss, in the area around the box, counts as the box
    click(pageTile("p4").querySelector(".pages-dialog__check"));
    expect(selectedIds()).toEqual(["p3", "p4"]);
  });

  it("selects a page with the keyboard", () => {
    openPagesDialog(noteOfPages(), "p1");
    const press = (id, init) =>
      pageTile(id).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    press("p2", { key: "Enter" });
    expect(selectedIds()).toEqual(["p2"]);
    press("p4", { key: " ", ctrlKey: true });
    expect(selectedIds()).toEqual(["p2", "p4"]);
  });

  it("stays open under the insert's own dialog, then shows the new page", async () => {
    const nc = noteOfPages();
    nc.insertBlankPageWithDialog = vi.fn(async () => {
      if (await chooseBlankFormat({})) {
        nc.pagesInOrder = noteOfPages(["p1", "p2", "n1", "p3", "p4"]).pagesInOrder;
      }
    });
    openPagesDialog(nc, "p2");
    const dialog = document.getElementById("pages-modal-overlay");
    const sheetOfP3 = pageTile("p3").querySelector(".pages-dialog__sheet");
    const insert = toolbar().querySelectorAll("button")[0];

    // Cancelled with Escape: only the choice closes
    insert.click();
    expect(overlays()).toHaveLength(2);
    expect(insert.disabled).toBe(true);
    pressEscape();
    await settle();
    expect([...overlays()]).toEqual([dialog]);
    expect(insert.disabled).toBe(false);

    insert.click();
    document.querySelector('[data-action="insert"]').click();
    await settle();
    expect([...overlays()]).toEqual([dialog]);
    expect(document.querySelectorAll(".pages-dialog__tile")).toHaveLength(5);
    expect(selectedIds()).toEqual(["p2"]);
    expect(document.querySelector(".pages-dialog__target-select").value).toBe("after:p2");
    // What did not change is not drawn again
    expect(pageTile("p3").querySelector(".pages-dialog__sheet")).toBe(sheetOfP3);
  });

  it("shows the pages left after a delete, nothing selected, the target before the gap", async () => {
    const nc = noteOfPages();
    nc.deletePages = vi.fn(async () => {
      nc.pagesInOrder = noteOfPages(["p1", "p3", "p4"]).pagesInOrder; // p3 kept as blank
      return { removed: 1, blanked: 1, kept: 0 };
    });
    openPagesDialog(nc, "p3");
    click(pageTile("p2"), { ctrl: true });
    deleteButton().click();
    await settle();
    expect(overlays()).toHaveLength(1);
    expect(
      [...document.querySelectorAll(".pages-dialog__tile")].map((el) => el.dataset.key),
    ).toEqual(["p1", "p3", "p4"]);
    expect(selectedIds()).toEqual([]);
    expect(deleteButton().disabled).toBe(true);
    expect(document.querySelector(".pages-dialog__target-select").value).toBe("after:p1");
  });

  it("keeps the selection when a delete was refused", async () => {
    openPagesDialog(noteOfPages(), "p2"); // deletePages returns undefined
    deleteButton().click();
    await settle();
    expect(selectedIds()).toEqual(["p2"]);
  });

  it("closes when no page is left", async () => {
    const nc = noteOfPages(["p1"]);
    nc.deletePages = vi.fn(async () => {
      nc.pagesInOrder = () => [];
      return { removed: 1, blanked: 0, kept: 0 };
    });
    openPagesDialog(nc, "p1");
    deleteButton().click();
    await settle();
    expect(overlays()).toHaveLength(0);
  });

  it("follows a change taken in by its own operation, closes on any other", () => {
    const nc = noteOfPages();
    nc._showPageNotice = vi.fn();
    openPagesDialog(nc, "p2");
    nc.pagesInOrder = noteOfPages(["p1", "p2"]).pagesInOrder;
    nc._pageOperationRunning = true;
    expect(closePageDialog({ changed: true, nc })).toBe(false);
    expect(document.querySelectorAll(".pages-dialog__tile")).toHaveLength(2);
    expect(nc._showPageNotice).not.toHaveBeenCalled();
    nc._pageOperationRunning = false;
    expect(closePageDialog({ changed: true, nc })).toBe(true);
    expect(overlays()).toHaveLength(0);
  });

  it("leaves Escape to an alert over it", () => {
    openPagesDialog(noteOfPages(), "p1");
    const alert = document.createElement("div");
    alert.id = "modal-overlay";
    document.body.appendChild(alert);
    pressEscape();
    expect(overlays()).toHaveLength(1);
    alert.remove();
    pressEscape();
    expect(overlays()).toHaveLength(0);
  });
});

describe("the Pages dialog: going to a page", () => {
  const doubleClick = (el, init = {}) =>
    el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ...init }));

  it("closes and goes to the page on a double click", () => {
    const nc = noteOfPages();
    openPagesDialog(nc, "p1");
    doubleClick(pageTile("p3").querySelector(".pages-dialog__sheet"));
    expect(overlays()).toHaveLength(0);
    expect(nc.goToPage).toHaveBeenCalledExactlyOnceWith("p3");
  });

  it("does so on a double tap, but not on taps on two pages", () => {
    const nc = noteOfPages();
    openPagesDialog(nc, null);
    click(pageTile("p2"), { touch: true });
    click(pageTile("p3"), { touch: true });
    expect(nc.goToPage).not.toHaveBeenCalled();
    click(pageTile("p3"), { touch: true });
    expect(nc.goToPage).toHaveBeenCalledExactlyOnceWith("p3");
    expect(overlays()).toHaveLength(0);
  });

  it("does not on the checkbox or with a modifier held", () => {
    const nc = noteOfPages();
    openPagesDialog(nc, "p1");
    doubleClick(pageTile("p3").querySelector("input"));
    doubleClick(pageTile("p3"), { ctrlKey: true });
    expect(nc.goToPage).not.toHaveBeenCalled();
    expect(overlays()).toHaveLength(1);
  });
});
