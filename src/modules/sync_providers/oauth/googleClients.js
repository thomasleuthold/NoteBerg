/**
 * The OAuth clients of the Google Cloud project "noteberg": client IDs only (they are not
 * secrets). Plain data with no imports, so that the Vite config can read it too.
 *
 * Two clients in one project, so that Windows and Android share one app data folder:
 *  - Desktop: loopback redirect; Google wants its client secret in the token request. The
 *    secret is NOT here: the build takes it from the file `GOOGLE_CLIENT_JSON` names
 *    (src/build/googleClientSecret.js), so it never enters the repository.
 *  - Android: package eu.noteberg.app and its signing key's SHA-1 (the same for the
 *    sideloaded APK and Play App Signing); no secret.
 */
export const GOOGLE_DESKTOP_CLIENT_ID =
  "322315681991-dgntpvpe16ka2d2fu163ctb6ru8ek3kp.apps.googleusercontent.com";
export const GOOGLE_ANDROID_CLIENT_ID =
  "322315681991-c66l5jmofqcaciabebinm0t3d2h73o0b.apps.googleusercontent.com";

/**
 * Where Google sends the browser back to on Android: the reverse of the Android client's ID
 * as a URL scheme. (ASSUMED, to be confirmed on a phone: that Google accepts this scheme for
 * an Android client. It is registered with the deep-link plugin in tauri.conf.json.)
 */
export const GOOGLE_ANDROID_REDIRECT_SCHEME = `com.googleusercontent.apps.${GOOGLE_ANDROID_CLIENT_ID.replace(".apps.googleusercontent.com", "")}`;
export const GOOGLE_ANDROID_REDIRECT_URI = `${GOOGLE_ANDROID_REDIRECT_SCHEME}:/oauth2redirect`;
