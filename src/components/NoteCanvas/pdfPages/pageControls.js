/**
 * The floating page button and its menu (pdf_pages_design.md §5.1). One button,
 * for the page in view; it never covers another control and hides while
 * something else owns that area. Placement: pageButtonPlacement.js.
 */

import { t } from "../../../i18n/index.js";
import { getIcon } from "../../../utils/icons.js";
import { pageButtonPosition, pageInView } from "./pageButtonPlacement.js";

/** The canvas's own floating controls the button stays clear of (§5.1). */
const RESERVED_SELECTORS = [
  ".note-navigator__toggle-btn",
  ".note-navigator",
  ".sound-dialog__trigger-btn",
  ".note-canvas__fullscreen-exit--visible",
  ".note-canvas__share-ended",
];
/** How long measured rectangles are trusted (they change on resize and show/hide only). */
const RESERVED_TTL_MS = 1000;

/** The other controls' rectangles, relative to the scroller container. */
function measureReserved(nc, container) {
  const now = Date.now();
  if (nc._pageButtonReserved && now - nc._pageButtonReserved.at < RESERVED_TTL_MS) {
    return nc._pageButtonReserved.rects;
  }
  const origin = container.getBoundingClientRect();
  const rects = [];
  for (const el of container.querySelectorAll(RESERVED_SELECTORS.join(","))) {
    if (el === nc._pdfControlsEl || el.contains(nc._pdfControlsEl)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    rects.push({
      left: r.left - origin.left,
      top: r.top - origin.top,
      right: r.right - origin.left,
      bottom: r.bottom - origin.top,
    });
  }
  nc._pageButtonReserved = { at: now, rects };
  return rects;
}

/** Forget measured rectangles (the viewport resized, a control appeared). */
export function invalidateReserved(nc) {
  nc._pageButtonReserved = null;
}

const RESERVED = RESERVED_SELECTORS.join(",");
const isReserved = (node) =>
  node instanceof Element && (node.matches(RESERVED) || Boolean(node.querySelector(RESERVED)));

/**
 * Place the button again whenever another control appears, goes, changes (the
 * navigator opens, a recording starts, fullscreen) or the window resizes:
 * those do not scroll, so the scroll frame would not move it. Once per frame.
 */
function watchReserved(nc, container) {
  stopPageButton(nc);
  let pending = false;
  const refresh = () => {
    if (pending) return;
    pending = true;
    const run = () => {
      pending = false;
      if (!nc._pdfControlsEl) return;
      invalidateReserved(nc);
      updatePageButton(nc);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  };
  const observer =
    typeof MutationObserver === "function"
      ? new MutationObserver((mutations) => {
          for (const m of mutations) {
            if (m.target === nc._pdfControlsEl || nc._pdfControlsEl?.contains(m.target)) continue;
            if (
              (m.type === "attributes" && isReserved(m.target)) ||
              [...m.addedNodes, ...m.removedNodes].some(isReserved)
            ) {
              refresh();
              return;
            }
          }
        })
      : null;
  observer?.observe(container, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "hidden"],
  });
  window.addEventListener("resize", refresh);
  nc._pageButtonWatch = () => {
    observer?.disconnect();
    window.removeEventListener("resize", refresh);
  };
}

/** Stop placing the button on other controls' changes (it goes, or the note closes). */
export function stopPageButton(nc) {
  nc._pageButtonWatch?.();
  nc._pageButtonWatch = null;
}

/** Something else owns the button's area now (§5.1). */
function somethingElseShown(nc) {
  if (nc.selectedMediaId) return true;
  if (nc.renderer?.selectedStrokeIndices?.size > 0) return true;
  if (nc.textEditorLayer?._active && !nc.textEditorLayer._active.implicit) return true;
  if (document.querySelector(".context-floating-menu, #pdf-options-menu")) return true;
  return false;
}

/** Create the button when the note has pages and may be edited. */
export function renderPageButton(nc) {
  const existing =
    nc._pdfControlsEl || nc.containerElement?.querySelector(".note-canvas__pdf-controls");
  existing?.remove();
  nc._pdfControlsEl = null;
  stopPageButton(nc);
  if (nc.readOnly || nc.pagesInOrder().length === 0) return;
  const container = nc.containerElement?.querySelector(".note-canvas__scroller-container");
  if (!container) return;

  const controls = document.createElement("div");
  controls.className = "note-canvas__pdf-controls";
  const button = document.createElement("button");
  button.className = "note-canvas__pdf-btn";
  button.title = t("canvas.pages.buttonTitle");
  button.setAttribute("aria-label", t("canvas.pages.buttonTitle"));
  button.innerHTML = getIcon("pdf", 20);
  button.onclick = (e) => {
    e.stopPropagation();
    const rect = button.getBoundingClientRect();
    showPageMenu(nc, nc._pageButtonPage, rect.right, rect.bottom);
  };
  controls.appendChild(button);
  container.appendChild(controls);
  nc._pdfControlsEl = controls;
  invalidateReserved(nc);
  watchReserved(nc, container);
  updatePageButton(nc);
}

/**
 * The note's pages in order, for the button: worked out again only when the
 * media list changed (MediaManager counts its changes), not every frame.
 */
function pagesForButton(nc) {
  const media = nc.mediaManager;
  const items = media?.getItems?.();
  const cached = nc._pageButtonPages;
  if (media && cached && cached.items === items && cached.version === media.version) {
    return cached.pages;
  }
  const pages = nc.pagesInOrder();
  if (media) nc._pageButtonPages = { items, version: media.version, pages };
  return pages;
}

/** Place the button for the page in view (the scroll RAF calls this). */
export function updatePageButton(nc, frame = null) {
  const controls = nc._pdfControlsEl;
  if (!controls) return;
  const pages = pagesForButton(nc);
  const f = frame || nc._getFrameContext();
  const zoom = f.zoom || 1;
  const page = pageInView(pages, f.scrollTop / zoom, f.viewportHeight / zoom);
  nc._pageButtonPage = page;
  const container = controls.parentElement;
  const pos =
    page && !somethingElseShown(nc)
      ? pageButtonPosition(
          page,
          {
            scrollLeft: f.scrollLeft,
            scrollTop: f.scrollTop,
            zoom,
            offsetX: f.offsetX,
            width: f.viewportWidth,
            height: f.viewportHeight,
          },
          measureReserved(nc, container),
        )
      : null;
  controls.hidden = !pos;
  if (pos) {
    controls.style.left = `${pos.left}px`;
    controls.style.top = `${pos.top}px`;
  }
}

/** Closes the page menu that is open, or null. */
let closeOpenMenu = null;

/** Close the page menu if it is open (the note closes). */
export function closePageMenu() {
  closeOpenMenu?.();
}

/**
 * The menu for the page in view (§5.1): delete it, insert a blank page or
 * pages from a PDF after it, the Pages dialog, delete the PDF.
 */
export function showPageMenu(nc, page, x, y) {
  if (nc.readOnly) return;
  closePageMenu();
  document.getElementById("pdf-options-menu")?.remove();
  const menu = document.createElement("div");
  menu.id = "pdf-options-menu";
  menu.className =
    "note-canvas-toolbar__options-dialog note-canvas-toolbar__options-dialog--open page-menu";
  menu.setAttribute("role", "menu");
  menu.style.position = "fixed";
  menu.style.zIndex = "1000";
  // The options-dialog look without its toolbar placement
  menu.style.right = "auto";
  menu.style.bottom = "auto";
  menu.style.margin = "0";
  const hasFilePages = nc.pagesInOrder().some((p) => !p.blank);
  const entries = [
    page && { id: "delete-page", icon: "trash", label: t("canvas.pages.menuDeletePage") },
    page && { id: "insert-blank", icon: "plus", label: t("canvas.pages.menuInsertBlank") },
    page && { id: "add-pdf", icon: "pdf", label: t("canvas.pages.menuAddFromPdf") },
    { id: "pages", icon: "fileText", label: t("canvas.pages.menuPages") },
    hasFilePages && {
      id: "delete-pdf",
      icon: "trash",
      label: t("canvas.pdf.delete"),
      danger: true,
    },
  ].filter(Boolean);
  // The same classes as the note options menu: their selectors beat host-page
  // button styles (Nextcloud), a class of our own would not
  const list = document.createElement("div");
  list.className = "note-canvas-toolbar__options-content";
  let section = null;
  for (const entry of entries) {
    if (!section || entry.danger) {
      if (section) {
        const sep = document.createElement("div");
        sep.className = "note-canvas-toolbar__separator";
        list.appendChild(sep);
      }
      section = document.createElement("div");
      section.className = "note-canvas-toolbar__options-section";
      list.appendChild(section);
    }
    const button = document.createElement("button");
    button.className = entry.danger
      ? "note-canvas-toolbar__delete-btn page-menu__item"
      : "note-canvas-toolbar__option-btn page-menu__item";
    button.dataset.action = entry.id;
    button.setAttribute("role", "menuitem");
    button.innerHTML = `${getIcon(entry.icon, 16)} <span></span>`;
    button.querySelector("span").textContent = entry.label;
    section.appendChild(button);
  }
  menu.appendChild(list);
  document.body.appendChild(menu);
  // Inside the window: below the button, or above it when there is no room
  const { width, height } = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x - width, window.innerWidth - width - 8));
  const below = y + 6;
  const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, y - 46 - height);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (closeOpenMenu === close) closeOpenMenu = null;
    menu.remove();
    document.removeEventListener("pointerdown", onOutside);
    document.removeEventListener("keydown", onKey);
    // The note may have closed meanwhile: its button is gone with it
    if (nc._pdfControlsEl) updatePageButton(nc);
  };
  const onOutside = (e) => {
    if (!menu.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  closeOpenMenu = close;
  document.addEventListener("keydown", onKey);
  menu.addEventListener("click", (e) => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (!action) return;
    close();
    if (action === "delete-page") nc.deletePages([page.id]);
    else if (action === "insert-blank") nc.insertBlankPageWithDialog({ after: page.id });
    else if (action === "add-pdf") nc.addPdfPagesFromPicker({ after: page.id });
    else if (action === "pages") nc.openPagesDialog(page?.id ?? null);
    else if (action === "delete-pdf") nc.deletePdf();
  });
  // After the press that opened it; not at all if it closed first
  setTimeout(() => {
    if (!closed) document.addEventListener("pointerdown", onOutside);
  }, 0);
}
