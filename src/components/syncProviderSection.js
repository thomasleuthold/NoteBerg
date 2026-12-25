/**
 * Sync service settings (native builds only): which provider syncs the notes, and
 * the account of a cloud provider (OneDrive, Google Drive): sign in, passphrase, test,
 * sync, sign out, and for OneDrive the app registration.
 *
 * One settings section ("syncProvider", wrapped by settingsMode.js) holds all of it:
 *   - the picker, at the top, always there;
 *   - below it the settings of the provider in use: the cloud account (this file, the
 *     same screen for every cloud provider; the strings take the provider's name) or the
 *     Nextcloud connection (settingsMode.js).
 * Only the settings of the provider in use are shown; what the other ones have
 * (their sign-in, their connection) is stored apart and is still there after a switch back.
 *
 * Rendering is a pure function of a state object (loadSyncProviderState); the
 * buttons are wired by initSyncProviderSection. Loaded on demand by
 * settingsMode.js, so the Nextcloud app build never bundles it: that build has no
 * sync to configure.
 */

import { t } from "../i18n/index.js";
import { escapeHtml } from "../utils/escapeHtml.js";
import { runManualSync } from "./syncProgressLine.js";

/** Shortest passphrase accepted for a new set-up. */
export const MIN_PASSPHRASE_LENGTH = 10;

// Fallback list when renderSyncProviderPicker is called without loaded registry metadata
const FALLBACK_PROVIDERS = [
  { id: "nextcloud", label: "Nextcloud" },
  { id: "onedrive", label: "OneDrive", company: "Microsoft", cloud: true },
  { id: "googledrive", label: "Google Drive", company: "Google", cloud: true },
];

/** The translator of a cloud provider's strings: they name the service and its company. */
function cloudT(provider) {
  return (key, extra = {}) =>
    t(`settings.cloud.${key}`, { service: provider.label, company: provider.company, ...extra });
}

const GREEN = "var(--nb-status-success)";
const RED = "var(--nb-status-error)";
const AMBER = "var(--nb-status-warning)";

// ─── state ───────────────────────────────────────────────────────────────────

/**
 * What the screen needs to draw itself.
 * @returns {Promise<{activeId: string, providers: readonly {id: string, label: string, company?: string, cloud?: boolean}[], capabilities: {sharing: boolean, liveSync: boolean}, cloud: null | {provider: object, status: object, encryption: object|null, config: object|null}}>}
 */
export async function loadSyncProviderState() {
  const [reg, settingMod] = await Promise.all([
    import("../modules/sync_providers/registry.js"),
    import("../modules/sync_providers/syncProviderSetting.js"),
  ]);
  const activeId = reg.getActiveProviderId();
  const providers = Object.hasOwn(settingMod, "SYNC_PROVIDERS")
    ? settingMod.SYNC_PROVIDERS
    : FALLBACK_PROVIDERS;
  const capabilities = Object.hasOwn(reg, "providerHas")
    ? { sharing: reg.providerHas("sharing"), liveSync: reg.providerHas("liveSync") }
    : { sharing: activeId === "nextcloud", liveSync: activeId === "nextcloud" };
  const provider = providers.find((p) => p.id === activeId);
  if (!provider?.cloud) return { activeId, providers, capabilities, cloud: null };

  const service = await settingMod.loadCloudService(activeId);
  const status = await service.status();
  // The folder is only asked about while there is no key: that is when the screen needs the answer
  const encryption =
    status.signedIn && !status.hasKey && !status.plain ? await service.encryptionState() : null;
  return {
    activeId,
    providers,
    capabilities,
    // `config` is the app registration to sign in with: only some providers (OneDrive) have one
    cloud: { provider, status, encryption, config: service.getConfig?.() ?? null },
  };
}

// ─── rendering ───────────────────────────────────────────────────────────────

export function renderSyncProviderPicker(state) {
  const providers = state.providers ?? FALLBACK_PROVIDERS;
  const options = providers
    .map(
      ({ id, label }) =>
        `<option value="${escapeHtml(id)}" ${id === state.activeId ? "selected" : ""}>${escapeHtml(label)}</option>`,
    )
    .join("");
  const showLimits = state.capabilities
    ? !state.capabilities.sharing || !state.capabilities.liveSync
    : state.activeId !== "nextcloud";
  return `
        <div class="setting-item">
          <label for="sync-provider-select" class="setting-label">
            <span class="setting-name">${t("settings.syncProvider.label")}</span>
            <span class="setting-description">${t("settings.syncProvider.desc")}</span>
          </label>
          <select id="sync-provider-select" class="setting-control">${options}</select>
        </div>
        ${
          showLimits
            ? `
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-description">${t("settings.syncProvider.cloudLimits")}</span>
          </div>
        </div>`
            : ""
        }`;
}

function accountRows(account, ct) {
  const name = escapeHtml(account?.name || "");
  const email = escapeHtml(account?.email || "");
  const who = [name, email && `(${email})`].filter(Boolean).join(" ");
  return `
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("connected")}</span>
            <span class="setting-description">${who}</span>
          </div>
        </div>`;
}

function signInBody({ status, config }, ct) {
  return `
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct(status.needsReauth ? "reauthLabel" : "connectLabel")}</span>
            <span class="setting-description">${ct(status.needsReauth ? "reauthDesc" : "connectDesc")}</span>
          </div>
        </div>
        ${status.needsReauth ? accountRows(status.account, ct) : ""}
        <div class="setting-item setting-item--actions">
          <button id="cloud-signin-btn" class="btn-primary">${ct(status.needsReauth ? "signInAgain" : "signIn")}</button>
          <button id="cloud-cancel-btn" class="btn-secondary setting-item--hidden">${ct("cancel")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>
        ${
          config
            ? `        <div class="setting-item setting-item--full">
          <details id="cloud-advanced">
            <summary>${t("settings.onedrive.advanced")}</summary>
            <p class="setting-description">${t("settings.onedrive.advancedDesc")}</p>
            <div class="setting-item">
              <label for="cloud-client-id" class="setting-label">
                <span class="setting-name">${t("settings.onedrive.clientIdLabel")}</span>
              </label>
              <input type="text" id="cloud-client-id" class="setting-control" autocomplete="off" spellcheck="false" value="${escapeHtml(config.clientId)}" />
            </div>
            <div class="setting-item">
              <label for="cloud-authority" class="setting-label">
                <span class="setting-name">${t("settings.onedrive.authorityLabel")}</span>
              </label>
              <input type="text" id="cloud-authority" class="setting-control" autocomplete="off" spellcheck="false" value="${escapeHtml(config.authority)}" />
            </div>
            <div class="setting-item setting-item--actions">
              <button id="cloud-advanced-save-btn" class="btn-secondary">${t("settings.onedrive.saveConfig")}</button>
            </div>
          </details>
        </div>`
            : ""
        }`;
}

function passphraseBody({ status, encryption }, ct) {
  const mode = encryption?.mode;
  const signOutRow = `
        <div class="setting-item setting-item--actions">
          <button id="cloud-signout-btn" class="btn-secondary">${ct("signOut")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>`;

  if (mode === "choose") {
    // Nothing is preselected: the user decides, knowing what each choice means
    return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("chooseLabel")}</span>
            <span class="setting-description">${ct("chooseDesc")}</span>
          </div>
        </div>
        <div class="setting-item setting-item--full" role="radiogroup" aria-label="${ct("chooseLabel")}">
          <label class="setting-choice">
            <input type="radio" name="cloud-protection" value="encrypt" />
            <span class="setting-label">
              <span class="setting-name">${ct("optEncrypt")}</span>
              <span class="setting-description">${ct("optEncryptDesc")}</span>
            </span>
          </label>
          <label class="setting-choice">
            <input type="radio" name="cloud-protection" value="plain" />
            <span class="setting-label">
              <span class="setting-name">${ct("optPlain")}</span>
              <span class="setting-description">${ct("optPlainDesc")}</span>
            </span>
          </label>
        </div>
        <div id="cloud-encrypt-panel" class="sync-choice-panel setting-item--hidden">
          <div class="setting-item setting-item--full">
            <div class="setting-label">
              <span class="setting-description">${ct("setupDesc")}</span>
              <span class="setting-description"><strong>${ct("noRecovery")}</strong></span>
            </div>
          </div>
          <div class="setting-item">
            <label for="cloud-passphrase" class="setting-label"><span class="setting-name">${ct("passphraseLabel")}</span></label>
            <input type="password" id="cloud-passphrase" class="setting-control" autocomplete="new-password" />
          </div>
          <div class="setting-item">
            <label for="cloud-passphrase-confirm" class="setting-label"><span class="setting-name">${ct("passphraseConfirmLabel")}</span></label>
            <input type="password" id="cloud-passphrase-confirm" class="setting-control" autocomplete="new-password" />
          </div>
          <div class="setting-item setting-item--actions">
            <button id="cloud-setup-encryption-btn" class="btn-primary">${ct("setupBtn")}</button>
          </div>
        </div>
        <div id="cloud-plain-panel" class="sync-choice-panel setting-item--hidden">
          <div class="setting-item setting-item--full">
            <div class="setting-label">
              <span class="setting-description"><strong>${ct("plainWarning")}</strong></span>
            </div>
          </div>
          <div class="setting-item setting-item--actions">
            <button id="cloud-setup-plain-btn" class="btn-primary">${ct("setupPlainBtn")}</button>
          </div>
        </div>${signOutRow}`;
  }
  if (mode === "joinPlain") {
    return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("joinPlainLabel")}</span>
            <span class="setting-description">${ct("joinPlainDesc")}</span>
          </div>
        </div>
        <div class="setting-item setting-item--actions">
          <button id="cloud-join-plain-btn" class="btn-primary">${ct("joinPlainBtn")}</button>
          <button id="cloud-signout-btn" class="btn-secondary">${ct("signOut")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>`;
  }
  if (mode === "join") {
    return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("joinLabel")}</span>
            <span class="setting-description">${ct("joinDesc")}</span>
          </div>
        </div>
        <div class="setting-item">
          <label for="cloud-passphrase" class="setting-label"><span class="setting-name">${ct("passphraseLabel")}</span></label>
          <input type="password" id="cloud-passphrase" class="setting-control" autocomplete="current-password" />
        </div>
        <div class="setting-item setting-item--actions">
          <button id="cloud-join-encryption-btn" class="btn-primary">${ct("joinBtn")}</button>
          <button id="cloud-signout-btn" class="btn-secondary">${ct("signOut")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>`;
  }
  if (mode === "blocked") {
    return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("blockedLabel")}</span>
            <span class="setting-description">${ct("blockedDesc")}</span>
          </div>
        </div>${signOutRow}`;
  }
  // unknown: OneDrive could not be asked
  return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-name">${ct("unknownLabel")}</span>
            <span class="setting-description">${ct("unknownDesc")}</span>
            <span class="setting-description">${escapeHtml(encryption?.message || "")}</span>
          </div>
        </div>
        <div class="setting-item setting-item--actions">
          <button id="cloud-retry-btn" class="btn-primary">${ct("retry")}</button>
          <button id="cloud-signout-btn" class="btn-secondary">${ct("signOut")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>`;
}

function readyBody({ status }, ct) {
  const note = status.plain ? "plainNote" : "encryptedNote";
  return `${accountRows(status.account, ct)}
        <div class="setting-item setting-item--full">
          <div class="setting-label">
            <span class="setting-description">${ct(note)}</span>
          </div>
        </div>
        <div class="setting-item setting-item--actions">
          <button id="cloud-sync-now-btn" class="btn-primary">${ct("syncNow")}</button>
          <button id="cloud-test-btn" class="btn-secondary">${ct("testBtn")}</button>
          <button id="cloud-signout-btn" class="btn-secondary">${ct("signOut")}</button>
          <span id="cloud-status" class="setting-note"></span>
        </div>`;
}

export function renderCloudSection(state) {
  if (!state.cloud) return "";
  const { provider, status, encryption } = state.cloud;
  const ct = cloudT(provider);
  let body;
  if (!status.signedIn) body = signInBody(state.cloud, ct);
  else if (status.hasKey || status.plain || encryption?.mode === "ready")
    body = readyBody(state.cloud, ct);
  else body = passphraseBody(state.cloud, ct);
  return `
        <div class="sync-provider-settings" data-provider="${escapeHtml(provider.id)}" data-kind="cloud" data-label="${escapeHtml(provider.label)}" data-company="${escapeHtml(provider.company ?? "")}">
        <h4 class="settings-subheading">${t("settings.sections.cloud", { service: provider.label })}</h4>
        ${body}
        </div>`;
}

// ─── behaviour ───────────────────────────────────────────────────────────────

async function defaultDeps() {
  return {
    getService: async (providerId) =>
      (await import("../modules/sync_providers/syncProviderSetting.js")).loadCloudService(
        providerId,
      ),
    switchProvider: async (id) =>
      (await import("../modules/sync_providers/syncProviderSetting.js")).switchProvider(id),
    performSync: async (options) => (await import("../modules/sync.js")).performSync(options),
    ...(await import("./modals.js")),
  };
}

function announceAuthChange() {
  window.dispatchEvent(new CustomEvent("nextcloud-auth-changed"));
}

/**
 * Wire the picker and the cloud account section inside `container`.
 * @param {HTMLElement} container
 * @param {{ rerender: () => Promise<void>|void, deps?: object }} options
 *   `deps` replaces what talks to the rest of the app (tests); by default it is loaded on demand
 */
export function initSyncProviderSection(container, { rerender, deps = null }) {
  let loaded = deps;
  const get = async () => {
    loaded ??= await defaultDeps();
    return loaded;
  };
  const $ = (selector) => container.querySelector(selector);
  // Which cloud provider the section is for: the section says so itself
  // (the page has a block of the same class for Nextcloud, often in front of this one)
  const wrapper = $('.sync-provider-settings[data-kind="cloud"]');
  const provider = {
    id: wrapper?.dataset.provider ?? "",
    label: wrapper?.dataset.label ?? "",
    company: wrapper?.dataset.company ?? "",
  };
  const ct = cloudT(provider);
  const serviceOf = async () => (await get()).getService(provider.id);

  const say = (text, color) => {
    const status = $("#cloud-status");
    if (!status) return;
    status.textContent = text;
    status.style.color = color ?? "var(--color-text)";
  };
  const whileBusy = (btn, fn) => async () => {
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      await fn();
    } finally {
      btn.disabled = false;
    }
  };

  /** The service, or null after saying why not: a button that fails to get it must not just do nothing. */
  const serviceOrSay = async () => {
    try {
      return await serviceOf();
    } catch (error) {
      console.error(`[${provider.id}] could not load the service:`, error);
      say(`✗ ${error?.message ?? error}`, RED);
      return null;
    }
  };

  // ─── the picker ────────────────────────────────────────────────────────────
  const select = $("#sync-provider-select");
  if (select) {
    const current = select.value;
    select.addEventListener("change", async () => {
      const wanted = select.value;
      const wantedLabel = select.options[select.selectedIndex]?.textContent ?? wanted;
      const d = await get();
      const confirmed = await d.showConfirmDialog(
        t("settings.syncProvider.switchTitle"),
        t("settings.syncProvider.switchMsg", { name: wantedLabel }),
        t("settings.syncProvider.switchBtn"),
      );
      if (!confirmed) {
        select.value = current;
        return;
      }
      try {
        await d.switchProvider(wanted);
      } catch (error) {
        select.value = current;
        await d.showAlertDialog(
          t("settings.syncProvider.switchFailed"),
          error?.message ?? String(error),
        );
        return;
      }
      await rerender();
    });
  }

  // ─── signed out ────────────────────────────────────────────────────────────
  const signIn = $("#cloud-signin-btn");
  const cancel = $("#cloud-cancel-btn");
  signIn?.addEventListener("click", async () => {
    signIn.disabled = true;
    cancel?.classList.remove("setting-item--hidden");
    say(ct("waitingForBrowser"));
    try {
      // inside the try: a failure to even get the service must show, not leave a dead button
      const service = await serviceOf();
      await service.signIn();
      announceAuthChange();
      await rerender();
    } catch (error) {
      if (error?.code === "cancelled") say(ct("signInCancelled"), AMBER);
      else if (error?.code === "scope_missing") say(`✗ ${ct("scopeMissing")}`, RED);
      else if (error?.code === "not_configured") say(`✗ ${ct("notConfigured")}`, RED);
      else {
        console.error(`[${provider.id}] sign-in failed:`, error);
        say(`✗ ${error?.message ?? error}`, RED);
      }
      signIn.disabled = false;
      cancel?.classList.add("setting-item--hidden");
    }
  });
  cancel?.addEventListener("click", async () => {
    const service = await serviceOrSay();
    if (!service) return;
    await service.cancelSignIn();
  });

  $("#cloud-advanced-save-btn")?.addEventListener("click", async () => {
    const service = await serviceOrSay();
    if (!service) return;
    try {
      await service.saveConfig({
        clientId: $("#cloud-client-id").value,
        authority: $("#cloud-authority").value,
      });
      say(t("settings.onedrive.configSaved"), GREEN);
    } catch (error) {
      say(`✗ ${error?.message ?? error}`, RED);
    }
  });

  // ─── encrypting or not ─────────────────────────────────────────────────────
  // Each choice shows what it needs, and nothing is shown before the user has chosen
  for (const radio of container.querySelectorAll('input[name="cloud-protection"]')) {
    radio.addEventListener("change", () => {
      $("#cloud-encrypt-panel")?.classList.toggle(
        "setting-item--hidden",
        radio.value !== "encrypt",
      );
      $("#cloud-plain-panel")?.classList.toggle("setting-item--hidden", radio.value !== "plain");
      say("");
    });
  }

  const setupPlainBtn = $("#cloud-setup-plain-btn");
  setupPlainBtn?.addEventListener(
    "click",
    whileBusy(setupPlainBtn, async () => {
      const service = await serviceOrSay();
      if (!service) return;
      try {
        await service.setUpPlain();
      } catch (error) {
        if (error?.code === "already_set_up") {
          // Another device was first: this one follows what it chose
          await rerender();
          return;
        }
        say(`✗ ${error?.message ?? error}`, RED);
        return;
      }
      announceAuthChange();
      await rerender();
    }),
  );

  const joinPlainBtn = $("#cloud-join-plain-btn");
  joinPlainBtn?.addEventListener(
    "click",
    whileBusy(joinPlainBtn, async () => {
      const service = await serviceOrSay();
      if (!service) return;
      try {
        await service.joinPlain();
      } catch (error) {
        if (error?.code === "not_plain") {
          await rerender(); // the folder changed in the meantime: show what it is now
          return;
        }
        say(`✗ ${error?.message ?? error}`, RED);
        return;
      }
      announceAuthChange();
      await rerender();
    }),
  );

  // ─── the passphrase ────────────────────────────────────────────────────────
  const setupEncryptionBtn = $("#cloud-setup-encryption-btn");
  setupEncryptionBtn?.addEventListener(
    "click",
    whileBusy(setupEncryptionBtn, async () => {
      const passphrase = $("#cloud-passphrase").value;
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        say(ct("passphraseTooShort", { min: MIN_PASSPHRASE_LENGTH }), RED);
        return;
      }
      if (passphrase !== $("#cloud-passphrase-confirm").value) {
        say(ct("passphraseMismatch"), RED);
        return;
      }
      const service = await serviceOrSay();
      if (!service) return;
      try {
        await service.setUpEncryption(passphrase);
      } catch (error) {
        if (error?.code === "already_set_up") {
          // Another device was first: from here on this one only has to enter the passphrase
          await rerender();
          return;
        }
        say(`✗ ${error?.message ?? error}`, RED);
        return;
      }
      announceAuthChange();
      await rerender();
    }),
  );

  const joinEncryptionBtn = $("#cloud-join-encryption-btn");
  joinEncryptionBtn?.addEventListener(
    "click",
    whileBusy(joinEncryptionBtn, async () => {
      const service = await serviceOrSay();
      if (!service) return;
      try {
        await service.joinEncryption($("#cloud-passphrase").value);
      } catch (error) {
        say(
          error?.code === "wrong_passphrase"
            ? ct("wrongPassphrase")
            : `✗ ${error?.message ?? error}`,
          RED,
        );
        return;
      }
      announceAuthChange();
      await rerender();
    }),
  );

  $("#cloud-retry-btn")?.addEventListener("click", () => rerender());

  // ─── signed in ─────────────────────────────────────────────────────────────
  const syncNow = $("#cloud-sync-now-btn");
  syncNow?.addEventListener("click", async () => {
    const d = await get();
    await runManualSync({
      button: syncNow,
      statusEl: $("#cloud-status"),
      performSync: () => d.performSync({ silent: false }),
      t,
      labels: {
        syncing: ct("syncing"),
        skipped: ct("syncSkipped"),
        failed: (error) => ct("syncFailed", { message: error?.message ?? String(error) }),
      },
      formatComplete: (result) => {
        const conflicts =
          (result.conflicts?.notebooks?.length || 0) + (result.conflicts?.notes?.length || 0);
        return {
          text: ct("syncComplete", {
            uploaded:
              (result.uploaded?.notebooks?.uploaded ?? 0) + (result.uploaded?.notes?.uploaded ?? 0),
            downloaded:
              (result.downloaded?.notebooks?.length ?? 0) + (result.downloaded?.notes?.length ?? 0),
            conflicts,
          }),
          color: conflicts > 0 ? AMBER : GREEN,
        };
      },
    });
  });

  const test = $("#cloud-test-btn");
  test?.addEventListener("click", async () => {
    const service = await serviceOrSay();
    if (!service) return;
    test.disabled = true;
    say(ct("testing"));
    try {
      const result = await service.testConnection();
      if (result.success) {
        say(`✓ ${ct("testOk", { email: result.account?.email ?? "" })}`, GREEN);
      } else {
        const failed = result.steps.find((s) => !s.ok);
        const what = failed ? ct(`step.${failed.id}`) : "";
        say(`✗ ${what}: ${failed?.detail ?? result.error ?? ""}`, RED);
      }
    } catch (error) {
      say(`✗ ${error?.message ?? error}`, RED);
    } finally {
      test.disabled = false;
    }
  });

  $("#cloud-signout-btn")?.addEventListener("click", async () => {
    const d = await get();
    const confirmed = await d.showConfirmDialog(ct("signOut"), ct("signOutConfirm"), ct("signOut"));
    if (!confirmed) return;
    const service = await serviceOrSay();
    if (!service) return;
    await service.signOut();
    announceAuthChange();
    await rerender();
  });
}
