/**
 * The dialogs of page operations (pdf_pages_design.md §5.1, §5.2, §6):
 *  - the Pages dialog: the note's pages as thumbnails, select, delete, add;
 *  - the page selection for adding pages from another PDF;
 *  - the blank page dialog (format).
 *
 * Thumbnails are rendered lazily, only those in view, one at a time, at about
 * 160 px, and never stored (§5.1, §10). PDF pages are shown un-inverted; a
 * blank page as an empty sheet in its proportions.
 */

import { t } from "../../../i18n/index.js";
import { normalizeFormat } from "../../../modules/pageGeometry.js";
import { loadPdfPage, renderThumbnail } from "../../../modules/pdfManager.js";
import { escapeHtml } from "../../../utils/escapeHtml.js";

const THUMB_WIDTH = 140;

/** Two taps on a page within this time open it, as a double click does. */
const DOUBLE_TAP_MS = 350;

/**
 * The page dialogs open now, the topmost last: one, or the Pages dialog with
 * the choice an insert asks for (format, pages of a PDF) over it.
 */
const openDialogs = [];

/** The Pages dialog open now: {element, refresh}, or null. */
let pagesDialog = null;

/**
 * Close the page dialogs that are open, if any: the note closed, or its page
 * list changed elsewhere (a take-in, DESIGN §4.3), so what they offer may no
 * longer exist. Their promises resolve as cancelled. A change taken in by the
 * sync around a page operation of our own does not close the Pages dialog: it
 * shows the pages as they are now.
 * @param {{changed?: boolean, nc?: object}} [why] - changed: say so (a notice
 *   over the canvas of `nc`)
 * @returns {boolean} whether one was closed
 */
export function closePageDialog({ changed = false, nc = null } = {}) {
  if (openDialogs.length === 0) return false;
  if (changed && pagesDialog && nc?._pageOperationRunning) {
    pagesDialog.refresh();
    return false;
  }
  while (openDialogs.length > 0) openDialogs.at(-1).close(null);
  if (changed) nc?._showPageNotice?.(t("canvas.pages.closedByChange"));
  return true;
}

/** Show the note's pages as they are now in the Pages dialog, if it is open. */
export function refreshPagesDialog() {
  pagesDialog?.refresh();
}

/** The open Pages dialog's element, or null: messages show there, not behind it. */
export function pagesDialogElement() {
  return pagesDialog?.element ?? null;
}

/**
 * One dialog over the app (its own id: alerts may open over it). It replaces
 * the page dialog that is open, except that a choice opens over the Pages
 * dialog (`base`), which stays.
 */
function openDialog({
  title,
  body,
  toolbar = null,
  buttons = [],
  wide = false,
  base = false,
  onClose,
}) {
  // A dialog replaced is closed as such: its listeners go, its promise resolves
  while (openDialogs.length > 0 && (base || !openDialogs.at(-1).base))
    openDialogs.at(-1).close(null);
  const overlay = document.createElement("div");
  overlay.id = base ? "pages-modal-overlay" : "pages-choice-overlay";
  overlay.className = "modal-overlay pages-dialog-overlay";
  overlay.innerHTML = `
    <div class="modal-dialog pages-dialog${wide ? " pages-dialog--wide" : ""}" role="dialog" aria-modal="true">
      <div class="modal-header">
        <h3 class="modal-title">${escapeHtml(title)}</h3>
        <button class="modal-close" aria-label="${escapeHtml(t("modals.close"))}">&times;</button>
      </div>
      <div class="modal-body pages-dialog__body"></div>
      <div class="modal-footer pages-dialog__footer"></div>
    </div>`;
  overlay.querySelector(".pages-dialog__body").appendChild(body);
  const footer = overlay.querySelector(".pages-dialog__footer");
  // The toolbar sits between header and body, outside the scroller: it stays on top
  if (toolbar) overlay.querySelector(".pages-dialog__body").before(toolbar);
  if (buttons.length === 0) footer.remove();
  let closed = false;
  const close = (value) => {
    if (closed) return;
    closed = true;
    const i = openDialogs.indexOf(handle);
    if (i !== -1) openDialogs.splice(i, 1);
    document.removeEventListener("keydown", onKey);
    overlay.remove();
    onClose?.(value);
  };
  for (const { label, className = "btn-secondary", action, id } of buttons) {
    const button = document.createElement("button");
    button.className = className;
    if (id) button.dataset.action = id;
    button.textContent = label;
    button.addEventListener("click", () => action(close));
    footer.appendChild(button);
  }
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    // Only the topmost dialog closes: not this one under a choice or an alert
    if (openDialogs.at(-1) !== handle || document.getElementById("modal-overlay")) return;
    close(null);
  };
  document.addEventListener("keydown", onKey);
  overlay.querySelector(".modal-close").addEventListener("click", () => close(null));
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close(null);
  });
  // The dialog sits outside #app, where the app's own suppression does not reach
  overlay.addEventListener("contextmenu", (e) => e.preventDefault());
  document.body.appendChild(overlay);
  const handle = { overlay, close, footer, base };
  openDialogs.push(handle);
  return handle;
}

/**
 * Thumbnails drawn when their tile is in view, one after the other, the one
 * that came into view last first: scrolled fast to page 300, page 300 is drawn
 * next, not the 299 passed on the way (a tile that left the view is dropped
 * from the queue and asked again when it comes back). watch() collects the
 * tiles (also later ones), start() begins once they are in the dialog (the
 * dialog's scroller is the view), stop() ends it (the dialog closed).
 * @param {(key: string, slot: HTMLElement) => Promise<HTMLCanvasElement|null>} draw
 */
function lazyThumbnails(draw) {
  const slots = [];
  const inView = []; // slots in view, not drawn yet; the newest last
  let observer = null;
  let running = false;
  let started = false;
  let stopped = false;
  const finish = (slot) => {
    observer?.unobserve(slot);
    const i = inView.indexOf(slot);
    if (i !== -1) inView.splice(i, 1);
  };
  const next = async () => {
    if (running || stopped) return;
    const slot = inView.pop();
    if (!slot) return;
    running = true;
    try {
      const canvas = await draw(slot.dataset.thumb, slot);
      if (canvas && !stopped && slot.isConnected) slot.replaceChildren(canvas);
    } catch (e) {
      console.warn("[Pages] Thumbnail failed:", e);
    } finally {
      // Drawn or failed: not asked again
      finish(slot);
      running = false;
      next();
    }
  };
  return {
    watch(slot) {
      if (!started) {
        slots.push(slot);
      } else if (observer) {
        observer.observe(slot);
      } else {
        inView.unshift(slot);
        next();
      }
    },
    start(root) {
      if (stopped) return;
      started = true;
      if (typeof IntersectionObserver !== "function") {
        // No observer: every tile, in order
        inView.push(...[...slots].reverse());
        next();
        return;
      }
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const i = inView.indexOf(entry.target);
            if (entry.isIntersecting) {
              if (i === -1) inView.push(entry.target);
            } else if (i !== -1) {
              inView.splice(i, 1);
            }
          }
          next();
        },
        { root: root ?? null, rootMargin: "200px" },
      );
      for (const slot of slots) observer.observe(slot);
    },
    stop() {
      stopped = true;
      observer?.disconnect();
      inView.length = 0;
    },
  };
}

/** A tile's sheet: the thumbnail slot, sized to the page's proportions. */
function sheet(aspect, key, blank) {
  const slot = document.createElement("div");
  slot.className = `pages-dialog__sheet${blank ? " pages-dialog__sheet--blank" : ""}`;
  slot.style.width = `${THUMB_WIDTH}px`;
  slot.style.height = `${Math.round(THUMB_WIDTH * aspect)}px`;
  if (key) slot.dataset.thumb = key;
  return slot;
}

/**
 * Tiles with selection: a click selects one (ctrl/cmd adds, shift a range),
 * a tap on touch toggles, so several pages can be chosen on a phone. A click on
 * a tile's checkbox always toggles that page and leaves the others as they are.
 * A double click (or double tap) beside the checkbox calls onOpen(key).
 */
function selectableGrid(
  items,
  { initial = [], onChange, onOpen = null, checkboxes = false, toggle = checkboxes },
) {
  const grid = document.createElement("div");
  grid.className = "pages-dialog__grid";
  const selected = new Set();
  const tiles = new Map();
  let keys = [];
  let anchor = null;
  let lastTap = null;
  const refresh = () => {
    for (const [key, tile] of tiles) {
      const on = selected.has(key);
      tile.classList.toggle("pages-dialog__tile--selected", on);
      tile.setAttribute("aria-pressed", on ? "true" : "false");
      const box = tile.querySelector("input[type=checkbox]");
      if (box) box.checked = on;
    }
    onChange?.([...selected]);
  };
  const range = (a, b) => {
    const [x, y] = [keys.indexOf(a), keys.indexOf(b)].sort((m, n) => m - n);
    return keys.slice(x, y + 1);
  };
  const onCheckbox = (e) => Boolean(e.target.closest?.(".pages-dialog__check"));
  const onClick = (e, key) => {
    const touch = e.pointerType === "touch";
    if (onOpen && touch && !onCheckbox(e)) {
      const now = Date.now();
      if (lastTap?.key === key && now - lastTap.at < DOUBLE_TAP_MS) {
        onOpen(key);
        return;
      }
      lastTap = { key, at: now };
    }
    if (e.shiftKey && anchor) {
      for (const k of range(anchor, key)) selected.add(k);
    } else if (e.ctrlKey || e.metaKey || touch || toggle || onCheckbox(e)) {
      if (selected.has(key)) selected.delete(key);
      else selected.add(key);
      anchor = key;
    } else {
      selected.clear();
      selected.add(key);
      anchor = key;
    }
    refresh();
  };
  const tileOf = (item) => {
    // Not a <button>: Firefox gives a press on a checkbox inside one to the button
    const tile = document.createElement("div");
    tile.tabIndex = 0;
    tile.setAttribute("role", "button");
    tile.className = "pages-dialog__tile";
    tile.dataset.key = item.key;
    tile.appendChild(item.sheet);
    const label = document.createElement("span");
    label.className = "pages-dialog__label";
    if (checkboxes) {
      // The area around the box belongs to it: a near miss must not drop the selection
      const check = document.createElement("span");
      check.className = "pages-dialog__check";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.tabIndex = -1;
      box.setAttribute("aria-hidden", "true"); // the tile says whether it is pressed
      check.appendChild(box);
      label.appendChild(check);
    }
    label.appendChild(document.createTextNode(item.label));
    tile.appendChild(label);
    tile.addEventListener("click", (e) => onClick(e, item.key));
    tile.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (!e.repeat) onClick(e, item.key);
    });
    if (onOpen) {
      tile.addEventListener("dblclick", (e) => {
        if (!onCheckbox(e) && !e.ctrlKey && !e.metaKey && !e.shiftKey) onOpen(item.key);
      });
    }
    return tile;
  };
  /** Show these items, with those of `selection` that are among them selected. */
  const setItems = (next, selection) => {
    keys = next.map((i) => i.key);
    const keep = [...selection].filter((k) => keys.includes(k));
    selected.clear();
    for (const k of keep) selected.add(k);
    if (!keys.includes(anchor)) anchor = keep.at(-1) ?? null;
    tiles.clear();
    for (const item of next) tiles.set(item.key, tileOf(item));
    grid.replaceChildren(...tiles.values());
    refresh();
  };
  setItems(items, initial);
  return {
    grid,
    tiles,
    selected: () => keys.filter((k) => selected.has(k)),
    setItems,
    deselect(ids) {
      for (const k of ids) selected.delete(k);
      refresh();
    },
    setAll(on) {
      selected.clear();
      if (on) for (const k of keys) selected.add(k);
      refresh();
    },
  };
}

/** The target choice: start, end, or after a page (DESIGN §5.1). */
function targetPicker(pages, initialAfter) {
  const wrap = document.createElement("label");
  wrap.className = "pages-dialog__target";
  wrap.append(document.createTextNode(`${t("canvas.pages.targetLabel")} `));
  const select = document.createElement("select");
  select.className = "pages-dialog__target-select";
  const add = (value, label) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  };
  const setPages = (list, chosen) => {
    select.replaceChildren();
    add("start", t("canvas.pages.targetStart"));
    list.forEach((page, i) => {
      add(`after:${page.id}`, t("canvas.pages.targetAfter", { n: i + 1 }));
    });
    add("end", t("canvas.pages.targetEnd"));
    select.value = chosen;
  };
  setPages(pages, initialAfter ? `after:${initialAfter}` : "end");
  wrap.appendChild(select);
  const value = () => {
    if (select.value === "start" || select.value === "end") return select.value;
    return { after: select.value.slice("after:".length) };
  };
  return {
    el: wrap,
    select,
    value,
    setPages,
    setAfter: (id) => (select.value = `after:${id}`),
  };
}

/**
 * The blank page dialog (§6): size and orientation, proposed from the page
 * next to the target.
 * @param {{size: string, orientation: string}} proposed
 * @returns {Promise<{size: string, orientation: string}|null>}
 */
export function chooseBlankFormat(proposed) {
  const format = normalizeFormat(proposed);
  const body = document.createElement("div");
  body.className = "pages-dialog__form";
  body.innerHTML = `
    <label>${escapeHtml(t("canvas.pages.size"))}
      <select data-field="size">
        <option value="a4">${escapeHtml(t("canvas.pages.sizeA4"))}</option>
        <option value="letter">${escapeHtml(t("canvas.pages.sizeLetter"))}</option>
      </select>
    </label>
    <label>${escapeHtml(t("canvas.pages.orientation"))}
      <select data-field="orientation">
        <option value="portrait">${escapeHtml(t("canvas.pages.portrait"))}</option>
        <option value="landscape">${escapeHtml(t("canvas.pages.landscape"))}</option>
      </select>
    </label>`;
  body.querySelector('[data-field="size"]').value = format.size;
  body.querySelector('[data-field="orientation"]').value = format.orientation;
  return new Promise((resolve) => {
    openDialog({
      title: t("canvas.pages.blankTitle"),
      body,
      onClose: resolve,
      buttons: [
        { label: t("common.cancel"), action: (close) => close(null) },
        {
          id: "insert",
          label: t("canvas.pages.insert"),
          className: "btn-primary",
          action: (close) =>
            close(
              normalizeFormat({
                size: body.querySelector('[data-field="size"]').value,
                orientation: body.querySelector('[data-field="orientation"]').value,
              }),
            ),
        },
      ],
    });
  });
}

/**
 * Choose pages of a PDF to add (§5.2): all selected by default, all / none,
 * range select with shift, and where they go.
 * @param {import('pdfjs-dist').PDFDocumentProxy} doc - the picked file, opened
 * @param {object[]} notePages - the note's pages, for the target
 * @param {"start"|"end"|{after: string}} target - proposed
 * @returns {Promise<{selection: number[], target: object|string}|null>}
 */
export async function choosePdfPages(doc, notePages, target) {
  const items = [];
  // Page 1's proportions for every tile, so the dialog opens at once (a page
  // read is a round trip to the PDF worker: 400 of them were a wait on a
  // phone); each tile takes its own when its page is read for the thumbnail
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  const aspect = first.height / first.width;
  for (let i = 1; i <= doc.numPages; i++) {
    items.push({
      key: String(i),
      label: t("canvas.pages.pageLabel", { n: i }),
      sheet: sheet(aspect, String(i), false),
    });
  }
  const thumbs = lazyThumbnails(async (key, slot) => {
    const page = await doc.getPage(Number(key));
    const viewport = page.getViewport({ scale: 1 });
    slot.style.height = `${Math.round((THUMB_WIDTH * viewport.height) / viewport.width)}px`;
    return renderThumbnail(page, THUMB_WIDTH);
  });
  const body = document.createElement("div");
  const bar = document.createElement("div");
  bar.className = "pages-dialog__bar";
  const picker = targetPicker(notePages, typeof target === "object" ? target.after : null);
  if (target === "start") picker.select.value = "start";
  let addButton = null;
  const grid = selectableGrid(items, {
    initial: items.map((i) => i.key),
    checkboxes: true,
    onChange: (keys) => {
      if (addButton) addButton.disabled = keys.length === 0;
    },
  });
  const all = document.createElement("button");
  all.className = "btn-secondary";
  all.textContent = t("canvas.pages.selectAll");
  all.addEventListener("click", () => grid.setAll(true));
  const none = document.createElement("button");
  none.className = "btn-secondary";
  none.textContent = t("canvas.pages.selectNone");
  none.addEventListener("click", () => grid.setAll(false));
  bar.append(all, none, picker.el);
  body.append(grid.grid);
  for (const item of items) thumbs.watch(item.sheet);
  return new Promise((resolve) => {
    const { footer, overlay } = openDialog({
      title: t("canvas.pages.selectTitle"),
      body,
      toolbar: bar,
      wide: true,
      onClose: (value) => {
        thumbs.stop();
        resolve(value);
      },
      buttons: [
        { label: t("common.cancel"), action: (close) => close(null) },
        {
          id: "add",
          label: t("canvas.pages.add"),
          className: "btn-primary",
          action: (close) => {
            const selection = grid.selected().map(Number);
            if (selection.length > 0) close({ selection, target: picker.value() });
          },
        },
      ],
    });
    addButton = footer.querySelector('[data-action="add"]');
    thumbs.start(overlay.querySelector(".pages-dialog__body"));
  });
}

/**
 * The Pages dialog (§5.1): the note's pages in document order, numbered by
 * position; delete the selection, add pages from a PDF or a blank page at a
 * target, go to a page with a double click. It stays open over its own
 * operations and shows their result; it closes with a message when another
 * device changes the page list meanwhile (§4.3, closePageDialog).
 * @param {object} nc - the NoteCanvas
 * @param {string|null} focusId - the page in view: selected, scrolled to
 * @returns {{close: () => void}}
 */
export function openPagesDialog(nc, focusId) {
  let pages = nc.pagesInOrder();
  // A page's sheet, with its thumbnail, is kept while the page shows the same
  let sheets = new Map();
  const thumbs = lazyThumbnails(async (id) => {
    const page = pages.find((p) => p.id === id);
    if (!page?.fileId) return null;
    return renderThumbnail(await loadPdfPage(page.fileId, page.pageIndex), THUMB_WIDTH);
  });
  /** The grid's items for `pages`; new sheets are watched for their thumbnail. */
  const itemsOfPages = () => {
    const next = new Map();
    const items = pages.map((page, i) => {
      const shows = page.blank ? "blank" : `${page.fileId}:${page.pageIndex}`;
      let entry = sheets.get(page.id);
      if (entry?.shows !== shows) {
        const key = page.blank ? null : page.id;
        entry = { shows, el: sheet(page.height / page.width, key, page.blank) };
        if (!page.blank) thumbs.watch(entry.el);
      }
      next.set(page.id, entry);
      return {
        key: page.id,
        label: page.blank
          ? `${i + 1} · ${t("canvas.pages.blankLabel")}`
          : t("canvas.pages.pageLabel", { n: i + 1 }),
        sheet: entry.el,
      };
    });
    sheets = next;
    return items;
  };
  const body = document.createElement("div");
  const bar = document.createElement("div");
  bar.className = "pages-dialog__bar";
  const picker = targetPicker(pages, focusId ?? pages.at(-1)?.id ?? null);
  const count = document.createElement("span");
  count.className = "pages-dialog__count";
  const toolButton = (label, className, action, id) => {
    const button = document.createElement("button");
    button.className = className;
    if (id) button.dataset.action = id;
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
  };
  let handle = null;
  let busy = false; // an operation of this dialog runs: no second one
  // One row, wrapping to two on a narrow screen: insert empty, insert from,
  // the target, then the selection count and delete
  const blankButton = toolButton(t("canvas.pages.addBlank"), "btn-secondary", () =>
    run(() => nc.insertBlankPageWithDialog(picker.value())),
  );
  const pdfButton = toolButton(t("canvas.pages.addFromPdf"), "btn-secondary", () =>
    run(() => nc.addPdfPagesFromPicker(picker.value())),
  );
  const deleteButton = toolButton(
    t("canvas.pages.deleteSelected"),
    "btn-danger",
    () =>
      run(async () => {
        // A page kept as blank is no longer selected: a second press would ask for it again
        const ids = grid.selected();
        if (await nc.deletePages(ids)) grid.deselect(ids);
      }),
    "delete",
  );
  const updateBar = (selectedCount) => {
    count.textContent = t("canvas.pages.selectionCount", { count: selectedCount });
    blankButton.disabled = busy;
    pdfButton.disabled = busy;
    deleteButton.disabled = busy || selectedCount === 0;
  };
  const grid = selectableGrid(itemsOfPages(), {
    initial: focusId ? [focusId] : [],
    checkboxes: true,
    toggle: false, // a click beside the checkbox selects that page only
    onChange: (keys) => {
      updateBar(keys.length);
      if (keys.length > 0) picker.setAfter(keys.at(-1));
    },
    onOpen: (id) => {
      handle.close(null);
      nc.goToPage(id);
    },
  });
  const note = document.createElement("p");
  note.className = "pages-dialog__note";
  note.textContent = t("canvas.pages.helpDeleted");
  body.append(grid.grid, note);
  bar.append(blankButton, pdfButton, picker.el, count, deleteButton);

  /** The target after a change: the same, or the next page before one that went. */
  const targetNow = (before) => {
    const chosen = picker.select.value;
    if (!chosen.startsWith("after:")) return chosen;
    const now = new Set(pages.map((p) => p.id));
    for (let i = before.findIndex((p) => `after:${p.id}` === chosen); i >= 0; i--) {
      if (now.has(before[i].id)) return `after:${before[i].id}`;
    }
    return "start";
  };
  /** Show the note's pages as they are now, where the user is. */
  const refresh = () => {
    if (!openDialogs.includes(handle)) return;
    const before = pages;
    pages = nc.noteData && !nc.readOnly ? nc.pagesInOrder() : [];
    if (pages.length === 0) {
      handle.close(null); // nothing left to show
      return;
    }
    const target = targetNow(before);
    const scroller = handle.overlay.querySelector(".pages-dialog__body");
    const { scrollTop } = scroller;
    grid.setItems(itemsOfPages(), grid.selected());
    picker.setPages(pages, target);
    scroller.scrollTop = scrollTop;
    const known = new Set(before.map((p) => p.id));
    const added = pages.find((p) => !known.has(p.id));
    if (added) grid.tiles.get(added.id)?.scrollIntoView?.({ block: "nearest" });
  };
  const run = async (operation) => {
    if (busy) return;
    busy = true;
    updateBar(grid.selected().length);
    try {
      await operation();
    } finally {
      busy = false;
      updateBar(grid.selected().length);
      refresh();
    }
  };

  handle = openDialog({
    title: t("canvas.pages.dialogTitle"),
    body,
    toolbar: bar,
    wide: true,
    base: true,
    onClose: () => {
      thumbs.stop();
      pagesDialog = null;
    },
  });
  pagesDialog = { element: handle.overlay.querySelector(".pages-dialog"), refresh };
  grid.tiles.get(focusId)?.scrollIntoView?.({ block: "center" });
  thumbs.start(handle.overlay.querySelector(".pages-dialog__body"));
  return { close: () => handle.close(null) };
}
