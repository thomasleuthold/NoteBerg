import { describe, expect, it } from "vitest";
import { GOOGLE_SECRET_FILE, resolveGoogleDesktopSecret } from "./googleClientSecret.js";

const ID = "322315681991-dgntpvpe16ka2d2fu163ctb6ru8ek3kp.apps.googleusercontent.com";
const DEFAULT_PATH = `C:\\repo\\${GOOGLE_SECRET_FILE}`;

/** A fake disk: path -> content (a string) or an error to throw. */
function disk(files) {
  const reads = [];
  const readFile = (path) => {
    reads.push(path);
    if (!(path in files)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    const content = files[path];
    if (content instanceof Error) throw content;
    return content;
  };
  return { readFile, reads };
}
const resolve = (env, files) =>
  resolveGoogleDesktopSecret({
    env,
    expectedClientId: ID,
    defaultPath: DEFAULT_PATH,
    readFile: disk(files).readFile,
  });
const client = (extra = {}) =>
  JSON.stringify({ installed: { client_id: ID, client_secret: "GOCSPX-abc", ...extra } });

describe("Google Desktop client secret at build time", () => {
  it("reads the secret from the git-ignored file in the repository", () => {
    expect(resolve({}, { [DEFAULT_PATH]: client() })).toEqual({ secret: "GOCSPX-abc", note: null });
  });

  it("keeps the file in a folder that git ignores", () => {
    expect(GOOGLE_SECRET_FILE).toBe("secrets/google-desktop-client.json");
  });

  it("takes GOOGLE_CLIENT_JSON instead of the repository file when it is set", () => {
    const files = {
      [DEFAULT_PATH]: client({ client_secret: "from-the-repo" }),
      "X:\\other.json": client({ client_secret: "from-the-override" }),
    };
    expect(resolve({ GOOGLE_CLIENT_JSON: "X:\\other.json" }, files).secret).toBe(
      "from-the-override",
    );
  });

  it("uses the repository file when the file GOOGLE_CLIENT_JSON names does not exist (an unmounted drive)", () => {
    const files = { [DEFAULT_PATH]: client() };
    expect(resolve({ GOOGLE_CLIENT_JSON: "S:gone.json" }, files)).toEqual({
      secret: "GOCSPX-abc",
      note: null,
    });
  });

  it("does not fall back when the override file exists but is of another client (a mistake to show)", () => {
    const files = {
      [DEFAULT_PATH]: client(),
      "X:other.json": JSON.stringify({ installed: { client_id: "other", client_secret: "z" } }),
    };
    expect(resolve({ GOOGLE_CLIENT_JSON: "X:other.json" }, files).secret).toBe("");
  });

  it("names both files when neither exists", () => {
    const { note } = resolve({ GOOGLE_CLIENT_JSON: "S:gone.json" }, {});
    expect(note).toContain("S:gone.json");
    expect(note).toContain(DEFAULT_PATH);
  });

  it("takes VITE_GOOGLE_DESKTOP_CLIENT_SECRET first (a build that has only the secret), without reading any file", () => {
    const { readFile, reads } = disk({ [DEFAULT_PATH]: client() });
    const result = resolveGoogleDesktopSecret({
      env: { VITE_GOOGLE_DESKTOP_CLIENT_SECRET: "from-ci" },
      expectedClientId: ID,
      defaultPath: DEFAULT_PATH,
      readFile,
    });
    expect(result).toEqual({ secret: "from-ci", note: null });
    expect(reads).toEqual([]);
  });

  it("tells where to put the file when there is none", () => {
    const result = resolve({}, {});
    expect(result.secret).toBe("");
    expect(result.note).toContain(DEFAULT_PATH);
    expect(result.note).toMatch(/git-ignored/);
  });

  it("does not use the file of another client: its secret would only fail at the first sign-in", () => {
    const wrong = JSON.stringify({
      installed: { client_id: "other.apps.googleusercontent.com", client_secret: "wrong" },
    });
    const result = resolve({}, { [DEFAULT_PATH]: wrong });
    expect(result.secret).toBe("");
    expect(result.note).toMatch(/another OAuth client/);
    expect(result.note).not.toContain("wrong");
  });

  it("says so when the file cannot be read for another reason", () => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const result = resolve({}, { [DEFAULT_PATH]: denied });
    expect(result.secret).toBe("");
    expect(result.note).toContain("EACCES");
  });

  it("says so when the file is not JSON or has no secret (the Android client's file has none)", () => {
    expect(resolve({}, { [DEFAULT_PATH]: "not json" }).secret).toBe("");
    expect(
      resolve({}, { [DEFAULT_PATH]: JSON.stringify({ installed: { client_id: ID } }) }).note,
    ).toMatch(/no client_secret/);
    expect(resolve({}, { [DEFAULT_PATH]: "{}" }).note).toMatch(/no client_secret/);
  });

  it("also reads a file of the web kind", () => {
    const web = JSON.stringify({ web: { client_id: ID, client_secret: "s" } });
    expect(resolve({}, { [DEFAULT_PATH]: web }).secret).toBe("s");
  });

  it("never puts the secret into a note", () => {
    const other = JSON.stringify({ installed: { client_id: "x", client_secret: "TOPSECRET" } });
    expect(JSON.stringify(resolve({}, { [DEFAULT_PATH]: other }))).not.toContain("TOPSECRET");
  });
});
