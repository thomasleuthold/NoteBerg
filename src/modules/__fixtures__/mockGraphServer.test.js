/**
 * Self-tests of the Microsoft Graph / OneDrive mock. Every behaviour pinned here
 * is something the real service was seen to do (the spike, 2026-11-23, on a
 * personal account, from Windows and Android) or is documented by Microsoft; the
 * comment names which. The mock is only worth anything if these hold.
 */
import { describe, expect, it } from "vitest";
import { MockGraphServer } from "./mockGraphServer.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
const APPROOT = `${GRAPH}/me/drive/special/approot`;
const item = (path, suffix = "") =>
  `${APPROOT}:/${path.split("/").map(encodeURIComponent).join("/")}:${suffix}`;

function setup() {
  const clock = { t: Date.UTC(2026, 10, 23, 12, 0, 0) };
  const server = new MockGraphServer({ now: () => clock.t });
  const { access_token } = server.issueTokens();
  const call = (method, url, { headers = {}, body } = {}) =>
    server.handle(url, {
      method,
      headers: { Authorization: `Bearer ${access_token}`, ...headers },
      body,
    });
  return { server, clock, call, access_token };
}

const json = async (response) => response.json();

const ITEMS = "https://graph.microsoft.com/v1.0/me/drive/items";
/** Creates a folder the way the real service accepts it: through the parent's id. */
async function mkChild(call, parentPath, name) {
  const parent = await json(await call("GET", item(parentPath)));
  return call("POST", `${ITEMS}/${encodeURIComponent(parent.id)}/children`, {
    body: JSON.stringify({ name, folder: {} }),
  });
}

describe("Graph: authentication", () => {
  it("answers 401 InvalidAuthenticationToken without a token or with an expired one", async () => {
    const { server, clock } = setup();
    const none = await server.handle(`${GRAPH}/me`, { method: "GET", headers: {} });
    expect(none.status).toBe(401);
    expect((await json(none)).error.code).toBe("InvalidAuthenticationToken");

    const { access_token } = server.issueTokens();
    clock.t += 3600 * 1000;
    const expired = await server.handle(`${GRAPH}/me`, {
      method: "GET",
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(expired.status).toBe(401);
  });

  it("answers /me with the account", async () => {
    const { call } = setup();
    const me = await json(await call("GET", `${GRAPH}/me`));
    expect(me.userPrincipalName).toBe("test.user@example.com");
  });
});

describe("Graph: the app folder", () => {
  it("is /drive/root:/Apps/NoteBerg and exists as soon as it is asked for (seen in the spike)", async () => {
    const { call } = setup();
    const response = await call("GET", APPROOT);
    expect(response.status).toBe(200);
    const root = await json(response);
    expect(root.name).toBe("NoteBerg");
    expect(root.parentReference.path).toBe("/drive/root:/Apps");
    expect(root.folder).toBeDefined();
  });
});

describe("Graph: writing files", () => {
  it("creates a file with 201, an etag shaped {guid},N, and its parents (seen in the spike)", async () => {
    const { call } = setup();
    const response = await call("PUT", item("spike/hello.txt", "/content"), { body: "hello" });
    expect(response.status).toBe(201);
    const created = await json(response);
    expect(created.eTag).toMatch(/^"\{[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}\},1"$/);
    expect(created.cTag).toMatch(/^"c:\{[0-9A-F-]{36}\},1"$/);
    expect(created.size).toBe(5);
    expect((await call("GET", item("spike"))).status).toBe(200); // the folder came with it
  });

  it("answers 200 and counts the etag up when a file is written again", async () => {
    const { call } = setup();
    const first = await json(await call("PUT", item("a.txt", "/content"), { body: "1" }));
    const second = await call("PUT", item("a.txt", "/content"), { body: "2" });
    expect(second.status).toBe(200);
    const next = await json(second);
    expect(next.eTag.endsWith(',2"')).toBe(true);
    expect(next.eTag.split(",")[0]).toBe(first.eTag.split(",")[0]); // same item, new version
  });

  it("answers 412 for a wrong If-Match and changes nothing, 200 for the right one (seen in the spike)", async () => {
    const { server, call } = setup();
    activeServer = server;
    const created = await json(await call("PUT", item("a.txt", "/content"), { body: "v1" }));
    const wrong = await call("PUT", item("a.txt", "/content"), {
      headers: { "If-Match": '"bogus"' },
      body: "bad",
    });
    expect(wrong.status).toBe(412);
    expect((await json(wrong)).error.code).toBe("preconditionFailed");
    const right = await call("PUT", item("a.txt", "/content"), {
      headers: { "If-Match": created.eTag },
      body: "v2",
    });
    expect(right.status).toBe(200);
    const download = await json(await call("GET", item("a.txt")));
    expect(await (await fetchDownload(download)).text()).toBe("v2");
  });

  it("answers 409 nameAlreadyExists for conflictBehavior=fail on an existing file (documented)", async () => {
    const { call } = setup();
    await call("PUT", item("a.txt", "/content"), { body: "1" });
    const response = await call(
      "PUT",
      `${item("a.txt", "/content")}?@microsoft.graph.conflictBehavior=fail`,
      {
        body: "2",
      },
    );
    expect(response.status).toBe(409);
    expect((await json(response)).error.code).toBe("nameAlreadyExists");
  });

  it("treats names case-insensitively and lists them as first written (OneDrive behaviour)", async () => {
    const { call } = setup();
    await call("PUT", item("Notes/Alpha.json", "/content"), { body: "x" });
    expect((await call("GET", item("notes/alpha.json"))).status).toBe(200);
    const second = await call("PUT", item("notes/ALPHA.json", "/content"), { body: "y" });
    expect(second.status).toBe(200); // the same file, not a second one
    const list = await json(await call("GET", item("Notes", "/children")));
    expect(list.value.map((i) => i.name)).toEqual(["Alpha.json"]);
  });
});

let activeServer = null;
async function fetchDownload(meta) {
  return activeServer.handle(meta["@microsoft.graph.downloadUrl"], { method: "GET", headers: {} });
}

describe("Graph: reading files", () => {
  it("gives metadata with eTag, size, lastModifiedDateTime and a download URL", async () => {
    const { server, call } = setup();
    activeServer = server;
    await call("PUT", item("a.txt", "/content"), { body: "hello" });
    const meta = await json(await call("GET", item("a.txt")));
    expect(meta.size).toBe(5);
    expect(meta.lastModifiedDateTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(meta.file).toBeDefined();
    expect(meta["@microsoft.graph.downloadUrl"]).toMatch(/^https:\/\//);
  });

  it("serves the exact bytes from the download URL, without an Authorization header", async () => {
    const { server, call } = setup();
    activeServer = server;
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 37 + 200) % 256);
    await call("PUT", item("b.bin", "/content"), { body: new Blob([bytes]) });
    const meta = await json(await call("GET", item("b.bin")));
    const download = await fetchDownload(meta);
    expect(download.status).toBe(200);
    expect(Array.from(new Uint8Array(await (await download.blob()).arrayBuffer()))).toEqual(
      Array.from(bytes),
    );
  });

  it("answers 404 itemNotFound for a file that is not there", async () => {
    const { call } = setup();
    const response = await call("GET", item("nope.txt"));
    expect(response.status).toBe(404);
    expect((await json(response)).error.code).toBe("itemNotFound");
  });
});

describe("Graph: folders", () => {
  it("lists files and folders with @odata.etag, and pages with @odata.nextLink (documented)", async () => {
    const { server, call } = setup();
    for (let i = 0; i < 5; i++) await call("PUT", item(`d/f${i}.txt`, "/content"), { body: "x" });
    await mkChild(call, "d", "sub");
    server.setPageSize(2);
    const names = [];
    let url = item("d", "/children");
    let pages = 0;
    while (url) {
      const page = await json(await call("GET", url));
      pages++;
      for (const entry of page.value) {
        expect(entry["@odata.etag"]).toBe(entry.eTag);
        names.push(entry.name);
      }
      url = page["@odata.nextLink"];
    }
    expect(pages).toBe(3);
    expect(names.sort()).toEqual(["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "sub"]);
  });

  it("answers 404 for the children of a folder that is not there", async () => {
    const { call } = setup();
    expect((await call("GET", item("missing", "/children"))).status).toBe(404);
  });

  it("refuses creating a folder through a path address with 400 invalidRequest (measured on the real OneDrive)", async () => {
    const { call } = setup();
    await call("PUT", item("p/x.txt", "/content"), { body: "x" });
    for (const body of [
      { name: "sub", folder: {} },
      { name: "sub", folder: {}, "@microsoft.graph.conflictBehavior": "fail" },
    ]) {
      const response = await call("POST", item("p", "/children"), { body: JSON.stringify(body) });
      expect(response.status).toBe(400);
      expect((await json(response)).error.code).toBe("invalidRequest");
    }
  });

  it("creates a folder through the parent's item id: 201, 409 nameAlreadyExists when it exists", async () => {
    const { call } = setup();
    await call("PUT", item("p/x.txt", "/content"), { body: "x" });
    expect((await mkChild(call, "p", "sub")).status).toBe(201);
    const again = await mkChild(call, "p", "sub");
    expect(again.status).toBe(409);
    expect((await json(again)).error.code).toBe("nameAlreadyExists");
    expect((await call("GET", `${ITEMS}/no-such-id/children`)).status).toBe(404);
  });

  it("deletes with 204, answers 404 for what is gone, and takes a folder's children with it", async () => {
    const { call } = setup();
    await call("PUT", item("d/a.txt", "/content"), { body: "x" });
    await call("PUT", item("d/e/b.txt", "/content"), { body: "x" });
    expect((await call("DELETE", item("d"))).status).toBe(204);
    expect((await call("GET", item("d/a.txt"))).status).toBe(404);
    expect((await call("GET", item("d/e/b.txt"))).status).toBe(404);
    expect((await call("DELETE", item("d"))).status).toBe(404);
  });
});

describe("Graph: upload sessions (documented)", () => {
  const KiB320 = 327_680;
  async function startSession(call, path) {
    const response = await call("POST", item(path, "/createUploadSession"), {
      body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
    });
    expect(response.status).toBe(200);
    return (await json(response)).uploadUrl;
  }
  const put = (server, url, start, bytes, total) =>
    server.handle(url, {
      method: "PUT",
      headers: {
        "Content-Length": String(bytes.length),
        "Content-Range": `bytes ${start}-${start + bytes.length - 1}/${total}`,
      },
      body: new Blob([bytes]),
    });

  it("takes chunks in order and answers 202 until the last one, then 201 with the item", async () => {
    const { server, call } = setup();
    const total = KiB320 * 2 + 1000;
    const data = Uint8Array.from({ length: total }, (_, i) => (i * 13) % 256);
    const url = await startSession(call, "big.bin");
    expect((await put(server, url, 0, data.slice(0, KiB320), total)).status).toBe(202);
    expect((await put(server, url, KiB320, data.slice(KiB320, KiB320 * 2), total)).status).toBe(
      202,
    );
    const last = await put(server, url, KiB320 * 2, data.slice(KiB320 * 2), total);
    expect(last.status).toBe(201);
    expect((await json(last)).size).toBe(total);
    activeServer = server;
    const meta = await json(await call("GET", item("big.bin")));
    const back = new Uint8Array(await (await (await fetchDownload(meta)).blob()).arrayBuffer());
    expect(back.length).toBe(total);
    expect(back[KiB320 + 5]).toBe(data[KiB320 + 5]);
  });

  it("refuses a chunk that does not continue where the last one ended (416)", async () => {
    const { server, call } = setup();
    const url = await startSession(call, "big.bin");
    const total = KiB320 * 3;
    await put(server, url, 0, new Uint8Array(KiB320), total);
    const skipped = await put(server, url, KiB320 * 2, new Uint8Array(KiB320), total);
    expect(skipped.status).toBe(416);
  });

  it("refuses a chunk in the middle whose size is not a multiple of 320 KiB (400)", async () => {
    const { server, call } = setup();
    const url = await startSession(call, "big.bin");
    const response = await put(server, url, 0, new Uint8Array(1000), KiB320 * 2);
    expect(response.status).toBe(400);
  });
});

describe("Graph: faults", () => {
  it("answers 429 with Retry-After when told to throttle (documented)", async () => {
    const { server, call } = setup();
    server.failNext({ status: 429, retryAfter: 7 });
    const response = await call("GET", APPROOT);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("7");
    expect((await call("GET", APPROOT)).status).toBe(200);
  });
});

describe("Microsoft identity: authorization code with PKCE", () => {
  const CLIENT = "7660dd53-859a-4bbf-837b-e74f1ef2454b";
  const REDIRECT = "http://localhost:53586";
  const TOKEN = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";

  async function codeFor(server, { verifier = "v".repeat(43), redirect = REDIRECT } = {}) {
    const { sha256b64url } = await import("./mockGraphServer.js");
    const url = new URL("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize");
    url.search = new URLSearchParams({
      client_id: CLIENT,
      response_type: "code",
      redirect_uri: redirect,
      scope: "Files.ReadWrite.AppFolder offline_access User.Read",
      code_challenge: await sha256b64url(verifier),
      code_challenge_method: "S256",
      state: "st1",
    });
    const result = server.authorize(url.toString());
    return { result, verifier };
  }
  const exchange = (server, params, headers = {}) =>
    server.handle(TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ client_id: CLIENT, ...params }).toString(),
    });

  it("redirects to the app with the code and the state", async () => {
    const { server } = setup();
    const { result } = await codeFor(server);
    const redirected = new URL(result.redirectUrl);
    expect(redirected.origin).toBe(REDIRECT);
    expect(redirected.searchParams.get("state")).toBe("st1");
    expect(redirected.searchParams.get("code")).toBeTruthy();
  });

  it("exchanges the code for tokens: a refresh token, expires_in 3599, scope without offline_access (seen)", async () => {
    const { server } = setup();
    const { result, verifier } = await codeFor(server);
    const code = new URL(result.redirectUrl).searchParams.get("code");
    const response = await exchange(server, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(response.status).toBe(200);
    const tokens = await json(response);
    expect(tokens.expires_in).toBe(3599);
    expect(tokens.scope).toBe("Files.ReadWrite.AppFolder User.Read");
    expect(tokens.refresh_token).toBeTruthy();
    expect(tokens.access_token).toBeTruthy();
  });

  it("refuses the code with the wrong verifier, the wrong redirect, or a second time", async () => {
    const { server } = setup();
    const a = await codeFor(server);
    const codeA = new URL(a.result.redirectUrl).searchParams.get("code");
    const wrongVerifier = await exchange(server, {
      grant_type: "authorization_code",
      code: codeA,
      redirect_uri: REDIRECT,
      code_verifier: "w".repeat(43),
    });
    expect(wrongVerifier.status).toBe(400);
    expect((await json(wrongVerifier)).error).toBe("invalid_grant");

    const b = await codeFor(server);
    const codeB = new URL(b.result.redirectUrl).searchParams.get("code");
    const wrongRedirect = await exchange(server, {
      grant_type: "authorization_code",
      code: codeB,
      redirect_uri: "http://localhost:1",
      code_verifier: b.verifier,
    });
    expect(wrongRedirect.status).toBe(400);

    const c = await codeFor(server);
    const codeC = new URL(c.result.redirectUrl).searchParams.get("code");
    const params = {
      grant_type: "authorization_code",
      code: codeC,
      redirect_uri: REDIRECT,
      code_verifier: c.verifier,
    };
    expect((await exchange(server, params)).status).toBe(200);
    expect((await exchange(server, params)).status).toBe(400);
  });

  it("refuses a token request that carries an Origin header, with AADSTS90023 (seen on Android)", async () => {
    const { server } = setup();
    const { result, verifier } = await codeFor(server);
    const code = new URL(result.redirectUrl).searchParams.get("code");
    const response = await exchange(
      server,
      { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier },
      { Origin: "http://tauri.localhost" },
    );
    expect(response.status).toBe(400);
    const body = await json(response);
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toMatch(/AADSTS90023: Cross-origin token redemption/);
  });

  it("rotates the refresh token on every refresh, and the old one stops working (seen: rotated true)", async () => {
    const { server } = setup();
    const first = server.issueTokens();
    const response = await exchange(server, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(response.status).toBe(200);
    const second = await json(response);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const reuse = await exchange(server, {
      grant_type: "refresh_token",
      refresh_token: first.refresh_token,
    });
    expect(reuse.status).toBe(400);
    expect((await json(reuse)).error).toBe("invalid_grant");
  });

  it("lets a user decline: the redirect carries error=access_denied and the state", async () => {
    const { server } = setup();
    server.declineNextConsent();
    const { result } = await codeFor(server);
    const redirected = new URL(result.redirectUrl);
    expect(redirected.searchParams.get("error")).toBe("access_denied");
    expect(redirected.searchParams.get("state")).toBe("st1");
  });

  it("rejects a refresh token after it has expired", async () => {
    const { server, clock } = setup();
    const tokens = server.issueTokens();
    clock.t += 91 * 24 * 3600 * 1000;
    const response = await exchange(server, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
    });
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBe("invalid_grant");
  });
});
