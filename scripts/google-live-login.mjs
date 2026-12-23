// Sign in to Google Drive once, by hand, for the live tests (not part of the app).
//
//   node scripts/google-live-login.mjs <token-file>
//
// The Desktop client's secret is read from the git-ignored secrets/google-desktop-client.json
// (the client's JSON from the Cloud Console), or from the file GOOGLE_CLIENT_JSON names, or
// from GOOGLE_DESKTOP_CLIENT_SECRET.
//
// Opens Google's sign-in in the default browser, receives the redirect on a
// loopback port (the same flow as the desktop app) and stores the login in
// <token-file>. The account must be a test user of the Cloud project while the
// consent screen is in Testing status. The live test then reuses the login:
//
//   GOOGLE_LIVE_TOKEN_FILE=<token-file> npx vitest run \
//     src/modules/sync_providers/googledrive/driveProvider.live.test.js
//
// In Testing status the login stops working after 7 days: sign in again.
// Keep the token file private: it holds a refresh token for the Google account.
//
// GOOGLE_LOGIN_HOST=localhost makes the redirect http://localhost:<port> instead of
// http://127.0.0.1:<port> (the app's desktop receiver uses localhost; this checks
// that Google accepts it).

import { spawn } from "node:child_process";
import http from "node:http";
import { createGoogleLiveSession } from "../src/modules/sync_providers/googledrive/liveTestSupport.js";

const tokenFile = process.argv[2];
if (!tokenFile) {
  console.error("Usage: node scripts/google-live-login.mjs <token-file>");
  process.exit(2);
}
const host = process.env.GOOGLE_LOGIN_HOST === "localhost" ? "localhost" : "127.0.0.1";

const server = http.createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const receiver = {
  redirectUri: `http://${host}:${port}`,
  wait: () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for the sign-in")),
        300_000,
      );
      server.on("request", (req, res) => {
        const url = new URL(req.url, `http://${host}:${port}`);
        if (!url.searchParams.has("code") && !url.searchParams.has("error")) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Signed in. You can close this tab.</h3>");
        clearTimeout(timer);
        resolve(url.toString());
      });
    }),
};

const openBrowser = async (url) => {
  console.log(`Opening the browser. If nothing opens, go to:\n${url}\n`);
  const command =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(command[0], command[1], { stdio: "ignore", detached: true }).unref();
};

const { auth } = createGoogleLiveSession(tokenFile);
try {
  const account = await auth.signIn({ receiver, openBrowser });
  console.log(`Signed in as ${account.email ?? account.name}. Login saved to ${tokenFile}`);
} catch (error) {
  console.error(`Sign-in failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  server.close();
}
process.exit(process.exitCode ?? 0);
