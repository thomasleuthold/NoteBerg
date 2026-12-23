/**
 * Requests to Microsoft Graph (and to the pre-signed addresses it hands out),
 * with the two things every call needs:
 *
 *  - the login: a bearer token from the token store, renewed once and repeated
 *    when OneDrive answers 401;
 *  - patience: 429 and server errors are retried, waiting as long as Retry-After
 *    says, else with a growing wait, up to a limit. Anything else (404, 409, 412)
 *    is an answer, not a failure, and is returned as it is.
 */

/** Answers that may pass on their own. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After as milliseconds: whole seconds, or an HTTP date. null when absent or unreadable. */
function retryAfterMs(response, now) {
  const raw = response.headers?.get?.("Retry-After");
  if (raw === null || raw === undefined || raw === "") return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now()) : null;
}

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<Response>} options.http  sends no Origin header
 * @param {{ getAccessToken(o?: {forceRefresh?: boolean}): Promise<string> }} options.tokenStore
 * @param {number} [options.retryDelayMs]  first wait when the server gives none; doubles each time
 * @param {number} [options.maxRetries]
 * @param {number} [options.maxRetryAfterMs]  cap on server-requested or backoff retry delays (default 60s)
 * @param {() => number} [options.random]  source of [0, 1) randomness for backoff jitter
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 * @param {(response: Response) => Promise<boolean>|boolean} [options.isRetryable]  also retry this
 *   answer (the Drive client uses it for the 403s that mean "too fast")
 */
export function createGraphClient({
  http,
  tokenStore,
  retryDelayMs = 1000,
  maxRetries = 4,
  maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
  random = Math.random,
  sleep = defaultSleep,
  now = Date.now,
  isRetryable = null,
}) {
  /**
   * @param {string} method
   * @param {string} url
   * @param {{ headers?: object, body?: any, auth?: boolean }} [options]  `auth: false` for
   *   pre-signed addresses (downloads, upload sessions), which must not get a login header
   * @returns {Promise<Response>} the last answer, successful or not
   */
  async function send(method, url, { headers = {}, body, auth = true } = {}) {
    let forceRefresh = false;
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const sentHeaders = { ...headers };
      if (auth) {
        const token = await tokenStore.getAccessToken({ forceRefresh });
        sentHeaders.Authorization = `Bearer ${token}`;
      }
      forceRefresh = false;
      const response = await http(url, { method, headers: sentHeaders, body });

      if (response.status === 401 && auth && !renewed) {
        renewed = true;
        forceRefresh = true;
        attempt--; // a renewed login is not a retry of a failure
        continue;
      }
      if (
        attempt < maxRetries &&
        (RETRY_STATUSES.has(response.status) || (isRetryable && (await isRetryable(response))))
      ) {
        const retryAfter = retryAfterMs(response, now);
        if (retryAfter !== null) {
          if (retryAfter > maxRetryAfterMs) return response;
          await sleep(retryAfter);
          continue;
        }
        const base = retryDelayMs * 2 ** attempt;
        const delay = Math.min(maxRetryAfterMs, Math.round(base * (0.75 + 0.5 * random())));
        await sleep(delay);
        continue;
      }
      return response;
    }
  }

  /** An Error for an unsuccessful answer, with the HTTP status and Graph's error code. */
  async function failure(response, what) {
    let code = null;
    let detail = "";
    try {
      const body = await response.json();
      code = body?.error?.code ?? null;
      detail = body?.error?.message ?? "";
      // Graph's own words are often just "Invalid request"; the inner error and the request id
      // are what tells a failure apart (and what Microsoft support asks for)
      const inner = body?.error?.innerError;
      if (inner) detail += ` [${inner.code ?? ""} ${inner["request-id"] ?? ""}]`.trimEnd();
    } catch {
      // not JSON
    }
    const error = new Error(
      `${what}: ${response.status}${code ? ` ${code}` : ""}${detail ? ` - ${detail}` : ""}`,
    );
    error.status = response.status;
    error.code = code;
    return error;
  }

  return { send, failure };
}
