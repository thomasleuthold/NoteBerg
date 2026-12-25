// Sign in to OneDrive once, by hand, for the live tests (not part of the app).
//
//   node scripts/onedrive-live-login.mjs <token-file>
//
// Opens the Microsoft sign-in in the default browser, receives the redirect on a
// loopback port (the same flow as the desktop app) and stores the login in
// <token-file>. The live test then reuses it:
//
//   ONEDRIVE_LIVE_TOKEN_FILE=<token-file> npx vitest run \
//     src/modules/sync_providers/onedrive/onedriveProvider.live.test.js
//
// Keep the file private: it holds a refresh token for the OneDrive account.

import { spawn } from "node:child_process";
import http from "node:http";
import { createLiveSession } from "../src/modules/sync_providers/onedrive/liveTestSupport.js";

const tokenFile = process.argv[2];
if (!tokenFile) {
  console.error("Usage: node scripts/onedrive-live-login.mjs <token-file>");
  process.exit(2);
}

const server = http.createServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const receiver = {
  redirectUri: `http://localhost:${port}`,
  wait: () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for the sign-in")),
        300_000,
      );
      server.on("request", (req, res) => {
        const url = new URL(req.url, `http://localhost:${port}`);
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
  console.log("Opening the browser. If nothing opens, go to:\n" + url + "\n");
  const command =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(command[0], command[1], { stdio: "ignore", detached: true }).unref();
};

const { auth } = createLiveSession(tokenFile);
try {
  const account = await auth.signIn({ receiver, openBrowser });
  console.log(`Signed in as ${account.email ?? account.name}. Login saved to ${tokenFile}`);
} finally {
  server.close();
}
process.exit(0);
