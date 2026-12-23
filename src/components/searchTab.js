/**
 * The search tab of the overview. Results show as they are found, below an
 * indicator that says what the search is doing (documentation/search_design.md).
 *
 * The search outlives the tab's DOM, which is rebuilt each time the tab opens:
 * its state is kept here, and the open tab (`view`) shows it.
 */

import { t } from "../i18n/index.js";
import { navigateTo } from "../modules/router.js";
import { searchNotes } from "../modules/search/searchNotes.js";
import { escapeHtml } from "../utils/escapeHtml.js";
import { focusSoon } from "../utils/focusSoon.js";
import { formatDate } from "../utils/formatDate.js";
import { showLoadingIndicator } from "./loadingIndicator.js";

const NO_SEARCH = { query: "", results: [], running: null, complete: true, failed: false };

let search = { ...NO_SEARCH };
let view = null; // { root, status, list } of the open tab

/** Stop the running search. What it found stays, marked as incomplete. */
function stopSearch() {
  if (!search.running) return;
  search.running.abort();
  search.running = null;
  search.complete = false;
}

// Leaving the overview (a result was opened): nobody is waiting for the rest
window.addEventListener("navigate", (event) => {
  if (event.detail?.mode !== "overview") stopSearch();
});

async function startSearch(query) {
  stopSearch();
  const running = new AbortController();
  const current = { ...NO_SEARCH, query, results: [], running, complete: false };
  search = current;
  showSearch();

  // Once stopped or replaced, a search reports nothing any more
  const isCurrent = () => search === current && current.running === running;
  try {
    const { complete } = await searchNotes(query, {
      signal: running.signal,
      onResult: (result) => {
        if (!isCurrent()) return;
        if (!current.results.includes(result)) current.results.push(result);
        showResult(result);
      },
      onProgress: (progress) => {
        if (!isCurrent()) return;
        const label = view?.status.querySelector(".nb-loader__label");
        if (label) label.textContent = t("overview.search.readingPdf", progress);
      },
    });
    if (!isCurrent()) return;
    current.complete = complete;
  } catch (error) {
    if (!isCurrent()) return;
    console.error("Search error:", error);
    current.failed = true;
    current.complete = true;
  }
  current.running = null;
  showStatus();
}

function showSearch() {
  if (!view) return;
  view.root.style.display = search.query ? "block" : "none";
  view.list.replaceChildren();
  for (const result of search.results) showResult(result);
  showStatus();
}

/** The line above the results: the indicator, or what there is to say at the end. */
function showStatus() {
  if (!view) return;
  if (search.running) {
    showLoadingIndicator(view.status, { label: t("overview.search.searching"), block: true });
  } else if (search.failed) {
    view.status.innerHTML = '<div class="search-error">Error performing search</div>';
  } else if (search.results.length === 0) {
    view.status.innerHTML = `<div class="search-status">${t("overview.search.noResults")}</div>`;
  } else {
    view.status.replaceChildren();
  }
}

/** Add a result at the end of the list, or update the one already there. */
function showResult(result) {
  if (!view) return;
  const { note } = result;
  let item = [...view.list.children].find((child) => child.dataset.noteId === note.id);
  if (!item) {
    item = document.createElement("div");
    item.className = "search-result-item";
    item.dataset.noteId = note.id;
    item.innerHTML = `
      <div class="search-result-title">${escapeHtml(note.title || t("common.untitled"))}</div>
      <div class="search-result-meta">
        <span>${formatDate(note.modified)}</span>
        <span class="search-result-sources"></span>
      </div>`;
    const { query } = search;
    item.addEventListener("click", () => {
      sessionStorage.setItem("noteberg_search_query", query);
      navigateTo("notebook", { noteId: note.id, searchQuery: query });
    });
    view.list.appendChild(item);
  }
  const badge = (shown, title, text) => (shown ? `<span title="${title}">${text}</span>` : "");
  item.querySelector(".search-result-sources").innerHTML =
    badge(result.contentMatch, t("overview.search.foundInText"), "T") +
    badge(result.recognitionMatch, t("overview.search.foundInHandwriting"), "✍") +
    badge(result.pdfMatch, t("overview.search.foundInPdf"), "PDF");
}

/** Render the tab, showing the last search, or the one still running. */
export function renderSearchTab(container) {
  const closeIcon = `<svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;

  container.innerHTML = `
    <div class="overview-search">
      <div class="overview-search-row">
        <div class="overview-search-field">
          <input type="text" id="search-input" class="overview-search-input" placeholder="${t("overview.search.placeholder")}">
          <button id="search-clear-btn" class="overview-search-clear" type="button" title="${t("overview.search.clearTitle")}">
            ${closeIcon}
          </button>
        </div>
        <button id="search-btn" class="btn-primary">${t("overview.search.button")}</button>
      </div>
      <div id="search-results" class="overview-search-results">
        <div class="search-progress"></div>
        <div class="search-result-list"></div>
      </div>
    </div>
  `;
  view = {
    root: container.querySelector("#search-results"),
    status: container.querySelector(".search-progress"),
    list: container.querySelector(".search-result-list"),
  };

  const input = container.querySelector("#search-input");
  const clearBtn = container.querySelector("#search-clear-btn");
  const updateClearBtn = () => {
    clearBtn.style.display = input.value.length > 0 ? "flex" : "none";
  };
  const reset = () => {
    stopSearch();
    search = { ...NO_SEARCH };
    showSearch();
    updateClearBtn();
  };
  const submit = () => {
    const query = input.value.trim();
    if (query) startSearch(query);
    else reset();
  };

  container.querySelector("#search-btn").addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") submit();
  });
  input.addEventListener("input", updateClearBtn);
  clearBtn.addEventListener("click", () => {
    input.value = "";
    reset();
    input.focus();
  });

  input.value = search.query;
  updateClearBtn();
  // Stopped halfway: look for the rest. What was read is stored, so this is quick
  if (search.query && !search.running && !search.complete) startSearch(search.query);
  else showSearch();

  // Focus the search field when the tab activates so the user can type
  // immediately; ENTER then runs the search (harmless action).
  focusSoon(input, { within: container });
}
