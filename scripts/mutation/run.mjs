#!/usr/bin/env node
/**
 * Mutation check (optional, slow: minutes, not part of `just fct`).
 *
 * For every entry in scripts/mutation/mutants/*.mjs the runner takes the code of
 * a FIX out of the real source file, runs the tests that should protect it, and
 * puts the file back. Tests that still pass without the fix do not protect it.
 *
 *   KILLED      a test failed (or hung): the fix is protected
 *   SURVIVED    all tests passed without the fix: add a test
 *   EQUIVALENT  survived, and the manifest says why no test can tell (not a failure)
 *   STALE       the `from` text is no longer in the file: update the manifest
 *   BASELINE    the tests already fail without any mutation: fix them first
 *
 * It edits the working tree in place. A journal of the original files is kept,
 * so an interrupted run is undone by the next start (or by --restore). Do not
 * edit the files under test while it runs.
 *
 * Usage: node scripts/mutation/run.mjs [ids...] [--area name] [--list]
 *                                      [--restore] [--timeout seconds] [--json file]
 * Exits non-zero when a mutant survived or the manifest is stale.
 *
 * Run it from a C:\ path as PowerShell does (just test-mutation): vitest fails
 * on a lower-case drive letter.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const JOURNAL = join(ROOT, "node_modules", ".cache", "mutation-journal.json");
const isWindows = process.platform === "win32";

// ─── arguments ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const optionValues = new Set([option("--area"), option("--timeout"), option("--json")]);
const ids = args.filter((a) => !a.startsWith("--") && !optionValues.has(a));
const timeoutMs = Number(option("--timeout") ?? 300) * 1000;

// ─── the journal: files that are currently mutated ───────────────────────────
function writeJournal(entries) {
  mkdirSync(dirname(JOURNAL), { recursive: true });
  writeFileSync(JOURNAL, JSON.stringify(entries));
}

function restoreFromJournal() {
  if (!existsSync(JOURNAL)) return false;
  const entries = JSON.parse(readFileSync(JOURNAL, "utf8"));
  for (const { file, original } of entries) writeFileSync(join(ROOT, file), original);
  unlinkSync(JOURNAL);
  return entries.length > 0;
}

if (restoreFromJournal()) console.log("Restored files left mutated by an interrupted run.");
if (flag("--restore")) process.exit(0);

let current = null; // { file, original } while a file is mutated
function restoreCurrent() {
  if (!current) return;
  writeFileSync(join(ROOT, current.file), current.original);
  if (existsSync(JOURNAL)) unlinkSync(JOURNAL);
  current = null;
}
process.on("exit", restoreCurrent);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    restoreCurrent();
    process.exit(130);
  });
}

// ─── the manifest ────────────────────────────────────────────────────────────
const area = option("--area");
const mutantsDir = join(HERE, "mutants");
const areas = readdirSync(mutantsDir).filter((f) => f.endsWith(".mjs"));
let mutants = [];
for (const file of areas) {
  const name = file.replace(/\.mjs$/, "");
  if (area && name !== area) continue;
  const list = (await import(pathToFileURL(join(mutantsDir, file)).href)).default;
  mutants.push(...list.map((m) => ({ ...m, area: name })));
}
const seen = new Set();
for (const m of mutants) {
  if (seen.has(m.id)) throw new Error(`Duplicate mutant id: ${m.id}`);
  seen.add(m.id);
}
if (ids.length) mutants = mutants.filter((m) => ids.includes(m.id));

if (flag("--list")) {
  for (const m of mutants) console.log(`${m.area.padEnd(18)} ${m.id}`);
  process.exit(0);
}
if (mutants.length === 0) {
  console.error("No mutants selected.");
  process.exit(2);
}

// ─── running vitest ──────────────────────────────────────────────────────────
function runTests(filters) {
  return new Promise((done) => {
    const child = spawn(`npx vitest run --testTimeout=20000 ${filters.join(" ")}`, {
      cwd: ROOT,
      shell: true,
      detached: !isWindows,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d;
    });
    child.stderr.on("data", (d) => {
      output += d;
    });
    const timer = setTimeout(() => {
      // A hung test counts as caught, but its whole process tree has to go
      if (isWindows) spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)]);
      else process.kill(-child.pid, "SIGKILL");
      done({ code: null, timedOut: true, output });
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, timedOut: false, output });
    });
  });
}

const baselines = new Map(); // test filters -> did the tests pass unmutated
async function baselinePasses(filters) {
  const key = filters.join(" ");
  if (!baselines.has(key)) baselines.set(key, (await runTests(filters)).code === 0);
  return baselines.get(key);
}

// ─── the run ─────────────────────────────────────────────────────────────────
const results = [];
for (const m of mutants) {
  const record = (status, detail = "") => {
    results.push({ id: m.id, area: m.area, status, detail });
    console.log(`${status.padEnd(10)} ${m.id}${detail ? `  (${detail})` : ""}`);
  };

  const original = readFileSync(join(ROOT, m.file), "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const from = m.from.replaceAll("\n", eol);
  const to = m.to.replaceAll("\n", eol);
  if (!original.includes(from)) {
    record("STALE", `text not found in ${m.file}`);
    continue;
  }
  if (!(await baselinePasses(m.tests))) {
    record("BASELINE", "tests fail without a mutation");
    continue;
  }

  current = { file: m.file, original };
  writeJournal([current]);
  writeFileSync(join(ROOT, m.file), m.all ? original.replaceAll(from, to) : original.replace(from, to));
  let run;
  try {
    run = await runTests(m.tests);
  } finally {
    restoreCurrent();
  }

  if (run.timedOut) record("KILLED", "tests hung");
  else if (run.code !== 0) record("KILLED");
  else if (m.equivalent) record("EQUIVALENT", m.equivalent);
  else record("SURVIVED", "no test notices this fix missing");
}

// ─── report ──────────────────────────────────────────────────────────────────
const count = (status) => results.filter((r) => r.status === status).length;
console.log(
  `\n${results.length} mutants: ${count("KILLED")} killed, ${count("SURVIVED")} survived, ` +
    `${count("EQUIVALENT")} equivalent, ${count("STALE")} stale, ${count("BASELINE")} baseline-failing`,
);
if (option("--json")) writeFileSync(resolve(option("--json")), JSON.stringify(results, null, 2));

const bad = count("SURVIVED") + count("STALE") + count("BASELINE");
process.exit(bad > 0 ? 1 : 0);
