import { describe, expect, it, vi } from "vitest";
import { CAPABILITY_KEYS, wrapProvider } from "./SyncProvider.js";

function base(over = {}) {
  const fn = async () => {};
  return {
    id: "x",
    capabilities: Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, false])),
    isAuthenticated: async () => true,
    read: fn,
    write: fn,
    remove: fn,
    mkdir: fn,
    list: fn,
    listFolders: fn,
    listTree: fn,
    etagOf: fn,
    ...over,
  };
}

describe("wrapProvider", () => {
  it("forwards the optional getUserId and disconnect of a fixed provider", async () => {
    const inner = base({ getUserId: vi.fn(async () => "u"), disconnect: vi.fn(async () => {}) });
    const wrapped = wrapProvider(inner);
    expect(await wrapped.getUserId()).toBe("u");
    await wrapped.disconnect();
    expect(inner.disconnect).toHaveBeenCalled();
  });

  it("forwards getUserId through a resolver, to whichever provider it answers with now", async () => {
    let current = base({ getUserId: async () => "first" });
    const wrapped = wrapProvider(() => current);
    expect(await wrapped.getUserId()).toBe("first");
    current = base({ getUserId: async () => "second" });
    expect(await wrapped.getUserId()).toBe("second");
  });

  it("answers null when a resolved provider has no account to name", async () => {
    expect(await wrapProvider(() => base()).getUserId()).toBeNull();
  });

  it("lets overrides win over forwarding", async () => {
    const wrapped = wrapProvider(base({ read: async () => "inner" }), { read: async () => "own" });
    expect(await wrapped.read()).toBe("own");
  });
});
