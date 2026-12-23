/**
 * Warning strip under the toolbar for storage problems (native builds only).
 *
 * Two cases, in this order of precedence:
 * - **Write failure** (sticky): a write to IndexedDB was refused by storage
 *   (disk full, quota, engine error). It has no dismiss button and stays until
 *   every store that failed has accepted a write again (storageHealth.js), so a
 *   note that is not being saved cannot look saved.
 * - **Low space** (dismissable): free space checked at startup is below
 *   LOW_SPACE_BYTES. A heads-up before writes start failing.
 */

import { t } from "../i18n/index.js";
import {
  getStorageSpace,
  getWriteProblem,
  STORAGE_HEALTH_EVENT,
} from "../modules/storage_health/storageHealth.js";

let strip = null;
let lowSpaceShown = false;

/**
 * Mount the strip and start listening. Safe to call once at startup.
 * @param {{diskFree?: () => Promise<number|null>}} [deps] - native free disk space
 */
export function initStorageWarning(deps = {}) {
  window.addEventListener(STORAGE_HEALTH_EVENT, render);
  render();
  checkLowSpace(deps);
}

async function checkLowSpace(deps) {
  const space = await getStorageSpace(deps);
  if (!space.low) return;
  lowSpaceShown = true;
  render();
}

function ensureStrip() {
  if (strip?.isConnected) return strip;
  const app = document.getElementById("app");
  const toolbar = document.getElementById("toolbar");
  if (!app) return null;
  strip = document.createElement("div");
  strip.className = "storage-warning";
  strip.setAttribute("role", "alert");
  strip.hidden = true;
  if (toolbar?.parentNode === app) toolbar.after(strip);
  else app.prepend(strip);
  return strip;
}

function render() {
  const el = ensureStrip();
  if (!el) return;
  const problem = getWriteProblem();

  if (problem) {
    el.className = "storage-warning storage-warning--error";
    el.replaceChildren(
      text(
        problem.kind === "quota"
          ? t("storageWarning.writeFailedFull")
          : t("storageWarning.writeFailedError"),
      ),
    );
    el.hidden = false;
    return;
  }

  if (lowSpaceShown) {
    el.className = "storage-warning storage-warning--warning";
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "storage-warning__dismiss";
    dismiss.textContent = t("storageWarning.dismiss");
    dismiss.addEventListener("click", () => {
      lowSpaceShown = false;
      render();
    });
    el.replaceChildren(text(t("storageWarning.lowSpace")), dismiss);
    el.hidden = false;
    return;
  }

  el.hidden = true;
  el.replaceChildren();
}

function text(message) {
  const span = document.createElement("span");
  span.className = "storage-warning__text";
  span.textContent = message;
  return span;
}

/** Test hook. */
export function _resetStorageWarning() {
  strip?.remove();
  strip = null;
  lowSpaceShown = false;
  window.removeEventListener(STORAGE_HEALTH_EVENT, render);
}
