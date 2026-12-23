/**
 * Which SyncProvider the sync engine talks to.
 *
 * Pure: no storage and no UI. The choice is persisted by syncProviderSetting.js,
 * which calls setActiveProviderId at startup. The rest of the app asks
 * `providerHas("sharing")`, never "is this Nextcloud".
 */

import { setProviderAllowsSharing } from "../sharing/enabled.js";
import { createNextcloudProvider } from "./nextcloud/nextcloudProvider.js";
import { assertProvider } from "./SyncProvider.js";

export const DEFAULT_PROVIDER_ID = "nextcloud";

/** id -> () => SyncProvider */
const factories = new Map();
/** id -> SyncProvider (created on first use, so provider state such as caches survives) */
const instances = new Map();
const listeners = new Set();
let activeId = DEFAULT_PROVIDER_ID;

function registerBuiltins() {
  factories.set("nextcloud", () => createNextcloudProvider());
}
registerBuiltins();

/** Add a provider. Registering an id again replaces it (and drops its instance). */
export function registerProvider(id, factory) {
  factories.set(id, factory);
  instances.delete(id);
}

export function listProviderIds() {
  return [...factories.keys()];
}

export function getActiveProviderId() {
  return activeId;
}

/** @returns {import("./SyncProvider.js").SyncProvider} */
export function getProvider(id = activeId) {
  let provider = instances.get(id);
  if (!provider) {
    const factory = factories.get(id);
    if (!factory) throw new Error(`Unknown sync provider: ${id}`);
    provider = assertProvider(factory());
    instances.set(id, provider);
  }
  return provider;
}

export function setActiveProviderId(id) {
  if (!factories.has(id)) throw new Error(`Unknown sync provider: ${id}`);
  if (id === activeId) return;
  const previous = activeId;
  activeId = id;
  for (const listener of [...listeners]) listener(id, previous);
}

/** @returns {() => void} unsubscribe */
export function onProviderChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Sharing follows the provider: only a provider with the capability can share
setProviderAllowsSharing(() => providerHas("sharing"));

/** Does the active provider have this capability? An undeclared one counts as absent. */
export function providerHas(capability) {
  return getProvider().capabilities[capability] === true;
}

/** Back to the start state, for tests. */
export function resetRegistryForTests() {
  factories.clear();
  instances.clear();
  listeners.clear();
  registerBuiltins();
  activeId = DEFAULT_PROVIDER_ID;
}
