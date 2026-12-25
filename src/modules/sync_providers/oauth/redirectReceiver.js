/**
 * How the sign-in redirect gets back to the app.
 *
 *  - Desktop: the browser is sent to http://localhost:<port>. A Rust command
 *    (src-tauri/src/oauth.rs) listens on a free port and hands over the address
 *    it was called with.
 *  - Android: the browser is sent to a custom scheme the app registered
 *    (eu.noteberg.app://oauth/microsoft), which Android turns into a deep link;
 *    tauri-plugin-deep-link delivers it.
 *
 * Both give the same small interface: `redirectUri`, `wait()` (resolves with the
 * full redirect URL, or rejects with code "timeout" or "cancelled"), `cancel()`.
 * The platform pieces (`invoke`, `deepLink`) are passed in, so that all of this is
 * testable.
 */

export const ANDROID_REDIRECT_URI = "eu.noteberg.app://oauth/microsoft";
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** What the Rust listener rejects with when it stops without a redirect. */
function fromRust(rejection) {
  const text = String(rejection?.message ?? rejection);
  if (text === "timeout") return codedError("timeout", "The sign-in took too long");
  if (text === "cancelled") return codedError("cancelled", "The sign-in was cancelled");
  return rejection instanceof Error ? rejection : new Error(text);
}

/**
 * @param {object} options
 * @param {"desktop"|"android"} options.platform
 * @param {(command: string, args?: object) => Promise<any>} [options.invoke]  Tauri's invoke (desktop)
 * @param {{ onOpenUrl, getCurrent }} [options.deepLink]  tauri-plugin-deep-link (Android)
 * @param {number} [options.timeoutMs]
 * @param {string} [options.androidRedirectUri]  the custom-scheme address of the provider (default: Microsoft's)
 */
export async function createRedirectReceiver({
  platform,
  invoke,
  deepLink,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  androidRedirectUri = ANDROID_REDIRECT_URI,
}) {
  if (platform === "android") return androidReceiver({ deepLink, timeoutMs, androidRedirectUri });
  return desktopReceiver({ invoke, timeoutMs });
}

async function desktopReceiver({ invoke, timeoutMs }) {
  const { port } = await invoke("oauth_loopback_start");
  return {
    redirectUri: `http://localhost:${port}`,
    async wait() {
      try {
        return await invoke("oauth_loopback_wait", { timeoutSecs: Math.round(timeoutMs / 1000) });
      } catch (rejection) {
        throw fromRust(rejection);
      }
    },
    async cancel() {
      await invoke("oauth_loopback_cancel");
    },
  };
}

function androidReceiver({ deepLink, timeoutMs, androidRedirectUri }) {
  let stop = null; // ends a running wait() from outside
  return {
    redirectUri: androidRedirectUri,

    wait(expectedState = null) {
      return new Promise((resolve, reject) => {
        let finished = false;
        let unlisten = null;
        let timer = null;
        const finish = (settle, value) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          stop = null;
          Promise.resolve(unlisten).then((fn) => fn?.());
          settle(value);
        };
        const matching = (urls) => (urls ?? []).find((u) => u.startsWith(androidRedirectUri));
        const matchingState = (urls) =>
          (urls ?? []).find((u) => {
            if (!u.startsWith(androidRedirectUri)) return false;
            if (expectedState === null) return true;
            try {
              return new URL(u).searchParams.get("state") === expectedState;
            } catch {
              return false;
            }
          });

        stop = (error) => finish(reject, error);
        timer = setTimeout(
          () => finish(reject, codedError("timeout", "The sign-in took too long")),
          timeoutMs,
        );
        unlisten = deepLink.onOpenUrl((urls) => {
          const url = matching(urls);
          if (url) finish(resolve, url);
        });
        // The app may have been opened by the redirect before it was listening;
        // ignore stale launch URLs from an earlier sign-in via state matching.
        Promise.resolve(deepLink.getCurrent())
          .then((urls) => {
            const url = matchingState(urls);
            if (url) finish(resolve, url);
          })
          .catch(() => {});
      });
    },

    async cancel() {
      stop?.(codedError("cancelled", "The sign-in was cancelled"));
    },
  };
}
