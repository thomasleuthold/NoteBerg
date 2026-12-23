/**
 * How the sign-in redirect gets back to the app: a loopback port on desktop (a
 * Rust command listens), a custom-scheme deep link on Android. Both hide behind
 * the same small interface: `redirectUri` and `wait()`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANDROID_REDIRECT_URI, createRedirectReceiver } from "./redirectReceiver.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("on desktop (loopback)", () => {
  function desktop(overrides = {}) {
    const invoke = vi.fn(async (command) => {
      if (command === "oauth_loopback_start") return { port: 53586 };
      if (command === "oauth_loopback_wait") return "http://localhost:53586/?code=abc&state=xyz";
      return null;
    });
    return { invoke, ...overrides };
  }

  it("asks the app for a free port and uses it in the redirect address", async () => {
    const { invoke } = desktop();
    const receiver = await createRedirectReceiver({ platform: "desktop", invoke });
    expect(receiver.redirectUri).toBe("http://localhost:53586");
    expect(invoke).toHaveBeenCalledWith("oauth_loopback_start");
  });

  it("waits for the redirect and gives the whole address", async () => {
    const { invoke } = desktop();
    const receiver = await createRedirectReceiver({
      platform: "desktop",
      invoke,
      timeoutMs: 120_000,
    });
    expect(await receiver.wait()).toBe("http://localhost:53586/?code=abc&state=xyz");
    expect(invoke).toHaveBeenCalledWith("oauth_loopback_wait", { timeoutSecs: 120 });
  });

  it("reports a timeout from the listener as code timeout", async () => {
    const invoke = vi.fn(async (command) => {
      if (command === "oauth_loopback_start") return { port: 1 };
      throw "timeout";
    });
    const receiver = await createRedirectReceiver({ platform: "desktop", invoke });
    await expect(receiver.wait()).rejects.toMatchObject({ code: "timeout" });
  });

  it("reports a cancel from the listener as code cancelled", async () => {
    const invoke = vi.fn(async (command) => {
      if (command === "oauth_loopback_start") return { port: 1 };
      throw "cancelled";
    });
    const receiver = await createRedirectReceiver({ platform: "desktop", invoke });
    await expect(receiver.wait()).rejects.toMatchObject({ code: "cancelled" });
  });

  it("can be cancelled from outside, which stops the listener", async () => {
    const { invoke } = desktop();
    const receiver = await createRedirectReceiver({ platform: "desktop", invoke });
    await receiver.cancel();
    expect(invoke).toHaveBeenCalledWith("oauth_loopback_cancel");
  });

  it("does not start when no port can be opened", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("address in use");
    });
    await expect(createRedirectReceiver({ platform: "desktop", invoke })).rejects.toThrow(
      /address in use/,
    );
  });
});

describe("on Android (deep link)", () => {
  function android({ current = null } = {}) {
    let handler = null;
    const unlisten = vi.fn();
    const deepLink = {
      onOpenUrl: vi.fn(async (fn) => {
        handler = fn;
        return unlisten;
      }),
      getCurrent: vi.fn(async () => current),
    };
    return { deepLink, unlisten, open: (urls) => handler(urls) };
  }

  it("uses the custom scheme the app registered", async () => {
    const receiver = await createRedirectReceiver({
      platform: "android",
      deepLink: android().deepLink,
    });
    expect(receiver.redirectUri).toBe(ANDROID_REDIRECT_URI);
    expect(ANDROID_REDIRECT_URI).toBe("eu.noteberg.app://oauth/microsoft");
  });

  it("takes the address of another provider (Google's reverse-client-ID scheme), and only its links", async () => {
    const google = "com.googleusercontent.apps.123-abc:/oauth2redirect";
    const { deepLink, open } = android();
    const receiver = await createRedirectReceiver({
      platform: "android",
      deepLink,
      androidRedirectUri: google,
    });
    expect(receiver.redirectUri).toBe(google);
    const waiting = receiver.wait();
    await vi.advanceTimersByTimeAsync(0);
    open(["eu.noteberg.app://oauth/microsoft?code=not-ours"]);
    open([`${google}?code=ours&state=s`]);
    expect(await waiting).toBe(`${google}?code=ours&state=s`);
  });

  it("resolves with the link that opened the app, and stops listening", async () => {
    const { deepLink, unlisten, open } = android();
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    const waiting = receiver.wait();
    await vi.advanceTimersByTimeAsync(0);
    open(["eu.noteberg.app://oauth/microsoft?code=abc&state=xyz"]);
    expect(await waiting).toBe("eu.noteberg.app://oauth/microsoft?code=abc&state=xyz");
    expect(unlisten).toHaveBeenCalled();
  });

  it("ignores links that are not the sign-in redirect", async () => {
    const { deepLink, open } = android();
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    const waiting = receiver.wait();
    await vi.advanceTimersByTimeAsync(0);
    open(["eu.noteberg.app://share/something", "https://example.com/?code=1"]);
    open(["eu.noteberg.app://oauth/microsoft?code=real"]);
    expect(await waiting).toBe("eu.noteberg.app://oauth/microsoft?code=real");
  });

  it("takes a link that arrived before it started listening", async () => {
    const { deepLink } = android({ current: ["eu.noteberg.app://oauth/microsoft?code=early"] });
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    expect(await receiver.wait()).toBe("eu.noteberg.app://oauth/microsoft?code=early");
  });

  it("ignores a stale link in getCurrent whose state does not match the current sign-in", async () => {
    const { deepLink, open } = android({
      current: ["eu.noteberg.app://oauth/microsoft?code=old&state=old-state"],
    });
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    const waiting = receiver.wait("new-state");
    await vi.advanceTimersByTimeAsync(0);
    open(["eu.noteberg.app://oauth/microsoft?code=fresh&state=new-state"]);
    expect(await waiting).toBe("eu.noteberg.app://oauth/microsoft?code=fresh&state=new-state");
  });

  it("takes a link from getCurrent when its state matches the current sign-in", async () => {
    const { deepLink } = android({
      current: ["eu.noteberg.app://oauth/microsoft?code=early&state=expected-state"],
    });
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    expect(await receiver.wait("expected-state")).toBe(
      "eu.noteberg.app://oauth/microsoft?code=early&state=expected-state",
    );
  });

  it("gives up after the timeout, with code timeout, and stops listening", async () => {
    const { deepLink, unlisten } = android();
    const receiver = await createRedirectReceiver({
      platform: "android",
      deepLink,
      timeoutMs: 60_000,
    });
    const waiting = receiver.wait();
    const outcome = expect(waiting).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(60_001);
    await outcome;
    expect(unlisten).toHaveBeenCalled();
  });

  it("can be cancelled, with code cancelled", async () => {
    const { deepLink } = android();
    const receiver = await createRedirectReceiver({ platform: "android", deepLink });
    const waiting = receiver.wait();
    const outcome = expect(waiting).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    await receiver.cancel();
    await outcome;
  });
});
