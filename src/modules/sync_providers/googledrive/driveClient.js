/**
 * Requests to the Google Drive API: the login (bearer token, renewed once on a
 * 401) and patience, both from the shared client (../onedrive/graphClient.js),
 * plus what is Drive's own:
 *
 *  - Drive says "too fast" with a 403 (`rateLimitExceeded`, `userRateLimitExceeded`,
 *    `sharingRateLimitExceeded`) as well as with a 429. Both are waited out. A 403
 *    for another reason (`storageQuotaExceeded`, `insufficientPermissions`) is an
 *    answer and returned as it is.
 *  - Errors carry Google's reason (`error.code`), not only the HTTP status.
 */

import { createGraphClient } from "../onedrive/graphClient.js";

const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "sharingRateLimitExceeded",
]);

/** The first error reason and message of a Drive error answer; empty values when it is not one. */
async function errorOf(response) {
  try {
    const copy = typeof response.clone === "function" ? response.clone() : response;
    const body = await copy.json();
    return {
      reason: body?.error?.errors?.[0]?.reason ?? null,
      message: body?.error?.message ?? "",
    };
  } catch {
    return { reason: null, message: "" };
  }
}

async function isRateLimited(response) {
  if (response.status !== 403) return false;
  return RATE_LIMIT_REASONS.has((await errorOf(response)).reason);
}

/**
 * @param {Parameters<typeof createGraphClient>[0]} options  same as the shared client
 */
export function createDriveClient(options) {
  const client = createGraphClient({ ...options, isRetryable: isRateLimited });

  /** An Error for an unsuccessful answer, with the HTTP status and Google's reason as `code`. */
  async function failure(response, what) {
    const { reason, message } = await errorOf(response);
    const error = new Error(
      `${what}: ${response.status}${reason ? ` ${reason}` : ""}${message ? ` - ${message}` : ""}`,
    );
    error.status = response.status;
    error.code = reason;
    return error;
  }

  return { send: client.send, failure, errorOf };
}
