/**
 * The registry decides which SyncProvider the engine talks to, and answers
 * capability questions for the rest of the app (it never names a provider).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveProviderId,
  getProvider,
  listProviderIds,
  onProviderChange,
  providerHas,
  registerProvider,
  resetRegistryForTests,
  setActiveProviderId,
} from "./registry.js";
import { CAPABILITY_KEYS } from "./SyncProvider.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../secureStorage.js", () => ({
  getSecureCredential: vi.fn(async () => null),
  saveSecureCredential: vi.fn(async () => {}),
  deleteSecureCredential: vi.fn(async () => {}),
}));

function fakeProvider(id, overrides = {}) {
  const capabilities = Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, false]));
  const fn = async () => {};
  return {
    id,
    capabilities: { ...capabilities, ...overrides },
    isAuthenticated: fn,
    read: fn,
    write: fn,
    remove: fn,
    mkdir: fn,
    list: fn,
    listFolders: fn,
    listTree: fn,
    etagOf: fn,
  };
}

describe("provider registry", () => {
  beforeEach(() => resetRegistryForTests());

  it("uses Nextcloud until another provider is chosen", () => {
    expect(getActiveProviderId()).toBe("nextcloud");
    expect(getProvider().id).toBe("nextcloud");
  });

  it("returns the same instance for repeated calls, so provider state is kept", () => {
    expect(getProvider()).toBe(getProvider());
  });

  it("switches the active provider and tells listeners, once per change", () => {
    registerProvider("fake", () => fakeProvider("fake"));
    const listener = vi.fn();
    onProviderChange(listener);
    setActiveProviderId("fake");
    setActiveProviderId("fake");
    expect(getProvider().id).toBe("fake");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("fake", "nextcloud");
  });

  it("stops telling a listener that unsubscribed", () => {
    registerProvider("fake", () => fakeProvider("fake"));
    const listener = vi.fn();
    const unsubscribe = onProviderChange(listener);
    unsubscribe();
    setActiveProviderId("fake");
    expect(listener).not.toHaveBeenCalled();
  });

  it("refuses an id that no provider is registered for, and keeps the active one", () => {
    expect(() => setActiveProviderId("dropbox")).toThrow(/unknown sync provider/i);
    expect(getActiveProviderId()).toBe("nextcloud");
  });

  it("refuses to register something that is not shaped like a provider", () => {
    registerProvider("broken", () => ({ id: "broken" }));
    expect(() => getProvider("broken")).toThrow(/capability|method/i);
  });

  it("answers capability questions for the active provider", () => {
    registerProvider("plain", () => fakeProvider("plain", { conditionalWrite: true }));
    expect(providerHas("sharing")).toBe(true); // Nextcloud
    setActiveProviderId("plain");
    expect(providerHas("sharing")).toBe(false);
    expect(providerHas("conditionalWrite")).toBe(true);
  });

  it("treats a capability nobody declared as absent", () => {
    expect(providerHas("telepathy")).toBe(false);
  });

  it("lists the registered providers", () => {
    registerProvider("fake", () => fakeProvider("fake"));
    expect(listProviderIds()).toEqual(expect.arrayContaining(["nextcloud", "fake"]));
  });
});
