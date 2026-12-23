import { describeSyncProgress, onSyncProgress } from "../modules/syncProgress.js";

/**
 * The line a settings section shows while a sync runs: the footer's spinner, then
 * what the sync is doing. The spinner element stays when the text changes, so its
 * turning does not restart at every update. A result line written with
 * `textContent` replaces all of it.
 *
 * @param {HTMLElement} element
 * @param {string} text
 */
export function renderSyncProgressLine(element, text) {
  let spinner = element.querySelector(":scope > .sync-spinner");
  if (!spinner) {
    element.textContent = "";
    spinner = document.createElement("span");
    spinner.className = "sync-spinner";
    spinner.setAttribute("aria-hidden", "true");
    spinner.textContent = "↻";
    element.append(spinner, document.createTextNode(""));
  }
  element.lastChild.textContent = ` ${text}`;
}

/**
 * Execute a manual sync triggered from a settings section: disable the button,
 * stream phase progress via `renderSyncProgressLine`, and format skipped /
 * completed / failed outcomes into `statusEl`.
 */
export async function runManualSync({
  button,
  statusEl,
  performSync,
  t,
  labels,
  formatComplete,
  busyButtonText = null,
  idleButtonText = null,
}) {
  if (!button) return;
  button.disabled = true;
  if (busyButtonText !== null) button.textContent = busyButtonText;
  if (statusEl) {
    renderSyncProgressLine(statusEl, labels.syncing);
    statusEl.style.color = "var(--color-text)";
  }
  const stopProgress = onSyncProgress((progress) => {
    const line = describeSyncProgress(progress, t);
    if (line && statusEl) renderSyncProgressLine(statusEl, line);
  });
  try {
    const result = await performSync();
    if (!statusEl) return;
    if (!result) {
      statusEl.textContent = labels.skipped;
      statusEl.style.color = "var(--nb-status-warning)";
      return;
    }
    const { text, color } = formatComplete(result);
    statusEl.textContent = text;
    statusEl.style.color = color;
  } catch (error) {
    if (statusEl) {
      statusEl.textContent = labels.failed(error);
      statusEl.style.color = "var(--nb-status-error)";
    }
  } finally {
    stopProgress();
    button.disabled = false;
    if (idleButtonText !== null) button.textContent = idleButtonText;
  }
}
