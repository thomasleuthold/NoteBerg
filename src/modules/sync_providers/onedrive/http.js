/**
 * The HTTP client the OneDrive provider and its sign-in use.
 *
 * The Tauri HTTP plugin adds the webview's Origin to every request, and
 * Microsoft's token endpoint then refuses it as a cross-origin browser call
 * (AADSTS90023, found on Android). The plugin's `unsafe-headers` feature lets a
 * caller pass an empty Origin, which removes the header; that is all this does.
 *
 * @param {(url: string, init?: object) => Promise<Response>} fetchImpl the plugin's fetch
 */
export function noOriginFetch(fetchImpl) {
  return (url, init = {}) => fetchImpl(url, { ...init, headers: { ...init.headers, Origin: "" } });
}
