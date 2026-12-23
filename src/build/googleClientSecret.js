/**
 * Build time only (used by vite.config.js): where the Google Desktop client's secret comes
 * from. It is not in version control. The developer copies the client's JSON file
 * (downloaded from the Cloud Console) to the git-ignored `secrets/google-desktop-client.json`
 * of the repository; the build reads the secret from there and embeds it in the
 * Windows/desktop bundle. (Google calls the secret of a Desktop client "not confidential",
 * it is in every copy of the app anyway; the point is to keep it out of version control and
 * out of chat.)
 *
 * Order: VITE_GOOGLE_DESKTOP_CLIENT_SECRET (a CI that has just the secret), else the file
 * GOOGLE_CLIENT_JSON names (an override; skipped when that file does not exist), else the
 * file in `secrets/`. A file of another
 * client is NOT used: embedding the wrong secret would only turn into a confusing
 * "invalid_client" at the user's first sign-in.
 */
import { readFileSync } from "node:fs";

/** Where the Desktop client's JSON goes, relative to the repository root (git-ignored). */
export const GOOGLE_SECRET_FILE = "secrets/google-desktop-client.json";

function unreadable(error, where) {
  const missing = error?.code === "ENOENT";
  return {
    secret: "",
    note: missing
      ? `there is no file at ${where} (copy the Desktop client's JSON from the Cloud Console to ${GOOGLE_SECRET_FILE}; it is git-ignored)`
      : `could not read ${where} (${error?.code ?? error?.message})`,
  };
}

/**
 * @param {object} options
 * @param {Record<string, string|undefined>} options.env
 * @param {string} options.expectedClientId  the Desktop client the app signs in with
 * @param {string} options.defaultPath  the file used when GOOGLE_CLIENT_JSON is not set
 * @param {(path: string, encoding: "utf8") => string} [options.readFile]
 * @returns {{ secret: string, note: string|null }}  `note`: why there is no secret (never the secret)
 */
export function resolveGoogleDesktopSecret({
  env,
  expectedClientId,
  defaultPath,
  readFile = readFileSync,
}) {
  if (env.VITE_GOOGLE_DESKTOP_CLIENT_SECRET) {
    return { secret: env.VITE_GOOGLE_DESKTOP_CLIENT_SECRET, note: null };
  }
  const readJson = (file) => JSON.parse(readFile(file, "utf8"));
  const override = env.GOOGLE_CLIENT_JSON || null;
  let path = override ?? defaultPath;

  let file;
  try {
    file = readJson(path);
  } catch (error) {
    if (override && error?.code === "ENOENT") {
      // The override is not there (a drive that is not mounted): the repository file is next
      path = defaultPath;
      try {
        file = readJson(path);
      } catch (second) {
        return unreadable(second, `${override} and ${defaultPath}`);
      }
    } else return unreadable(error, path);
  }
  const client = file?.installed ?? file?.web;
  if (!client?.client_secret) return { secret: "", note: `${path} has no client_secret` };
  if (client.client_id !== expectedClientId) {
    return {
      secret: "",
      note: `${path} is the file of another OAuth client (${client.client_id}), not the Desktop client ${expectedClientId}`,
    };
  }
  return { secret: client.client_secret, note: null };
}
