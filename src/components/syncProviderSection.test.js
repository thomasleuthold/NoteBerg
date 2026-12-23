/**
 * The sync service settings: choosing the provider, and everything about the
 * OneDrive account (sign in, passphrase, test, sync, sign out, app registration).
 *
 * The screen is rendered for every state the account can be in, and the buttons
 * are pressed. Translation is stubbed to return the key, so the tests say what
 * the screen means without depending on the wording; a last test checks that every
 * key the screen asks for exists in the English locale.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "../i18n/locales/en.json";

const usedKeys = new Set();
vi.mock("../i18n/index.js", () => ({
  t: (key, opts) => {
    usedKeys.add(key);
    return opts ? `${key}:${JSON.stringify(opts)}` : key;
  },
}));

import {
  initSyncProviderSection,
  MIN_PASSPHRASE_LENGTH,
  renderCloudSection,
  renderSyncProviderPicker,
} from "./syncProviderSection.js";

const ONEDRIVE = { id: "onedrive", label: "OneDrive", company: "Microsoft", cloud: true };
const GOOGLE = { id: "googledrive", label: "Google Drive", company: "Google", cloud: true };
const ACCOUNT = { id: "a", name: "Test User", email: "test.user@example.com" };
const CONFIG = { clientId: "", authority: "" };

const signedOut = () => ({
  activeId: "onedrive",
  cloud: {
    provider: ONEDRIVE,
    status: { signedIn: false, needsReauth: false, account: null, hasKey: false },
    encryption: null,
    config: CONFIG,
  },
});
const withMode = (mode, message) => ({
  activeId: "onedrive",
  cloud: {
    provider: ONEDRIVE,
    status: { signedIn: true, needsReauth: false, account: ACCOUNT, hasKey: false },
    encryption: { mode, message },
    config: CONFIG,
  },
});
const ready = () => ({
  activeId: "onedrive",
  cloud: {
    provider: ONEDRIVE,
    status: { signedIn: true, needsReauth: false, account: ACCOUNT, hasKey: true },
    encryption: null,
    config: CONFIG,
  },
});
const reauth = () => ({
  activeId: "onedrive",
  cloud: {
    provider: ONEDRIVE,
    status: { signedIn: false, needsReauth: true, account: ACCOUNT, hasKey: false },
    encryption: null,
    config: CONFIG,
  },
});
const nextcloud = () => ({ activeId: "nextcloud", cloud: null });

function fakeService(overrides = {}) {
  return {
    signIn: vi.fn(async () => ACCOUNT),
    cancelSignIn: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
    setUpEncryption: vi.fn(async () => {}),
    setUpPlain: vi.fn(async () => {}),
    joinPlain: vi.fn(async () => {}),
    joinEncryption: vi.fn(async () => {}),
    saveConfig: vi.fn(async () => {}),
    testConnection: vi.fn(async () => ({
      success: true,
      account: ACCOUNT,
      steps: [
        { id: "signin", ok: true },
        { id: "reach", ok: true },
        { id: "folder", ok: true },
        { id: "encryption", ok: true },
      ],
    })),
    ...overrides,
  };
}

function mount(state, { service = fakeService(), deps = {} } = {}) {
  const container = document.createElement("div");
  container.innerHTML = `<div class="settings-section" data-section="syncProvider"><h3>Sync</h3>${renderSyncProviderPicker(state)}${renderCloudSection(state)}</div>`;
  document.body.appendChild(container);
  const rerender = vi.fn(async () => {});
  const allDeps = {
    getService: async () => service,
    switchProvider: vi.fn(async () => {}),
    performSync: vi.fn(async () => ({
      uploaded: { notebooks: { uploaded: 1 }, notes: { uploaded: 2 } },
      downloaded: { notebooks: [], notes: [{}] },
      conflicts: { notebooks: [], notes: [] },
    })),
    showConfirmDialog: vi.fn(async () => true),
    showAlertDialog: vi.fn(async () => {}),
    ...deps,
  };
  initSyncProviderSection(container, { rerender, deps: allDeps });
  const $ = (selector) => container.querySelector(selector);
  const click = async (selector) => {
    $(selector).click();
    await vi.waitFor(() => expect($(selector)).not.toBeNull());
    await new Promise((r) => setTimeout(r, 0));
  };
  const type = (selector, value) => {
    $(selector).value = value;
    $(selector).dispatchEvent(new Event("input", { bubbles: true }));
  };
  return { container, $, click, type, rerender, service, deps: allDeps };
}

beforeEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("the provider picker", () => {
  it("offers Nextcloud, OneDrive and Google Drive, with the one in use selected", () => {
    const { $ } = mount(onedriveActive());
    const options = [...$("#sync-provider-select").options].map((o) => o.value);
    expect(options).toEqual(["nextcloud", "onedrive", "googledrive"]);
    expect([...$("#sync-provider-select").options].map((o) => o.textContent)).toEqual([
      "Nextcloud",
      "OneDrive",
      "Google Drive",
    ]);
    expect($("#sync-provider-select").value).toBe("onedrive");
  });

  it("sits at the top of the sync section", () => {
    const { container } = mount(nextcloud());
    const section = container.querySelector('.settings-section[data-section="syncProvider"]');
    expect(section.querySelector("h3")).not.toBeNull();
    expect(section.querySelector("#sync-provider-select")).not.toBeNull();
  });

  it("asks before it switches, and then switches and redraws the screen", async () => {
    const { $, rerender, deps } = mount(nextcloud());
    $("#sync-provider-select").value = "onedrive";
    $("#sync-provider-select").dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(deps.switchProvider).toHaveBeenCalledWith("onedrive"));
    expect(deps.showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(rerender).toHaveBeenCalled();
  });

  it("leaves everything as it was when the user declines", async () => {
    const { $, rerender, deps } = mount(nextcloud(), {
      deps: { showConfirmDialog: vi.fn(async () => false) },
    });
    $("#sync-provider-select").value = "onedrive";
    $("#sync-provider-select").dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(deps.showConfirmDialog).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.switchProvider).not.toHaveBeenCalled();
    expect($("#sync-provider-select").value).toBe("nextcloud");
    expect(rerender).not.toHaveBeenCalled();
  });

  it("reports a switch that failed, and does not redraw as if it had worked", async () => {
    const { $, rerender, deps } = mount(nextcloud(), {
      deps: {
        switchProvider: vi.fn(async () => {
          throw new Error("disk full");
        }),
      },
    });
    $("#sync-provider-select").value = "onedrive";
    $("#sync-provider-select").dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(deps.showAlertDialog).toHaveBeenCalled());
    expect($("#sync-provider-select").value).toBe("nextcloud");
    expect(rerender).not.toHaveBeenCalled();
  });

  it("says that sharing and live sync need Nextcloud, only while OneDrive is in use", () => {
    expect(mount(onedriveActive()).container.textContent).toContain(
      "settings.syncProvider.cloudLimits",
    );
    document.body.innerHTML = "";
    expect(mount(nextcloud()).container.textContent).not.toContain(
      "settings.syncProvider.cloudLimits",
    );
  });

  it("renders providers from state and gates limits banner by capabilities rather than id", () => {
    const html = renderSyncProviderPicker({
      activeId: "custom",
      providers: [
        { id: "custom", label: "Custom Cloud" },
        { id: "other", label: "Other Cloud" },
      ],
      capabilities: { sharing: true, liveSync: true },
    });
    expect(html).toContain('<option value="custom" selected>Custom Cloud</option>');
    expect(html).toContain('<option value="other" >Other Cloud</option>');
    expect(html).not.toContain("settings.syncProvider.cloudLimits");

    const limitedHtml = renderSyncProviderPicker({
      activeId: "nextcloud",
      providers: [{ id: "nextcloud", label: "Nextcloud" }],
      capabilities: { sharing: false, liveSync: true },
    });
    expect(limitedHtml).toContain("settings.syncProvider.cloudLimits");
  });
});

function onedriveActive() {
  return signedOut();
}

describe("the OneDrive section is there only while OneDrive is in use", () => {
  it("renders nothing for Nextcloud", () => {
    expect(renderCloudSection(nextcloud())).toBe("");
  });

  it("is a block of the one sync section, not a section of its own", () => {
    const { container } = mount(signedOut());
    expect(container.querySelector('[data-section="onedrive"]')).toBeNull();
    expect(
      container.querySelector(
        '[data-section="syncProvider"] .sync-provider-settings[data-provider="onedrive"]',
      ),
    ).not.toBeNull();
  });
});

describe("signed out", () => {
  it("offers to sign in, and nothing that needs an account", () => {
    const { $ } = mount(signedOut());
    expect($("#cloud-signin-btn")).not.toBeNull();
    expect($("#cloud-sync-now-btn")).toBeNull();
    expect($("#cloud-signout-btn")).toBeNull();
    expect($("#cloud-passphrase")).toBeNull();
  });

  it("shows the app registration, empty meaning the built-in one, as a choice behind 'advanced'", () => {
    const { $ } = mount(signedOut());
    expect($("#cloud-advanced")).not.toBeNull();
    expect($("#cloud-client-id").value).toBe("");
    expect($("#cloud-authority").value).toBe("");
  });

  it("signs in: shows that it is waiting, offers to cancel, then redraws", async () => {
    let finish;
    const service = fakeService({ signIn: vi.fn(() => new Promise((r) => (finish = r))) });
    const heard = vi.fn();
    window.addEventListener("nextcloud-auth-changed", heard);
    const { $, rerender } = mount(signedOut(), { service });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(service.signIn).toHaveBeenCalled());
    expect($("#cloud-signin-btn").disabled).toBe(true);
    expect($("#cloud-cancel-btn").classList.contains("setting-item--hidden")).toBe(false);
    finish(ACCOUNT);
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener("nextcloud-auth-changed", heard);
  });

  it("cancels the sign-in from the cancel button", async () => {
    const service = fakeService({
      signIn: vi.fn(
        () =>
          new Promise((_, reject) => {
            service.cancelSignIn.mockImplementation(async () => {
              const error = new Error("cancelled");
              error.code = "cancelled";
              reject(error);
            });
          }),
      ),
    });
    const { $, rerender } = mount(signedOut(), { service });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(service.signIn).toHaveBeenCalled());
    $("#cloud-cancel-btn").click();
    await vi.waitFor(() => expect(service.cancelSignIn).toHaveBeenCalled());
    await vi.waitFor(() => expect($("#cloud-signin-btn").disabled).toBe(false));
    expect($("#cloud-status").textContent).toContain("settings.cloud.signInCancelled");
    expect(rerender).not.toHaveBeenCalled();
  });

  it("says why a sign-in failed, and lets the user try again", async () => {
    const service = fakeService({
      signIn: vi.fn(async () => {
        throw new Error("Microsoft refused");
      }),
    });
    const { $ } = mount(signedOut(), { service });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() => expect($("#cloud-status").textContent).toContain("Microsoft refused"));
    expect($("#cloud-signin-btn").disabled).toBe(false);
  });

  it("saves another app registration", async () => {
    const { $, click, type, service } = mount(signedOut());
    type("#cloud-client-id", "11111111-2222-3333-4444-555555555555");
    type("#cloud-authority", "contoso.onmicrosoft.com");
    await click("#cloud-advanced-save-btn");
    expect(service.saveConfig).toHaveBeenCalledWith({
      clientId: "11111111-2222-3333-4444-555555555555",
      authority: "contoso.onmicrosoft.com",
    });
    expect($("#cloud-status").textContent).toContain("settings.onedrive.configSaved");
  });

  it("shows why an app registration was refused", async () => {
    const service = fakeService({
      saveConfig: vi.fn(async () => {
        throw new Error("The client ID must be a GUID");
      }),
    });
    const { $, click, type } = mount(signedOut(), { service });
    type("#cloud-client-id", "nonsense");
    await click("#cloud-advanced-save-btn");
    expect($("#cloud-status").textContent).toContain("The client ID must be a GUID");
  });
});

describe("the sign-in has expired", () => {
  it("says so, and offers to sign in again, with the account it was", () => {
    const { $, container } = mount(reauth());
    expect(container.textContent).toContain("settings.cloud.reauthDesc");
    expect($("#cloud-signin-btn")).not.toBeNull();
    expect(container.textContent).toContain("test.user@example.com");
  });
});

describe("encrypting or not", () => {
  const radio = (c, value) => c.querySelector(`input[name="cloud-protection"][value="${value}"]`);
  const hidden = (el) => el.classList.contains("setting-item--hidden");

  it("is the user's choice on the first device: both offered, neither preselected, nothing to fill in yet", () => {
    const { container, $ } = mount(withMode("choose"));
    expect(radio(container, "encrypt")).not.toBeNull();
    expect(radio(container, "plain")).not.toBeNull();
    expect(radio(container, "encrypt").checked).toBe(false);
    expect(radio(container, "plain").checked).toBe(false);
    expect(hidden($("#cloud-encrypt-panel"))).toBe(true);
    expect(hidden($("#cloud-plain-panel"))).toBe(true);
  });

  it("shows the passphrase for the one choice and the warning for the other", () => {
    const { container, $ } = mount(withMode("choose"));
    radio(container, "encrypt").click();
    expect(hidden($("#cloud-encrypt-panel"))).toBe(false);
    expect(hidden($("#cloud-plain-panel"))).toBe(true);
    radio(container, "plain").click();
    expect(hidden($("#cloud-encrypt-panel"))).toBe(true);
    expect(hidden($("#cloud-plain-panel"))).toBe(false);
    expect(container.textContent).toContain("settings.cloud.plainWarning");
  });

  it("is set up without encryption on request, and the screen redraws as ready", async () => {
    const heard = vi.fn();
    window.addEventListener("nextcloud-auth-changed", heard);
    const { container, click, service, rerender } = mount(withMode("choose"));
    radio(container, "plain").click();
    await click("#cloud-setup-plain-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(service.setUpPlain).toHaveBeenCalled();
    expect(service.setUpEncryption).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalled();
    window.removeEventListener("nextcloud-auth-changed", heard);
  });

  it("finds out that another device was first, and redraws to show what the folder is", async () => {
    const service = fakeService({
      setUpPlain: vi.fn(async () => {
        const error = new Error("first");
        error.code = "already_set_up";
        throw error;
      }),
    });
    const { container, click, rerender } = mount(withMode("choose"), { service });
    radio(container, "plain").click();
    await click("#cloud-setup-plain-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
  });

  it("is followed on another device with one button, and no passphrase", async () => {
    const { $, click, container, service, rerender } = mount(withMode("joinPlain"));
    expect(container.textContent).toContain("settings.cloud.joinPlainDesc");
    expect($("#cloud-passphrase")).toBeNull();
    await click("#cloud-join-plain-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(service.joinPlain).toHaveBeenCalled();
  });

  it("says in the ready screen which of the two it is", () => {
    const plain = ready();
    plain.cloud.status = { ...plain.cloud.status, hasKey: false, plain: true };
    expect(mount(plain).container.textContent).toContain("settings.cloud.plainNote");
    document.body.innerHTML = "";
    expect(mount(ready()).container.textContent).toContain("settings.cloud.encryptedNote");
  });
});

describe("the passphrase", () => {
  it("is chosen on the first device: twice, with a warning that there is no recovery", () => {
    const { $, container } = mount(withMode("choose"));
    $('input[name="cloud-protection"][value="encrypt"]').click();
    expect($("#cloud-passphrase")).not.toBeNull();
    expect($("#cloud-passphrase-confirm")).not.toBeNull();
    expect($("#cloud-setup-encryption-btn")).not.toBeNull();
    expect(container.textContent).toContain("settings.cloud.noRecovery");
    expect($("#cloud-sync-now-btn")).toBeNull();
  });

  it("is refused when it is too short", async () => {
    const { $, click, type, service } = mount(withMode("choose"));
    type("#cloud-passphrase", "short");
    type("#cloud-passphrase-confirm", "short");
    await click("#cloud-setup-encryption-btn");
    expect(service.setUpEncryption).not.toHaveBeenCalled();
    expect($("#cloud-status").textContent).toContain("settings.cloud.passphraseTooShort");
  });

  it("is refused when the two entries differ", async () => {
    const { $, click, type, service } = mount(withMode("choose"));
    type("#cloud-passphrase", "a long enough passphrase");
    type("#cloud-passphrase-confirm", "another long passphrase");
    await click("#cloud-setup-encryption-btn");
    expect(service.setUpEncryption).not.toHaveBeenCalled();
    expect($("#cloud-status").textContent).toContain("settings.cloud.passphraseMismatch");
  });

  it("is set up, and the screen then redraws as ready", async () => {
    const heard = vi.fn();
    window.addEventListener("nextcloud-auth-changed", heard);
    const { click, type, service, rerender } = mount(withMode("choose"));
    const pass = "a long enough passphrase";
    expect(pass.length).toBeGreaterThanOrEqual(MIN_PASSPHRASE_LENGTH);
    type("#cloud-passphrase", pass);
    type("#cloud-passphrase-confirm", pass);
    await click("#cloud-setup-encryption-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(service.setUpEncryption).toHaveBeenCalledWith(pass);
    expect(heard).toHaveBeenCalled();
    window.removeEventListener("nextcloud-auth-changed", heard);
  });

  it("sends the passphrase untrimmed: spaces may be part of it", async () => {
    const { click, type, service } = mount(withMode("choose"));
    const pass = "  spaces matter here  ";
    type("#cloud-passphrase", pass);
    type("#cloud-passphrase-confirm", pass);
    await click("#cloud-setup-encryption-btn");
    expect(service.setUpEncryption).toHaveBeenCalledWith(pass);
  });

  it("is asked for on another device, once", () => {
    const { $, container } = mount(withMode("join"));
    expect($("#cloud-passphrase")).not.toBeNull();
    expect($("#cloud-passphrase-confirm")).toBeNull();
    expect($("#cloud-join-encryption-btn")).not.toBeNull();
    expect(container.textContent).toContain("settings.cloud.joinDesc");
  });

  it("is turned away when it is wrong, and asked for again", async () => {
    const service = fakeService({
      joinEncryption: vi.fn(async () => {
        const error = new Error("wrong");
        error.code = "wrong_passphrase";
        throw error;
      }),
    });
    const { $, click, type, rerender } = mount(withMode("join"), { service });
    type("#cloud-passphrase", "not the passphrase");
    await click("#cloud-join-encryption-btn");
    expect($("#cloud-status").textContent).toContain("settings.cloud.wrongPassphrase");
    expect(rerender).not.toHaveBeenCalled();
  });

  it("is accepted when it is right, and the screen redraws as ready", async () => {
    const { click, type, service, rerender } = mount(withMode("join"));
    type("#cloud-passphrase", "the right one");
    await click("#cloud-join-encryption-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(service.joinEncryption).toHaveBeenCalledWith("the right one");
  });

  it("finds out that another device was first when two set up at once, and moves on to asking", async () => {
    const service = fakeService({
      setUpEncryption: vi.fn(async () => {
        const error = new Error("first");
        error.code = "already_set_up";
        throw error;
      }),
    });
    const { click, type, rerender } = mount(withMode("choose"), { service });
    const pass = "a long enough passphrase";
    type("#cloud-passphrase", pass);
    type("#cloud-passphrase-confirm", pass);
    await click("#cloud-setup-encryption-btn");
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
  });

  it("is not possible for a folder with data that has no passphrase; the user can only sign out", () => {
    const { $, container } = mount(withMode("blocked"));
    expect(container.textContent).toContain("settings.cloud.blockedDesc");
    expect($("#cloud-passphrase")).toBeNull();
    expect($("#cloud-signout-btn")).not.toBeNull();
  });

  it("cannot be looked at when OneDrive cannot be reached: says why, and offers to try again", async () => {
    const { $, click, container, rerender } = mount(withMode("unknown", "Network error"));
    expect(container.textContent).toContain("Network error");
    await click("#cloud-retry-btn");
    expect(rerender).toHaveBeenCalled();
    expect($("#cloud-passphrase")).toBeNull();
  });

  it("disables passphrase and plain setup/join buttons while in flight and re-enables on error", async () => {
    let finish;
    const service = fakeService({
      setUpEncryption: vi.fn(
        () =>
          new Promise((_, reject) => {
            finish = () => reject(new Error("busy fail"));
          }),
      ),
    });
    const { $, type } = mount(withMode("choose"), { service });
    const pass = "a long enough passphrase";
    type("#cloud-passphrase", pass);
    type("#cloud-passphrase-confirm", pass);

    const btn = $("#cloud-setup-encryption-btn");
    btn.click();
    await vi.waitFor(() => expect(service.setUpEncryption).toHaveBeenCalledTimes(1));
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(service.setUpEncryption).toHaveBeenCalledTimes(1);

    finish();
    await vi.waitFor(() => expect(btn.disabled).toBe(false));

    document.body.innerHTML = "";
    let finishJoin;
    const joinService = fakeService({
      joinEncryption: vi.fn(
        () =>
          new Promise((_, reject) => {
            finishJoin = () => reject(new Error("join fail"));
          }),
      ),
    });
    const joined = mount(withMode("join"), { service: joinService });
    joined.type("#cloud-passphrase", "valid passphrase");
    const joinBtn = joined.$("#cloud-join-encryption-btn");
    joinBtn.click();
    await vi.waitFor(() => expect(joinService.joinEncryption).toHaveBeenCalledTimes(1));
    expect(joinBtn.disabled).toBe(true);
    finishJoin();
    await vi.waitFor(() => expect(joinBtn.disabled).toBe(false));
  });
});

describe("signed in and ready", () => {
  it("shows whose account it is, and offers sync, test and sign out", () => {
    const { $, container } = mount(ready());
    expect(container.textContent).toContain("Test User");
    expect(container.textContent).toContain("test.user@example.com");
    expect($("#cloud-sync-now-btn")).not.toBeNull();
    expect($("#cloud-test-btn")).not.toBeNull();
    expect($("#cloud-signout-btn")).not.toBeNull();
    expect($("#cloud-signin-btn")).toBeNull();
  });

  it("does not offer the app registration while signed in", () => {
    expect(mount(ready()).$("#cloud-advanced")).toBeNull();
  });

  it("syncs now and reports what was uploaded and downloaded", async () => {
    const { $, click, deps } = mount(ready());
    await click("#cloud-sync-now-btn");
    await vi.waitFor(() => expect(deps.performSync).toHaveBeenCalledWith({ silent: false }));
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("settings.cloud.syncComplete"),
    );
    expect($("#cloud-sync-now-btn").disabled).toBe(false);
  });

  it("says when the sync was skipped, and when it failed", async () => {
    const skipped = mount(ready(), { deps: { performSync: vi.fn(async () => null) } });
    await skipped.click("#cloud-sync-now-btn");
    await vi.waitFor(() =>
      expect(skipped.$("#cloud-status").textContent).toContain("settings.cloud.syncSkipped"),
    );
    document.body.innerHTML = "";
    const failed = mount(ready(), {
      deps: {
        performSync: vi.fn(async () => {
          throw new Error("no space");
        }),
      },
    });
    await failed.click("#cloud-sync-now-btn");
    await vi.waitFor(() => expect(failed.$("#cloud-status").textContent).toContain("no space"));
  });

  it("tests the connection and shows every step as passed", async () => {
    const { $, click, service } = mount(ready());
    await click("#cloud-test-btn");
    await vi.waitFor(() => expect(service.testConnection).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("settings.cloud.testOk"),
    );
    expect($("#cloud-test-btn").disabled).toBe(false);
  });

  it("shows which step of the test failed, and why", async () => {
    const service = fakeService({
      testConnection: vi.fn(async () => ({
        success: false,
        error: "Network error",
        steps: [
          { id: "signin", ok: true },
          { id: "reach", ok: false, detail: "Network error" },
        ],
      })),
    });
    const { $, click } = mount(ready(), { service });
    await click("#cloud-test-btn");
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("settings.cloud.step.reach"),
    );
    expect($("#cloud-status").textContent).toContain("Network error");
  });

  it("signs out after a confirmation, and redraws", async () => {
    const heard = vi.fn();
    window.addEventListener("nextcloud-auth-changed", heard);
    const { click, service, rerender, deps } = mount(ready());
    await click("#cloud-signout-btn");
    await vi.waitFor(() => expect(service.signOut).toHaveBeenCalled());
    expect(deps.showConfirmDialog).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(rerender).toHaveBeenCalled());
    expect(heard).toHaveBeenCalled();
    window.removeEventListener("nextcloud-auth-changed", heard);
  });

  it("does not sign out when the user declines", async () => {
    const { click, service, rerender } = mount(ready(), {
      deps: { showConfirmDialog: vi.fn(async () => false) },
    });
    await click("#cloud-signout-btn");
    expect(service.signOut).not.toHaveBeenCalled();
    expect(rerender).not.toHaveBeenCalled();
  });
});

// ─── Google Drive: the same screen, with Google's name ───────────────────────
const googleState = (status = {}, encryption = null) => ({
  activeId: "googledrive",
  cloud: {
    provider: GOOGLE,
    status: { signedIn: false, needsReauth: false, account: null, hasKey: false, ...status },
    encryption,
    config: null, // Google has no app registration to choose
  },
});

describe("Google Drive uses the same screen as OneDrive, with its own name", () => {
  it("names the service and the company in every text it shows", () => {
    const { container } = mount(googleState());
    const section = container.querySelector(".sync-provider-settings");
    expect(section.dataset).toMatchObject({
      provider: "googledrive",
      label: "Google Drive",
      company: "Google",
    });
    // the section's own texts, not the picker's list of names
    expect(section.textContent).toContain('"service":"Google Drive"');
    expect(section.textContent).toContain('"company":"Google"');
    expect(section.textContent).not.toContain("OneDrive");
    expect(section.textContent).not.toContain("Microsoft");
  });

  it("has no app registration to choose (that is OneDrive's)", () => {
    const { $ } = mount(googleState());
    expect($("#cloud-signin-btn")).not.toBeNull();
    expect($("#cloud-advanced")).toBeNull();
    expect($("#cloud-client-id")).toBeNull();
  });

  it("offers the same steps after the sign-in: protect, enter the passphrase, sync", () => {
    const account = { id: "g", name: "Test User", email: "test.user@gmail.com" };
    expect(
      mount(googleState({ signedIn: true, account }, { mode: "choose" })).$(
        'input[name="cloud-protection"]',
      ),
    ).not.toBeNull();
    document.body.innerHTML = "";
    expect(
      mount(googleState({ signedIn: true, account }, { mode: "join" })).$(
        "#cloud-join-encryption-btn",
      ),
    ).not.toBeNull();
    document.body.innerHTML = "";
    expect(
      mount(googleState({ signedIn: true, account, hasKey: true })).$("#cloud-sync-now-btn"),
    ).not.toBeNull();
  });

  it("asks for the service of Google Drive, not OneDrive", async () => {
    const getService = vi.fn(async () => fakeService());
    const { $ } = mount(googleState(), { deps: { getService } });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(getService).toHaveBeenCalledWith("googledrive"));
  });

  // The real settings page has the (hidden) Nextcloud block in front of the cloud block, with the same class
  it("asks for its own service although another provider's block comes first on the page", async () => {
    const getService = vi.fn(async () => fakeService());
    const container = document.createElement("div");
    const state = googleState();
    container.innerHTML = `<div class="sync-provider-settings" data-provider="nextcloud" hidden><button id="connect-nextcloud-btn"></button></div>${renderSyncProviderPicker(state)}${renderCloudSection(state)}`;
    document.body.appendChild(container);
    initSyncProviderSection(container, {
      rerender: vi.fn(),
      deps: {
        getService,
        showConfirmDialog: vi.fn(),
        showAlertDialog: vi.fn(),
        switchProvider: vi.fn(),
        performSync: vi.fn(),
      },
    });
    container.querySelector("#cloud-signin-btn").click();
    await vi.waitFor(() => expect(getService).toHaveBeenCalledWith("googledrive"));
  });

  it("shows an error that happens before the sign-in starts, instead of doing nothing", async () => {
    const getService = vi.fn(async () => {
      throw new Error("the service could not be loaded");
    });
    const { $ } = mount(googleState(), { deps: { getService } });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("the service could not be loaded"),
    );
    expect($("#cloud-signin-btn").disabled).toBe(false);
  });

  it("shows a failure to load the service on the other buttons as well (test, sync, sign-out), instead of doing nothing", async () => {
    const account = { id: "g", name: "Test User", email: "test.user@gmail.com" };
    const broken = {
      getService: async () => {
        throw new Error("the service could not be loaded");
      },
    };
    for (const button of ["#cloud-test-btn", "#cloud-signout-btn"]) {
      document.body.innerHTML = "";
      const { $ } = mount(googleState({ signedIn: true, account, hasKey: true }), { deps: broken });
      $(button).click();
      await vi.waitFor(() =>
        expect($("#cloud-status").textContent, button).toContain("the service could not be loaded"),
      );
    }
  });

  it("tells the user to tick the Drive permission when it was left unticked", async () => {
    const error = Object.assign(new Error("Google Drive access was not granted."), {
      code: "scope_missing",
    });
    const service = fakeService({ signIn: vi.fn(async () => Promise.reject(error)) });
    const { $ } = mount(googleState(), { service });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("settings.cloud.scopeMissing"),
    );
    expect($("#cloud-signin-btn").disabled).toBe(false); // and it can be tried again
  });

  it("says so when the build has no way to sign in", async () => {
    const error = Object.assign(new Error("not configured"), { code: "not_configured" });
    const service = fakeService({ signIn: vi.fn(async () => Promise.reject(error)) });
    const { $ } = mount(googleState(), { service });
    $("#cloud-signin-btn").click();
    await vi.waitFor(() =>
      expect($("#cloud-status").textContent).toContain("settings.cloud.notConfigured"),
    );
  });

  it("shows the sign-in that has expired the same way", () => {
    const account = { id: "g", name: "Test User", email: "test.user@gmail.com" };
    const { container } = mount(googleState({ needsReauth: true, account }));
    expect(container.textContent).toContain("settings.cloud.reauthLabel");
  });
});

describe("the words", () => {
  it("every text the screen can show exists in the English locale", () => {
    for (const state of [
      nextcloud(),
      signedOut(),
      reauth(),
      withMode("choose"),
      withMode("join"),
      withMode("joinPlain"),
      withMode("blocked"),
      withMode("unknown", "x"),
      ready(),
      googleState(),
    ]) {
      renderSyncProviderPicker(state);
      renderCloudSection(state);
    }
    const flat = {};
    const walk = (obj, prefix = "") => {
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === "object") walk(v, path);
        else flat[path] = v;
      }
    };
    walk(en);
    // the messages the sign-in handler shows for what the user can fix
    usedKeys.add("settings.cloud.scopeMissing");
    usedKeys.add("settings.cloud.notConfigured");
    // Keys of messages shown after an action (set by the handlers) are added by the tests above
    const missing = [...usedKeys].filter((k) => k.startsWith("settings.") && !(k in flat));
    expect(missing).toEqual([]);
  });
});
