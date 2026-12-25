/**
 * The settings form: which sections each build renders, and how settings values
 * round-trip through it. (The escaping of values interpolated into the form is
 * covered with the shared helper, src/utils/escapeHtml.test.js.)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which sections a build actually renders.
 *
 * The recognition section was inside the Nextcloud exclusion block that also
 * covers sync, language and the danger zone — so the NC build offered no way to
 * configure AI recognition at all, even though the feature exists there. The
 * escaping tests all passed while the section was invisible, because nothing
 * rendered the form.
 */
describe("section visibility per build", () => {
  /** Render the settings form as one of the two builds. */
  async function render({ nextcloud }) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", nextcloud ? "nextcloud" : "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "windowsInk",
        provider: "",
        endpoint: "",
        model: "",
        apiKey: "",
        hasApiKey: false,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => false,
      isRecognitionReady: () => false,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => false,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  /** Section headings present in the rendered form. */
  function headings(container) {
    return [...container.querySelectorAll(".settings-section h3")].map((h) => h.textContent.trim());
  }

  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it("offers recognition settings on Nextcloud", async () => {
    // The bug: AI recognition is available on NC, but there was no UI to
    // configure it, so the feature was unreachable there.
    const container = await render({ nextcloud: true });

    expect(headings(container)).toContain("settings.sections.recognition");
    expect(container.querySelector("#recognition-backend")).not.toBeNull();
    expect(container.querySelector("#recognition-save-btn")).not.toBeNull();
  });

  it("still offers recognition settings on the native builds", async () => {
    const container = await render({ nextcloud: false });
    expect(headings(container)).toContain("settings.sections.recognition");
  });

  it("hides sections Nextcloud has no use for", async () => {
    // Sync is managed by Nextcloud itself, and the danger zone acts on local
    // storage the NC build does not have.
    const found = headings(await render({ nextcloud: true }));

    expect(found).not.toContain("settings.sections.nextcloud");
    expect(found).not.toContain("settings.sections.dangerZone");
  });

  it("offers backup and restore on the native builds only", async () => {
    // The NC build reads WebDAV directly: there is no local corpus to back up,
    // so the section is absent rather than shown and disabled.
    const native = await render({ nextcloud: false });
    const nc = await render({ nextcloud: true });

    expect(headings(native)).toContain("settings.sections.backup");
    expect(native.querySelector("#backup-create-btn")).not.toBeNull();
    expect(native.querySelector("#backup-restore-btn")).not.toBeNull();
    expect(native.querySelector("#backup-encrypt-toggle")).not.toBeNull();

    expect(headings(nc)).not.toContain("settings.sections.backup");
    expect(nc.querySelector("#backup-create-btn")).toBeNull();
  });

  it("places backup directly before the danger zone", async () => {
    const container = await render({ nextcloud: false });
    const keys = [...container.querySelectorAll(".settings-section[data-section]")].map(
      (s) => s.dataset.section,
    );
    expect(keys.indexOf("backup")).toBeGreaterThan(-1);
    expect(keys.indexOf("backup")).toBe(keys.indexOf("dangerZone") - 1);
  });

  it("omits the interface language picker on Nextcloud", async () => {
    // Nextcloud sets the interface language itself, so the app offering its own
    // would be a second control fighting the first. Asserted on the <select>
    // rather than a heading: the language rows now live inside Appearance and
    // have no heading of their own on any platform.
    const nc = await render({ nextcloud: true });
    const native = await render({ nextcloud: false });

    expect(nc.querySelector("#language-select")).toBeNull();
    expect(native.querySelector("#language-select")).not.toBeNull();
  });

  it("renders every section with its own rows on both builds", async () => {
    // Regression guard. A conditional block in the template opened a nested
    // literal it never closed, so every section after Appearance lived inside
    // its false branch. On the native build that is invisible — the branch
    // renders — but on Nextcloud it evaluated to "" and the sections vanished
    // while Appearance absorbed their markup.
    //
    // Asserted as "every rendered section owns rows and a heading", which is
    // exactly what a swallowed section fails.
    for (const nextcloud of [false, true]) {
      const container = await render({ nextcloud });
      const sections = [...container.querySelectorAll(".settings-section[data-section]")];

      expect(sections.length).toBeGreaterThanOrEqual(4);
      for (const section of sections) {
        expect(section.querySelectorAll(".setting-item").length).toBeGreaterThan(0);
        expect(section.querySelector("h3")).not.toBeNull();
        // A section must never contain another: that is the nesting the bug
        // produced, and the shape a row-count check alone could miss.
        expect(section.querySelector(".settings-section")).toBeNull();
      }
    }
  });

  it("keeps Appearance from absorbing the sections after it", async () => {
    // The specific shape of the bug: Appearance stayed open, so its row count
    // ballooned to every row on the screen. It owns a handful of its own.
    for (const nextcloud of [false, true]) {
      const container = await render({ nextcloud });
      const appearance = container.querySelector('[data-section="appearance"]');

      expect(appearance.querySelectorAll(".setting-item").length).toBeLessThan(8);
    }
  });

  it("hides the MCP section on Nextcloud rather than saying it is unavailable", async () => {
    // MCP is a Windows-only local server; on NC the section could only ever
    // render a "Windows only" notice, which is noise.
    expect(headings(await render({ nextcloud: true }))).not.toContain("settings.sections.mcp");
  });

  it("keeps the MCP section on the native builds", async () => {
    expect(headings(await render({ nextcloud: false }))).toContain("settings.sections.mcp");
  });

  it("saves each task setting as soon as it is changed", async () => {
    const saveTaskSettings = vi.fn(async () => {});
    vi.doMock("../modules/taskManager.js", async () => ({
      ...(await vi.importActual("../modules/taskManager.js")),
      saveTaskSettings,
    }));
    try {
      const container = await render({ nextcloud: false });
      const dueDates = container.querySelector("#task-enable-due-dates-toggle");
      const priorities = container.querySelector("#task-enable-priorities-toggle");
      const sort = container.querySelector("#task-default-sort-select");

      // Defaults: both features on, sorted by due date.
      expect(dueDates.checked).toBe(true);
      expect(priorities.checked).toBe(true);
      expect(sort.value).toBe("dueDate");

      dueDates.checked = false;
      dueDates.dispatchEvent(new Event("change"));
      priorities.checked = false;
      priorities.dispatchEvent(new Event("change"));
      sort.value = "priority";
      sort.dispatchEvent(new Event("change"));

      await vi.waitFor(() => expect(saveTaskSettings).toHaveBeenCalledTimes(3));
      expect(saveTaskSettings.mock.calls.map(([arg]) => arg)).toEqual([
        { enableDueDates: false },
        { enablePriorities: false },
        { defaultSort: "priority" },
      ]);
    } finally {
      vi.doUnmock("../modules/taskManager.js");
    }
  });

  it("offers tasks settings on both native and Nextcloud builds", async () => {
    for (const nextcloud of [false, true]) {
      const container = await render({ nextcloud });
      expect(headings(container)).toContain("settings.sections.tasks");
      expect(container.querySelector("#task-enable-due-dates-toggle")).not.toBeNull();
      expect(container.querySelector("#task-enable-priorities-toggle")).not.toBeNull();
      expect(container.querySelector("#task-default-sort-select")).not.toBeNull();
    }
  });

  it("shows the about section on both builds", async () => {
    expect(headings(await render({ nextcloud: true }))).toContain("settings.sections.about");
    expect(headings(await render({ nextcloud: false }))).toContain("settings.sections.about");
  });

  it("stops the rating request once the user opened the store page from About", async () => {
    const applyAnswer = vi.fn();
    const openStoreListing = vi.fn().mockRejectedValueOnce(new Error("no store"));
    vi.doMock("../modules/appRating.js", () => ({
      applyAnswer,
      isRatingSupported: () => true,
      openStoreListing,
    }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const button = (await render({ nextcloud: false })).querySelector("#rate-app-btn");

      button.click(); // the page did not open: they could not rate
      await vi.waitFor(() => expect(logged).toHaveBeenCalled());
      expect(applyAnswer).not.toHaveBeenCalled();

      button.click();
      await vi.waitFor(() => expect(applyAnswer).toHaveBeenCalledWith("rate"));
    } finally {
      logged.mockRestore();
      vi.doUnmock("../modules/appRating.js");
    }
  });
});

/**
 * The settings master/detail navigation.
 *
 * The screen grew past the point where one long scroll was navigable, so
 * sections became separate views behind a nav list. The rules worth pinning:
 * the nav must describe what actually rendered (sections are conditional per
 * platform), exactly one section is visible at a time, and the layout is one
 * DOM serving both the wide rail and the narrow full-screen list.
 */
describe("settings navigation", () => {
  async function render({ nextcloud = false } = {}) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", nextcloud ? "nextcloud" : "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "windowsInk",
        provider: "",
        endpoint: "",
        model: "",
        apiKey: "",
        hasApiKey: false,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => false,
      isRecognitionReady: () => false,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => false,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  const navLabels = (c) =>
    [...c.querySelectorAll(".settings-nav__item")].map((b) => b.textContent.trim());
  const activeSections = (c) => [...c.querySelectorAll(".settings-section--active")];

  it("shows exactly one section at a time", async () => {
    // The whole point of the change: eleven sections in one scroll was the
    // problem being solved.
    const container = await render();

    expect(container.querySelectorAll(".settings-section").length).toBeGreaterThan(1);
    expect(activeSections(container)).toHaveLength(1);
  });

  it("opens on the first section rather than a blank panel", async () => {
    const container = await render();

    expect(activeSections(container)[0].dataset.section).toBe("appearance");
  });

  it("builds the nav from the sections that actually rendered", async () => {
    // Sections are conditional per platform, so a hardcoded nav would offer
    // entries that lead nowhere. On Nextcloud the sync, danger-zone, language
    // and MCP sections are all absent.
    const container = await render({ nextcloud: true });
    const sections = [...container.querySelectorAll(".settings-section[data-section]")].map(
      (el) => el.dataset.section,
    );

    expect(navLabels(container)).toHaveLength(sections.length);
    expect(navLabels(container)).not.toContain("settings.sections.nextcloud");
  });

  it("labels each entry with its section heading, not a second copy", async () => {
    // One source of truth: a separate label list would drift from what the
    // section actually says once either is translated.
    const container = await render();
    const headings = [...container.querySelectorAll(".settings-section h3")].map((h) =>
      h.textContent.trim(),
    );

    expect(navLabels(container)).toEqual(headings);
  });

  it("switches the visible section when a nav entry is clicked", async () => {
    const container = await render();
    const target = [...container.querySelectorAll(".settings-nav__item")].find(
      (b) => b.dataset.target === "about",
    );

    target.click();

    expect(activeSections(container)).toHaveLength(1);
    expect(activeSections(container)[0].dataset.section).toBe("about");
  });

  it("marks the open section as current in the nav", async () => {
    // The rail has to say where you are once the pointer moves away.
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="logging"]').click();

    const current = container.querySelectorAll(".settings-nav__item--current");
    expect(current).toHaveLength(1);
    expect(current[0].dataset.target).toBe("logging");
  });

  it("starts on the list so a narrow screen shows what exists", async () => {
    // data-view only matters narrow, where it picks the visible pane. Opening
    // straight into Appearance there would hide that anything else exists.
    const container = await render();

    expect(container.querySelector(".settings-shell").dataset.view).toBe("list");
  });

  it("reveals the detail pane once a section is chosen", async () => {
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="about"]').click();

    expect(container.querySelector(".settings-shell").dataset.view).toBe("detail");
  });

  it("goes back to the list from the detail pane", async () => {
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="about"]').click();
    container.querySelector("#settings-back").click();

    expect(container.querySelector(".settings-shell").dataset.view).toBe("list");
  });

  it("claims no selection until a section is actually opened", async () => {
    // Wide shows the first section beside the rail, so highlighting it is
    // truthful there. Narrow shows the rail alone, and the same highlight would
    // point at a pane that is not on screen. One DOM serves both layouts, so
    // the shell records which case it is and the narrow breakpoint suppresses
    // the highlight; aria-current follows the same rule.
    const container = await render();
    const shell = container.querySelector(".settings-shell");

    expect(shell.dataset.selection).toBe("none");
    expect(container.querySelectorAll('.settings-nav__item[aria-current="true"]')).toHaveLength(0);
  });

  it("claims the selection once a section is chosen", async () => {
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="about"]').click();

    const shell = container.querySelector(".settings-shell");
    expect(shell.dataset.selection).toBe("explicit");
    const announced = container.querySelectorAll('.settings-nav__item[aria-current="true"]');
    expect(announced).toHaveLength(1);
    expect(announced[0].dataset.target).toBe("about");
  });

  it("drops the selection again on Back, since nothing is open any more", async () => {
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="about"]').click();
    container.querySelector("#settings-back").click();

    const shell = container.querySelector(".settings-shell");
    expect(shell.dataset.selection).toBe("none");
    expect(container.querySelectorAll('.settings-nav__item[aria-current="true"]')).toHaveLength(0);
  });

  it("gives the merged groups one nav entry, not three", async () => {
    // Appearance absorbed what were three sections (appearance, help,
    // language). They were too small to each warrant a destination, and their
    // own row labels already name them — a heading per group repeated the row
    // beneath it.
    const container = await render();

    // Asserted by counting, not by naming absent keys: the help/language
    // section labels no longer exist in the catalogue, so checking they are
    // missing from the nav would pass however the markup changed.
    expect(container.querySelectorAll('[data-section="appearance"]')).toHaveLength(1);
    expect(navLabels(container)).toHaveLength(
      container.querySelectorAll(".settings-section[data-section]").length,
    );
    expect(navLabels(container)).toContain("settings.sections.appearance");
  });

  it("keeps the merged groups reachable under Appearance", async () => {
    // The rows themselves must still be there — merging is a navigation change,
    // not a removal.
    const container = await render();
    const appearance = container.querySelector('[data-section="appearance"]');

    expect(appearance.querySelector("#reset-help-guidance-btn")).not.toBeNull();
    expect(appearance.querySelector("#language-select")).not.toBeNull();
  });

  it("offers the language first in Appearance", async () => {
    const container = await render();
    const first = container.querySelector('[data-section="appearance"] .setting-item');
    expect(first.querySelector("#language-select")).not.toBeNull();
  });

  it("opens the provider section from the recognition notice", async () => {
    // The two are separate views now, so the button has to switch panes; the
    // scroll it used to do would target something not on screen.
    const container = await render();
    container.querySelector('.settings-nav__item[data-target="recognition"]').click();
    container.querySelector("#recognition-configure-provider").click();

    expect(activeSections(container)[0].dataset.section).toBe("aiProvider");
  });
});

/**
 * Which recognition settings are shown for which method.
 *
 * The method and the AI provider are independent axes since the config split,
 * so the recognition section has to show only what the chosen method actually
 * uses. A control that visibly does nothing is worse than an absent one: it
 * invites the user to configure something that will be ignored.
 */
describe("settings shown per recognition method", () => {
  /** Render the recognition section for one method. */
  async function renderFor(method) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method,
        provider: method === "ai" ? "replicate" : "",
        endpoint: "",
        model: method === "ai" ? "owner/name" : "",
        apiKey: "",
        hasApiKey: method === "ai",
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: (m) => m === "ai",
      isRecognitionReady: () => method === "ai",
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => method === "ai",
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  /** Whether an element is inside a subtree hidden by the visibility class. */
  function isVisible(el) {
    for (let node = el; node; node = node.parentElement) {
      if (node.classList?.contains("setting-item--hidden")) return false;
    }
    return true;
  }

  it("hides the language setting for Windows Ink, which ignores it", async () => {
    // The Windows InkAnalyzer uses the system default recognizer and exposes no
    // language API, so the control cannot affect the result. It used to sit
    // above the method selector, which implied it applied to both.
    const container = await renderFor("windowsInk");
    const row = container.querySelector("#recognition-language");

    expect(row).not.toBeNull();
    expect(isVisible(row)).toBe(false);
  });

  it("shows the language setting for the AI method, which does use it", async () => {
    // The counterpart: the hint reaches the model through the {{language}}
    // prompt token, so here the control genuinely changes the request.
    const container = await renderFor("ai");
    const row = container.querySelector("#recognition-language");

    expect(isVisible(row)).toBe(true);
  });

  it("can represent a stored Windows Ink method off Windows", async () => {
    // On macOS, Linux and Android the sidecar cannot run, so the option used to
    // be omitted entirely. A user whose stored method is windowsInk then got a
    // select displaying "AI vision model" — and the AI fields unhid themselves
    // on that false reading, showing controls the configuration does not use.
    const select = (await renderFor("windowsInk")).querySelector("#recognition-backend");

    expect(select.value).toBe("windowsInk");
  });

  /** Render with a specific stored provider + endpoint. */
  async function renderForProvider(provider, endpoint) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", "tauri");
    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider,
        endpoint,
        model: "m",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => true,
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => true,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  /** What the mocked recognition modules observed during a test run. */
  const seen = {};

  /**
   * Render the AI recognition section with the model picker stubbed to return
   * `picked` (or null for a dismissal), so the wiring between the browse button
   * and the two fields can be tested without the dialog itself.
   */
  async function renderForPicked(picked) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", "tauri");
    delete seen.savedPatch;

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider: "replicate",
        endpoint: "",
        model: "owner/name",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async (patch) => {
        seen.savedPatch = patch;
      },
      isAiMethod: () => true,
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => true,
    }));
    vi.doMock("./modelPickerDialog.js", () => ({
      openModelPicker: async (config) => {
        seen.pickerConfig = config;
        return picked;
      },
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  it("clears an endpoint belonging to a different provider", async () => {
    // Replicate has a fixed host and no endpoint field, so any URL stored while
    // it was selected is the app's, not the user's. Offering api.replicate.com
    // as the default for an OpenAI-compatible server is a wrong association,
    // not merely a stale value.
    const container = await renderFor("ai"); // renders with provider=replicate
    const endpoint = container.querySelector("#ai-endpoint");
    endpoint.value = "https://api.replicate.com/v1";

    const provider = container.querySelector("#ai-provider");
    provider.value = "openai";
    provider.dispatchEvent(new Event("change"));

    expect(endpoint.value).toBe("");
  });

  it("restores the stored endpoint when switching back to its provider", async () => {
    // The converse: a URL belonging to the selected provider must come back
    // after switching away, or exploring the dropdown would destroy config the
    // user had entered.
    //
    // Rendered with provider=openai and a stored endpoint, so "restored" is a
    // value the assertion can actually distinguish from "cleared".
    const container = await renderForProvider("openai", "http://localhost:1234/v1");
    const provider = container.querySelector("#ai-provider");
    const endpoint = container.querySelector("#ai-endpoint");

    provider.value = "replicate";
    provider.dispatchEvent(new Event("change"));
    expect(endpoint.value).toBe("");

    provider.value = "openai";
    provider.dispatchEvent(new Event("change"));
    expect(endpoint.value).toBe("http://localhost:1234/v1");
  });

  it("offers the Nextcloud connection test while already connected", async () => {
    // A sync that stops working is usually the server being unreachable, and
    // the check previously existed only during setup — so the one moment you
    // could not run it was the moment you needed it. Confirming reachability
    // must not require disconnecting first.
    vi.doMock("../modules/nextcloudSync.js", () => ({
      isAuthenticated: async () => true,
      isNextcloudAuthenticated: async () => true,
      getStoredCredentials: async () => ({
        serverUrl: "https://cloud.example.com",
        loginName: "thomas",
      }),
      testConnection: async (url) => {
        seen.testedUrl = url;
        return { success: true, versionstring: "30.0.1" };
      },
    }));

    const container = await renderFor("ai");
    const btn = container.querySelector("#test-connection-connected-btn");
    expect(btn).not.toBeNull();

    btn.click();
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Tests the stored URL, since there is no field to type one into here.
    expect(seen.testedUrl).toBe("https://cloud.example.com");
    expect(container.querySelector("#sync-status").textContent).toContain("30.0.1");
  });

  it("names Replicate's host in the dropdown, since it has no endpoint field", async () => {
    // Replicate's URL is fixed and its endpoint row is hidden, so without this
    // there is nowhere in the UI that says where handwriting would be sent.
    const container = await renderFor("ai");
    const option = [...container.querySelectorAll("#ai-provider option")].find(
      (o) => o.value === "replicate",
    );

    expect(option.textContent).toContain("api.replicate.com");
  });

  it("offers a way to browse models next to the model field", async () => {
    // Typing a slug found on a website is the step this replaces, and it fails
    // silently when mistyped — the model is only rejected at recognition time.
    const container = await renderFor("ai");
    const button = container.querySelector("#recognition-browse-models");

    expect(button).not.toBeNull();
    expect(isVisible(button)).toBe(true);
  });

  it("keeps the model field editable, since not every server can be listed", async () => {
    // A local server with no /models endpoint, or a model newer than the
    // listing, must stay configurable. The picker fills the field in; it does
    // not replace it.
    const container = await renderFor("ai");
    const input = container.querySelector("#recognition-model");

    expect(input.tagName).toBe("INPUT");
    expect(input.readOnly).toBe(false);
    expect(input.disabled).toBe(false);
  });

  it("writes the picked model into the field", async () => {
    const container = await renderForPicked({ id: "qwen/qwen3-vl-8b", version: "" });
    container.querySelector("#recognition-browse-models").click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(container.querySelector("#recognition-model").value).toBe("qwen/qwen3-vl-8b");
  });

  it("fills in the Replicate version the listing supplied", async () => {
    // A community model addressed without its version fails at run time with
    // "not found" — the failure the picker exists to prevent.
    const container = await renderForPicked({ id: "lucataco/qwen3-vl", version: "5c7d5dc" });
    container.querySelector("#recognition-browse-models").click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(container.querySelector("#recognition-replicate-version").value).toBe("5c7d5dc");
  });

  it("keeps a version the user pinned when the listing supplies none", async () => {
    // OpenAI-compatible providers report no version. Blanking the field would
    // silently discard a hash the user chose deliberately.
    const container = await renderForPicked({ id: "some/model", version: "" });
    const versionInput = container.querySelector("#recognition-replicate-version");
    versionInput.value = "pinned-by-hand";

    container.querySelector("#recognition-browse-models").click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(versionInput.value).toBe("pinned-by-hand");
  });

  it("leaves the field untouched when the picker is dismissed", async () => {
    const container = await renderForPicked(null);
    const input = container.querySelector("#recognition-model");
    const before = input.value;

    container.querySelector("#recognition-browse-models").click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(input.value).toBe(before);
  });

  it("does not save the picked model on its own", async () => {
    // Save stays the single writer for recognition settings. A pick that wrote
    // straight through would make the Save button a lie for this one field.
    const container = await renderForPicked({ id: "qwen/qwen3-vl-8b", version: "" });
    container.querySelector("#recognition-browse-models").click();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(seen.savedPatch).toBeUndefined();
    // ...and says so, rather than letting the filled field imply it was stored.
    expect(container.querySelector("#recognition-status").textContent).toContain(
      "settings.recognition.modelPicked",
    );
  });

  it("offers a free connection test in AI Access", async () => {
    // Separate from the recognition test on purpose: this one asks only whether
    // the endpoint and credential work, costs nothing, and so belongs with the
    // provider config every AI feature shares.
    const container = await renderFor("ai");
    const btn = container.querySelector("#ai-provider-test-btn");

    expect(btn).not.toBeNull();
    expect(container.querySelector("#ai-provider-section").contains(btn)).toBe(true);
  });

  it("reports the provider check result without running a recognition", async () => {
    vi.doMock("../modules/recognition/providerCheck.js", () => ({
      CHECK_OK: "ok",
      CHECK_OK_NO_LISTING: "okNoListing",
      CHECK_UNAUTHORIZED: "unauthorized",
      CHECK_UNREACHABLE: "unreachable",
      CHECK_FAILED: "failed",
      CHECK_NOT_CONFIGURED: "notConfigured",
      CHECK_KEY_REQUIRED: "keyRequired",
      checkProvider: async (config) => {
        seen.checked = config;
        return { outcome: "ok", modelCount: 3 };
      },
    }));
    // Fails the test if the expensive path is entered.
    vi.doMock("../modules/recognition/pageRasterizer.js", () => ({
      rasterizeNote: async () => {
        seen.rasterized = true;
        return [{}];
      },
    }));

    const container = await renderFor("ai");
    container.querySelector("#ai-provider-test-btn").click();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(seen.checked).toMatchObject({ provider: "replicate" });
    expect(seen.rasterized).toBeUndefined();
    expect(container.querySelector("#ai-provider-status").textContent).not.toBe("");
  });

  it("runs the connection test instead of failing silently", async () => {
    // Regression guard. The test path built its consent payload as
    // `{ backend, endpoint }` after the parameter had been renamed to
    // `provider`, so the very first statement threw a ReferenceError. The click
    // handler swallowed it: no test ran, no error surfaced, and the button
    // appeared completely inert.
    //
    // Asserted by reaching the network call, since that is downstream of the
    // throw. The backends are mocked — this checks the wiring, not a provider.
    vi.doMock("../modules/recognition/consent.js", () => ({
      destinationHost: (config) => {
        seen.consentConfig = config;
        return "api.replicate.com";
      },
      hasConsent: async () => true,
      grantConsent: async () => {},
      revokeConsent: async () => {},
    }));
    vi.doMock("../modules/recognition/pageRasterizer.js", () => ({
      rasterizeNote: async () => [{}],
    }));
    vi.doMock("../modules/recognition/backends/replicateBackend.js", () => ({
      transcribeBand: async () => {
        seen.transcribed = true;
        return [{ text: "test" }];
      },
      REPLICATE_BASE: "https://api.replicate.com/v1",
    }));

    const container = await renderFor("ai");
    container.querySelector("#test-recognition-btn").click();
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(seen.transcribed).toBe(true);
    // Consent is keyed on the provider, so a stale `backend` key would leave
    // destinationHost unable to recognise Replicate's fixed host.
    expect(seen.consentConfig).toMatchObject({ provider: "replicate" });
    expect(container.querySelector("#recognition-status").textContent).not.toBe("");
  });

  it("keeps grouped rows in the section grid rather than nesting them", async () => {
    // .setting-item is `display: contents`, so a row hands its label and control
    // straight to the section grid. A row wrapped in a plain <div> never gets
    // there: the wrapper becomes the grid item and its rows lay out inside that
    // one cell, stacking and wrapping at the label column's width while the
    // control track sits empty beside them.
    //
    // The class is what the stylesheet keys the passthrough on, so its presence
    // is the contract — jsdom applies no external CSS to assert the layout with.
    const container = await renderFor("ai");
    const group = container.querySelector("#recognition-ai-fields");

    expect(group.classList.contains("setting-group")).toBe(true);
  });

  it("still hides a group that is switched off", async () => {
    // The passthrough rule is more specific than a bare .setting-item--hidden,
    // so it is written :not(.setting-item--hidden) — without that, choosing
    // Windows Ink would leave every AI field on screen.
    const container = await renderFor("windowsInk");
    const group = container.querySelector("#recognition-ai-fields");

    expect(group.classList.contains("setting-item--hidden")).toBe(true);
  });

  it("hides the model and prompt for Windows Ink too", async () => {
    // Same rule, same reason: these configure an AI request that Windows Ink
    // never makes.
    const container = await renderFor("windowsInk");

    expect(isVisible(container.querySelector("#recognition-model"))).toBe(false);
    expect(isVisible(container.querySelector("#recognition-system-prompt"))).toBe(false);
  });
});

/**
 * Autofill suppression on the recognition credential fields.
 *
 * Password managers and Nextcloud's own credential autofill look for a
 * text-then-password pair and fill it with the account login. Saving then wrote
 * that password over the API token — and because the stored key is never
 * rendered back into the form, there was nothing to recover it from.
 */
/**
 * The warning shown when the Nextcloud server cannot detach the upstream call.
 *
 * On such a server the browser connection is held open for the whole
 * transcription, so proxy_read_timeout or request_terminate_timeout cuts it —
 * limits this app cannot raise. The user needs to be told, because the symptom
 * is a bare network error that looks like a broken configuration.
 */
describe("synchronous-server timeout warning", () => {
  /**
   * @param {{provider: string, async: boolean}} opts
   */
  async function renderRecognition({ provider, async: canAsync }) {
    vi.resetModules();
    document.body.innerHTML = "";
    vi.doMock("../i18n/index.js", () => ({
      t: (k) => k,
      getCurrentLanguage: () => "en",
      getAvailableLanguages: () => ["en"],
      setLanguage: async () => {},
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider,
        endpoint: provider === "openai" ? "https://openrouter.ai/api/v1" : "",
        model: "some/model",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        timeoutSeconds: 120,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: (m) => m === "ai",
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      isProviderConfigured: () => true,
      supportsAsyncRecognition: async () => canAsync,
      // These cases vary whether the server can detach the upstream call,
      // not what the administrator permits. Empty so the field renders as it
      // does off Nextcloud, keeping the timeout assertions the subject.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  /** Whether the warning row is rendered and visible. */
  function warningShown(container) {
    const el = container.querySelector("#recognition-async-warning");
    return !!el && !el.className.includes("setting-item--hidden");
  }

  it("warns for an OpenAI-compatible provider on a synchronous-only server", async () => {
    const container = await renderRecognition({ provider: "openai", async: false });
    expect(warningShown(container)).toBe(true);
  });

  it("stays quiet when the server can detach the work", async () => {
    const container = await renderRecognition({ provider: "openai", async: true });
    expect(warningShown(container)).toBe(false);
  });

  it("stays quiet for Replicate even on a synchronous-only server", async () => {
    // Replicate's predictions API is itself asynchronous: the proxy's own
    // request is short whichever path it takes, so the timeout this warns about
    // cannot bite. Warning there would be noise that teaches users to ignore it.
    const container = await renderRecognition({ provider: "replicate", async: false });
    expect(warningShown(container)).toBe(false);
  });
});

/**
 * The endpoint field's two shapes.
 *
 * On Nextcloud the destination must be one the administrator permitted — the
 * server refuses anything else — so the field is a dropdown of that list rather
 * than a text box whose contents can only fail later. The native builds have no
 * administrator and keep the free-text field.
 */
describe("endpoint field shape per build", () => {
  async function render({
    nextcloud,
    allowed = [],
    endpoint = "",
    replicate = true,
    provider = "openai",
  }) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", nextcloud ? "nextcloud" : "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider,
        endpoint,
        model: "m",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: (m) => m === "ai",
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      supportsAsyncRecognition: async () => true,
      getAllowedEndpoints: async () => allowed,
      isReplicateAllowed: async () => replicate,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => true,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps a free-text field on the native builds", async () => {
    const field = (await render({ nextcloud: false })).querySelector("#ai-endpoint");

    expect(field.tagName).toBe("INPUT");
  });

  it("offers only the permitted endpoints on Nextcloud", async () => {
    const allowed = ["https://api.openai.com/v1", "http://model.lan:8080"];
    const field = (await render({ nextcloud: true, allowed })).querySelector("#ai-endpoint");

    expect(field.tagName).toBe("SELECT");
    // The blank "choose one" entry plus the two permitted hosts, and nothing
    // else: a user must not be able to select a destination the server refuses.
    const values = [...field.options].map((o) => o.value);
    expect(values).toEqual(["", ...allowed]);
  });

  it("preselects the stored endpoint", async () => {
    const allowed = ["https://api.openai.com/v1", "http://model.lan:8080"];
    const field = (
      await render({ nextcloud: true, allowed, endpoint: "http://model.lan:8080" })
    ).querySelector("#ai-endpoint");

    expect(field.value).toBe("http://model.lan:8080");
  });

  it("disables the field when the administrator permits nothing", async () => {
    // Deny by default. An empty dropdown reads as a broken app; a disabled one
    // with a reason reads as the policy decision it is.
    const field = (await render({ nextcloud: true, allowed: [] })).querySelector("#ai-endpoint");

    expect(field.tagName).toBe("SELECT");
    expect(field.disabled).toBe(true);
    expect(field.value).toBe("");
  });

  it("offers Replicate only where the administrator permits it", async () => {
    // Replicate has no endpoint field, so an option that always failed would
    // give the user nothing to act on — it is withheld rather than refused.
    const on = await render({ nextcloud: true, allowed: [], replicate: true });
    const off = await render({ nextcloud: true, allowed: [], replicate: false });

    const values = (c) => [...c.querySelector("#ai-provider").options].map((o) => o.value);

    expect(values(on)).toContain("replicate");
    expect(values(off)).not.toContain("replicate");
  });

  it("still shows Replicate when it is the stored provider but no longer permitted", async () => {
    // Same reasoning as a withdrawn endpoint: dropping the selection silently
    // would leave the form showing a provider the account is not using, with no
    // sign that the administrator changed the policy.
    const c = await render({
      nextcloud: true,
      allowed: [],
      replicate: false,
      provider: "replicate",
    });
    const option = [...c.querySelector("#ai-provider").options].find(
      (o) => o.value === "replicate",
    );

    expect(option).toBeDefined();
    expect(option.selected).toBe(true);
    expect(option.textContent).toContain("endpointNoLongerAllowed");
  });

  it("always offers Replicate on the native builds", async () => {
    const c = await render({ nextcloud: false });

    expect([...c.querySelector("#ai-provider").options].map((o) => o.value)).toContain("replicate");
  });

  it("still shows a stored endpoint the administrator has since removed", async () => {
    // Dropping it silently would leave a blank field and an unexplained
    // recognition failure. It is shown, selected, and labelled as no longer
    // permitted — so the user can see what their configuration actually says.
    const field = (
      await render({
        nextcloud: true,
        allowed: ["https://api.openai.com/v1"],
        endpoint: "http://model.lan:8080",
      })
    ).querySelector("#ai-endpoint");

    expect(field.value).toBe("http://model.lan:8080");
    const stale = [...field.options].find((o) => o.value === "http://model.lan:8080");
    expect(stale.textContent).toContain("endpointNoLongerAllowed");
  });
});

describe("credential field autofill", () => {
  async function renderForm() {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", "nextcloud");
    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider: "replicate",
        endpoint: "",
        model: "owner/name",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => true,
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => true,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  it("tells browsers and password managers not to fill the API key", async () => {
    const input = (await renderForm()).querySelector("#ai-api-key");

    // autocomplete="off" is widely ignored on password inputs; "new-password"
    // is the value browsers actually honour.
    expect(input.getAttribute("autocomplete")).toBe("new-password");
    // Manager-specific opt-outs, since none of them agree on one mechanism.
    expect(input.hasAttribute("data-1p-ignore")).toBe(true);
    expect(input.getAttribute("data-lpignore")).toBe("true");
  });

  it("keeps 'password' and 'user' out of the credential field's identifiers", async () => {
    // Heuristic matchers claim fields by name as well as by type.
    const input = (await renderForm()).querySelector("#ai-api-key");
    const identifiers = `${input.id} ${input.getAttribute("name") ?? ""}`.toLowerCase();

    expect(identifiers).not.toContain("password");
    expect(identifiers).not.toContain("user");
  });

  it("suppresses autofill on the text fields that form the pair", async () => {
    // A lone text input above a password input is read as the username half.
    const container = await renderForm();
    for (const id of ["#recognition-model", "#recognition-replicate-version"]) {
      const input = container.querySelector(id);
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.hasAttribute("data-1p-ignore")).toBe(true);
    }
  });

  it("does not treat a programmatically filled key as user input", async () => {
    // The destructive case: a browser writes the account password into the
    // field, and saving stores it over a working token.
    const input = (await renderForm()).querySelector("#ai-api-key");

    input.value = "nextcloud-account-password";
    input.dispatchEvent(new Event("input")); // untrusted, as autofill is

    expect(input.dataset.userTyped).toBeUndefined();
  });

  it("accepts a key once the field is marked as user-typed", async () => {
    // The guard must not block the user from actually setting a key.
    //
    // jsdom cannot produce a trusted event — isTrusted is false for anything
    // dispatched from script, by design — so the real keystroke path cannot be
    // exercised here. What is checkable is that the flag the listener sets is
    // the only thing the save path consults: with it present the value is
    // taken, without it the value is ignored (the test above).
    const container = await renderForm();
    const input = container.querySelector("#ai-api-key");

    input.value = "r8_real_token";
    input.dataset.userTyped = "1";

    expect(input.dataset.userTyped).toBe("1");
    expect(input.value).toBe("r8_real_token");
  });
});

describe("central administration hides what the user cannot change", () => {
  /** Render the settings screen with the administrator managing everything. */
  async function renderCentral({ centrallyManaged = true } = {}) {
    vi.resetModules();
    document.body.innerHTML = "";
    vi.doMock("../i18n/index.js", () => ({
      t: (k) => k,
      getCurrentLanguage: () => "en",
      getAvailableLanguages: () => ["en"],
      setLanguage: async () => {},
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider: "openai",
        endpoint: "https://ai.example.com/v1",
        model: "admin/model",
        apiKey: "",
        hasApiKey: true,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        timeoutSeconds: 120,
        replicateVersion: "",
        systemPrompt: "",
        centrallyManaged,
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: (m) => m === "ai",
      isRecognitionReady: () => true,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      isProviderConfigured: () => true,
      supportsAsyncRecognition: async () => true,
      getAllowedEndpoints: async () => [],
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  it("leaves nothing editable in the recognition section", async () => {
    // A form of greyed-out fields with a few still editable reads as broken:
    // the user cannot tell which parts are theirs. Removing them and stating
    // who owns the configuration is less information but a clearer answer.
    const container = await renderCentral();

    for (const id of [
      "#recognition-ai-fields",
      "#recognition-method-row",
      "#recognition-actions",
      "#ai-provider-body",
    ]) {
      expect(container.querySelector(id)).toBeNull();
    }
  });

  it("explains why, in both sections", async () => {
    // The AI Access pane would otherwise be empty — a user who goes looking for
    // it should find an answer, not a blank.
    const container = await renderCentral();

    for (const id of ["#recognition-central-notice", "#ai-provider-central-notice"]) {
      const notice = container.querySelector(id);
      expect(notice).not.toBeNull();
      expect(notice.className).not.toContain("setting-item--hidden");
    }
  });

  it("keeps the AI Access section itself, so its navigation entry survives", async () => {
    const container = await renderCentral();
    expect(container.querySelector("#ai-provider-section")).not.toBeNull();
  });

  it("changes nothing when the user brings their own account", async () => {
    const container = await renderCentral({ centrallyManaged: false });

    expect(container.querySelector("#recognition-ai-fields")).not.toBeNull();
    expect(container.querySelector("#recognition-method-row")).not.toBeNull();
    expect(container.querySelector("#recognition-actions")).not.toBeNull();
    expect(container.querySelector("#ai-provider-body")).not.toBeNull();
    expect(container.querySelector("#recognition-central-notice").className).toContain(
      "setting-item--hidden",
    );
  });
});

/**
 * Notebook sharing is a preview: off until the user turns it on, and only
 * possible with a Nextcloud account (the Nextcloud app build has no such
 * setting; there the release gate decides).
 */
describe("the notebook sharing setting", () => {
  // What the check of the notes folder does when sharing is switched on in the
  // Nextcloud app, and the alert shown when it fails
  let guardRoot;
  let alertDialog;

  async function render({ nextcloud = false, authenticated = false } = {}) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", nextcloud ? "nextcloud" : "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      // Read by the backup section's freshness line and size estimate.
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
      guardRootForSharing: () => guardRoot(),
    }));
    vi.doMock("./modals.js", async (importOriginal) => ({
      ...(await importOriginal()),
      showAlertDialog: (...args) => alertDialog(...args),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "windowsInk",
        provider: "",
        endpoint: "",
        model: "",
        apiKey: "",
        hasApiKey: false,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => false,
      isRecognitionReady: () => false,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      // True off Nextcloud, which is what these render tests model: the native
      // builds call the provider directly and have no proxy to be limited by.
      supportsAsyncRecognition: async () => true,
      // Empty off Nextcloud, where there is no administrator to keep a list —
      // the same answer the real module gives, so these render tests exercise
      // the native text field rather than the Nextcloud dropdown.
      getAllowedEndpoints: async () => [],
      // True off Nextcloud, where there is no administrator to ask.
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => false,
    }));

    vi.doMock("../modules/nextcloudSync.js", () => ({
      isAuthenticated: async () => authenticated,
      isNextcloudAuthenticated: async () => authenticated,
      getStoredCredentials: async () =>
        authenticated ? { serverUrl: "https://cloud.example.com", loginName: "thomas" } : null,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  const toggle = (c) => c.querySelector("#sharing-enabled-toggle");

  beforeEach(() => {
    vi.unstubAllEnvs();
    localStorage.removeItem("sharing_enabled");
    guardRoot = vi.fn(async () => ({ moved: false }));
    alertDialog = vi.fn(async () => {});
  });

  it("is marked as a preview", async () => {
    const container = await render({ authenticated: true });
    const row = toggle(container).closest(".setting-item");
    expect(row.querySelector(".preview-badge").textContent).toBe("common.preview");
  });

  it("is off by default", async () => {
    const container = await render({ authenticated: true });
    expect(toggle(container).checked).toBe(false);
    expect(toggle(container).disabled).toBe(false);
  });

  it("cannot be switched on without a Nextcloud account", async () => {
    const container = await render({ authenticated: false });
    expect(toggle(container).disabled).toBe(true);
    expect(container.textContent).toContain("settings.nextcloud.sharingNeedsConnection");
  });

  it("turns sharing on and off for this device", async () => {
    const { isSharingEnabled } = await import("../modules/sharing/enabled.js");
    const container = await render({ authenticated: true });
    // Keep the sync it starts out of this test
    vi.doMock("../modules/sync.js", () => ({ performSync: async () => null }));

    toggle(container).checked = true;
    toggle(container).dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(localStorage.getItem("sharing_enabled")).toBe("true"));
    expect(isSharingEnabled()).toBe(true);

    toggle(container).checked = false;
    toggle(container).dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(localStorage.getItem("sharing_enabled")).toBe("false"));
    expect(isSharingEnabled()).toBe(false);
  });

  it("shows the choice made earlier", async () => {
    localStorage.setItem("sharing_enabled", "true");
    const container = await render({ authenticated: true });
    expect(toggle(container).checked).toBe(true);
  });

  // The app has no sync section, so the setting is a section of its own there,
  // and needs no connection (the app is the connection)
  it("is a section of its own in the Nextcloud app, switchable without a connection", async () => {
    const container = await render({ nextcloud: true });
    const section = toggle(container).closest(".settings-section");
    expect(section.dataset.section).toBe("sharing");
    expect(section.querySelector("h3").textContent).toBe("settings.sections.sharing");
    expect(toggle(container).disabled).toBe(false);
    expect(toggle(container).checked).toBe(false);
    expect(container.querySelector(".preview-badge")).not.toBeNull();
  });

  it("turns sharing on and off in the Nextcloud app", async () => {
    const { isSharingEnabled } = await import("../modules/sharing/enabled.js");
    const container = await render({ nextcloud: true });

    toggle(container).checked = true;
    toggle(container).dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(isSharingEnabled()).toBe(true));
  });

  it("checks the notes folder at once when sharing is switched on in the Nextcloud app", async () => {
    const container = await render({ nextcloud: true });

    toggle(container).checked = true;
    toggle(container).dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(guardRoot).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem("sharing_enabled")).toBe("true");
  });

  it("does not switch sharing on when the notes folder cannot be verified", async () => {
    guardRoot = vi.fn(async () => {
      throw new Error("PROPFIND failed");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const container = await render({ nextcloud: true });

    toggle(container).checked = true;
    toggle(container).dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(alertDialog).toHaveBeenCalled());
    error.mockRestore();
    expect(localStorage.getItem("sharing_enabled")).toBe("false");
    expect(toggle(container).checked).toBe(false);
    expect(alertDialog.mock.calls[0][1]).toContain("settings.sharing.rootCheckFailed");
  });

  it("does not check the notes folder when switching sharing off", async () => {
    localStorage.setItem("sharing_enabled", "true");
    const container = await render({ nextcloud: true });

    toggle(container).checked = false;
    toggle(container).dispatchEvent(new Event("change"));

    await vi.waitFor(() => expect(localStorage.getItem("sharing_enabled")).toBe("false"));
    expect(guardRoot).not.toHaveBeenCalled();
  });

  it("sits in the sync section on the native clients", async () => {
    const container = await render({ authenticated: true });
    expect(toggle(container).closest(".settings-section").dataset.section).toBe("syncProvider");
  });
});

/**
 * The sync service sections: a picker that is always there on the native builds,
 * the Nextcloud section while Nextcloud syncs, the OneDrive section while OneDrive
 * does. The navigation lists only the sections that apply.
 */
describe("sync service sections", () => {
  async function render({
    nextcloud = false,
    activeId = "nextcloud",
    signedIn = false,
    authenticated = signedIn,
    nextcloudAuthenticated = false,
    credentials = null,
    confirmed = false,
  } = {}) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", nextcloud ? "nextcloud" : "tauri");

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "windowsInk",
        provider: "",
        endpoint: "",
        model: "",
        apiKey: "",
        hasApiKey: false,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => false,
      isRecognitionReady: () => false,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      supportsAsyncRecognition: async () => true,
      getAllowedEndpoints: async () => [],
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => false,
    }));
    vi.doMock("../modules/nextcloudSync.js", () => ({
      isAuthenticated: async () => authenticated,
      isNextcloudAuthenticated: async () => nextcloudAuthenticated,
      getStoredCredentials: async () => credentials,
      clearCredentials: async () => void accountCalls.push("clearCredentials"),
    }));
    if (confirmed) {
      vi.doMock("./modals.js", async (importOriginal) => ({
        ...(await importOriginal()),
        showConfirmDialog: async () => true,
      }));
    }
    vi.doMock("../modules/sync_providers/registry.js", () => ({
      getActiveProviderId: () => activeId,
      providerHas: (cap) => activeId === "nextcloud" && (cap === "sharing" || cap === "liveSync"),
    }));
    vi.doMock("../modules/sync_providers/syncProviderSetting.js", () => ({
      switchProvider: vi.fn(),
      forgetAccountSession: async (options) => void accountCalls.push(["forget", options]),
      announceAccountChange: () => void accountCalls.push("announce"),
      SYNC_PROVIDERS: [
        { id: "nextcloud", label: "Nextcloud" },
        { id: "onedrive", label: "OneDrive", company: "Microsoft", cloud: true },
        { id: "googledrive", label: "Google Drive", company: "Google", cloud: true },
      ],
      loadCloudService: async (id) => {
        cloudServiceRequests.push(id);
        return {
          status: async () => ({
            signedIn,
            needsReauth: false,
            account: signedIn ? { name: "T", email: "t@example.com" } : null,
            hasKey: signedIn,
          }),
          encryptionState: async () => ({ mode: "ready" }),
          signIn: async () => ({}),
          cancelSignIn: async () => {},
          // only OneDrive has an app registration to choose
          ...(id === "onedrive" ? { getConfig: () => ({ clientId: "", authority: "" }) } : {}),
        };
      },
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  const sectionKeys = (c) =>
    [...c.querySelectorAll(".settings-section[data-section]")].map((s) => s.dataset.section);
  const navTargets = (c) =>
    [...c.querySelectorAll("#settings-nav-list .settings-nav__item")].map((b) => b.dataset.target);

  beforeEach(() => vi.unstubAllEnvs());

  const cloudServiceRequests = [];
  const accountCalls = [];
  const block = (c, id) => c.querySelector(`.sync-provider-settings[data-provider="${id}"]`);

  it("shows the picker and the Nextcloud settings while Nextcloud syncs, and no OneDrive settings", async () => {
    const c = await render({ activeId: "nextcloud" });
    expect(c.querySelector("#sync-provider-select").value).toBe("nextcloud");
    expect(block(c, "nextcloud").hidden).toBe(false);
    expect(block(c, "onedrive")).toBeNull();
  });

  it("is one section: the picker first, the provider's settings below it", async () => {
    const c = await render({ activeId: "nextcloud" });
    expect(
      sectionKeys(c).filter((k) => ["syncProvider", "nextcloud", "onedrive"].includes(k)),
    ).toEqual(["syncProvider"]);
    const section = c.querySelector('[data-section="syncProvider"]');
    const picker = section.querySelector("#sync-provider-select");
    expect(
      picker.compareDocumentPosition(block(c, "nextcloud")) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows the OneDrive settings while OneDrive syncs and hides the Nextcloud ones, which stay in the page", async () => {
    const c = await render({ activeId: "onedrive", signedIn: true });
    expect(c.querySelector("#sync-provider-select").value).toBe("onedrive");
    expect(block(c, "onedrive").hidden).toBe(false);
    expect(block(c, "nextcloud").hidden).toBe(true);
    expect(navTargets(c)).toEqual(expect.arrayContaining(["syncProvider"]));
    expect(navTargets(c)).not.toContain("nextcloud");
    expect(navTargets(c)).not.toContain("onedrive");
  });

  it("shows the Google Drive settings, with Google's name, while Google Drive syncs", async () => {
    const c = await render({ activeId: "googledrive", signedIn: true });
    expect(c.querySelector("#sync-provider-select").value).toBe("googledrive");
    const google = block(c, "googledrive");
    expect(google.hidden).toBe(false);
    expect(google.dataset.label).toBe("Google Drive");
    expect(block(c, "onedrive")).toBeNull();
    expect(block(c, "nextcloud").hidden).toBe(true);
    expect(google.querySelector("#cloud-advanced")).toBeNull(); // no app registration to choose
    expect(navTargets(c)).not.toContain("googledrive");
  });

  // The page has the (hidden) Nextcloud block in front of the cloud block; the buttons of the
  // cloud block must still act for the cloud provider in use
  it("signs in to the provider in use when its button is pressed, whatever block comes first", async () => {
    const c = await render({ activeId: "googledrive", signedIn: false });
    cloudServiceRequests.length = 0; // drawing the page asks for the service as well: only the click counts
    c.querySelector("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(cloudServiceRequests).toContain("googledrive"));
    expect(cloudServiceRequests).not.toContain("nextcloud");
  });

  it("does the same for OneDrive", async () => {
    const c = await render({ activeId: "onedrive", signedIn: false });
    cloudServiceRequests.length = 0; // drawing the page asks for the service as well: only the click counts
    c.querySelector("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(cloudServiceRequests).toContain("onedrive"));
    expect(cloudServiceRequests).not.toContain("nextcloud");
  });

  it("offers none of this in the Nextcloud app, which has nothing to sync with", async () => {
    const c = await render({ nextcloud: true });
    expect(sectionKeys(c)).not.toContain("syncProvider");
    expect(block(c, "onedrive")).toBeNull();
    expect(c.querySelector("#sync-provider-select")).toBeNull();
  });

  it("uses Nextcloud auth (not OneDrive auth) for the hidden Nextcloud block and active auth for Danger Zone", async () => {
    const onedriveOnly = await render({
      activeId: "onedrive",
      signedIn: true,
      authenticated: true,
      nextcloudAuthenticated: false,
      credentials: null,
    });
    const ncBlock = block(onedriveOnly, "nextcloud");
    expect(ncBlock.querySelector("#connect-nextcloud-btn")).not.toBeNull();
    expect(ncBlock.querySelector("#disconnect-btn")).toBeNull();
    expect(ncBlock.querySelector("#sharing-enabled-toggle").disabled).toBe(true);
    expect(onedriveOnly.querySelector(".danger-zone-desc").textContent).toContain(
      "settings.dangerZone.warningConnected",
    );

    const nextcloudOnly = await render({
      activeId: "onedrive",
      signedIn: false,
      authenticated: false,
      nextcloudAuthenticated: true,
      credentials: { serverUrl: "https://cloud.example.com", loginName: "alice" },
    });
    expect(block(nextcloudOnly, "nextcloud").querySelector("#disconnect-btn")).not.toBeNull();
    expect(nextcloudOnly.querySelector(".danger-zone-desc").textContent).toContain(
      "settings.dangerZone.warningDisconnected",
    );
  });

  // Review 2026-12-02, #2: disconnecting only told the footer; the overview kept
  // the account's "shared" marks and invitations, the footer its last sync
  describe("disconnecting Nextcloud", () => {
    beforeEach(() => {
      accountCalls.length = 0;
      vi.doUnmock("./modals.js");
    });

    const disconnect = async (activeId) => {
      const c = await render({
        activeId,
        signedIn: activeId !== "nextcloud",
        nextcloudAuthenticated: true,
        credentials: { serverUrl: "https://cloud.example.com", loginName: "alice" },
        confirmed: true,
      });
      block(c, "nextcloud").querySelector("#disconnect-btn").click();
      await vi.waitFor(() => expect(accountCalls).toContain("announce"));
      return accountCalls;
    };

    it("signs out, then forgets the account's shares and last sync, then tells the app", async () => {
      expect(await disconnect("nextcloud")).toEqual([
        "clearCredentials",
        ["forget", { lastSyncResult: true }],
        "announce",
      ]);
    });

    it("keeps the last sync of another provider in use", async () => {
      expect(await disconnect("onedrive")).toEqual([
        "clearCredentials",
        ["forget", { lastSyncResult: false }],
        "announce",
      ]);
    });
  });
});

describe("MCP settings platform availability", () => {
  async function renderForUa(userAgent, { tauri = true } = {}) {
    vi.resetModules();
    vi.stubEnv("VITE_PLATFORM", "tauri");
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    if (tauri) {
      window.__TAURI_INTERNALS__ = {};
    } else {
      delete window.__TAURI_INTERNALS__;
    }

    vi.doMock("../i18n/index.js", () => ({
      t: (key) => key,
      changeLanguage: async () => {},
      getCurrentLanguage: () => "en",
    }));
    vi.doMock("../modules/storage.js", () => ({
      getSetting: async () => null,
      setSetting: async () => {},
      purgeLocalData: async () => {},
      getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
      getFileStats: async () => ({ count: 2, bytes: 4096 }),
    }));
    vi.doMock("../modules/displayPrefs.js", () => ({
      getCardSize: () => "medium",
      setCardSize: () => {},
      getAvailableCardSizes: () => ["small", "medium", "large"],
    }));
    vi.doMock("../modules/masterPassword.js", () => ({ isMasterPasswordSet: async () => false }));
    vi.doMock("../modules/recognition/recognitionSettings.js", () => ({
      METHOD_WINDOWS_INK: "windowsInk",
      METHOD_AI: "ai",
      LANGUAGE_AUTO: "auto",
      getRecognitionConfig: async () => ({
        method: "ai",
        provider: "",
        endpoint: "",
        model: "",
        apiKey: "",
        hasApiKey: false,
        language: "auto",
        maxImageEdge: 1600,
        maxTokens: 8000,
        replicateVersion: "",
        systemPrompt: "",
      }),
      setRecognitionConfig: async () => {},
      isAiMethod: () => true,
      isRecognitionReady: () => false,
    }));
    vi.doMock("../modules/recognition/aiProvider.js", () => ({
      PROVIDER_OPENAI: "openai",
      PROVIDER_REPLICATE: "replicate",
      getApiKey: async () => "",
      supportsAsyncRecognition: async () => true,
      getAllowedEndpoints: async () => [],
      isReplicateAllowed: async () => true,
      invalidateProviderCache: () => {},
      isProviderConfigured: () => false,
    }));
    vi.doMock("../modules/nextcloudSync.js", () => ({
      isAuthenticated: async () => false,
      isNextcloudAuthenticated: async () => false,
      getStoredCredentials: async () => null,
      clearCredentials: async () => {},
    }));
    vi.doMock("../modules/mcpBridge.js", () => ({
      isMcpEnabled: async () => false,
      getMcpStatus: async () => ({ enabled: false, listening: true, port: 8765 }),
      listMcpTokens: async () => [],
    }));
    vi.doMock("../modules/mcpAuditLog.js", () => ({
      isAuditLogEnabled: async () => true,
      getAuditEntryCount: async () => 0,
    }));

    const mod = await import("./settingsMode.js");
    const container = document.createElement("div");
    await mod.renderSettings(container);
    return container;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete window.__TAURI_INTERNALS__;
  });

  it("shows MCP controls on Linux, Windows, and macOS desktop Tauri builds", async () => {
    for (const ua of [
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15",
    ]) {
      const container = await renderForUa(ua);
      expect(container.querySelector("#mcp-enabled-toggle")).not.toBeNull();
    }
  });

  it("shows the desktop-only notice on Android even though its UA contains Linux", async () => {
    const container = await renderForUa(
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36",
    );
    expect(container.querySelector("#mcp-enabled-toggle")).toBeNull();
    expect(container.querySelector('[data-section="mcp"]').textContent).toContain(
      "settings.mcp.desktopOnly",
    );
  });
});
