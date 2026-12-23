/**
 * `just fct`: format, check and every test suite, then one summary.
 *
 * Each step is a just recipe or an npm script, so those stay the one place that
 * says how a step runs. Their output is passed through as it comes; the counts are read
 * from it. Every step runs even after one failed, so the summary shows all of
 * them; the exit code is non-zero if any failed.
 *
 *   node scripts/fct.mjs
 */
import { spawn } from "node:child_process";

const STEPS = [
  { name: "Format", recipe: "format" },
  { name: "Lint and check", recipe: "check" },
  // Two steps rather than `just test`, which stops before Nextcloud when native fails
  { name: "Unit tests (native)", run: "npm run test" },
  { name: "Unit tests (Nextcloud)", run: "npm run test:nextcloud" },
  { name: "Rust tests", recipe: "test-rust" },
  { name: "Android tests", recipe: "test-android" },
  // All of them, the privacy and security tests included (~15 s on Linux)
  { name: "Browser tests (e2e)", recipe: "test-e2e" },
  { name: "PHP tests", recipe: "test-php" },
];

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal colour codes, which start with ESC
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * The test counts in a step's output, summed over its runs.
 * Understands vitest, cargo test, Playwright and scripts/test-php.php.
 * @returns {{passed: number, failed: number, skipped: number, runs: number} | null}
 */
function countTests(output) {
  const total = { passed: 0, failed: 0, skipped: 0, runs: 0 };
  const add = (line, skippedWord = "skipped") => {
    const n = (word) => Number(line.match(new RegExp(`(\\d+) ${word}`))?.[1] ?? 0);
    total.passed += n("passed");
    total.failed += n("failed");
    total.skipped += n(skippedWord);
    total.runs++;
  };
  for (const raw of output.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^Tests\s+\d/.test(line))
      add(line); // vitest
    else if (/^test result: /.test(line))
      add(line, "ignored"); // cargo
    else if (/^\d+ passed, \d+ failed$/.test(line))
      add(line); // test-php.php
    else if (/^Kotlin unit tests: \d+ passed/.test(line))
      add(line); // test-android (app/build.gradle.kts)
    else if (/^\d+ (passed|failed|flaky|skipped)\b/.test(line)) {
      // Playwright prints one line per outcome: "5 passed (9.9s)", "2 failed", ...
      const [, count, word] = line.match(/^(\d+) (\w+)/);
      if (word === "passed") {
        total.passed += Number(count);
        total.runs++;
      } else if (word === "failed") total.failed += Number(count);
      else if (word === "skipped") total.skipped += Number(count);
    }
  }
  return total.runs > 0 || total.failed > 0 ? total : null;
}

function run(command) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, {
      shell: true,
      stdio: ["inherit", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" },
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      output += chunk;
    });
    child.on("close", (code) => resolve({ code, output, seconds: (Date.now() - started) / 1000 }));
  });
}

function summary(results) {
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const rows = results.map(({ name, code, counts, seconds }) => {
    const ok = code === 0;
    let detail = "";
    if (counts) {
      detail = `${counts.passed} passed`;
      if (counts.failed) detail += `, ${counts.failed} failed`;
      if (counts.skipped) detail += `, ${counts.skipped} skipped`;
      if (counts.runs > 1) detail += ` (${counts.runs} runs)`;
    }
    return { name, ok, detail, time: `${seconds.toFixed(1)} s` };
  });
  const width = Math.max(...rows.map((r) => r.name.length));
  const lines = rows.map(
    (r) =>
      `  ${r.ok ? paint(32, "✓ ok    ") : paint(31, "✗ FAILED")}  ${r.name.padEnd(width)}  ${r.time.padStart(7)}  ${r.detail}`,
  );
  const failed = rows.filter((r) => !r.ok).length;
  const total = results.reduce((s, r) => s + r.seconds, 0);
  console.log(`\n${"─".repeat(60)}\nSummary\n`);
  console.log(lines.join("\n"));
  console.log(
    `\n  ${failed ? paint(31, `${failed} of ${rows.length} steps failed`) : paint(32, `All ${rows.length} steps passed`)} in ${(total / 60).toFixed(1)} min`,
  );
}

const results = [];
for (const step of STEPS) {
  const command = step.run ?? `just ${step.recipe}`;
  console.log(`\n━━━ ${step.name} (${command}) ━━━`);
  const { code, output, seconds } = await run(command);
  results.push({ ...step, code, seconds, counts: countTests(output) });
}
summary(results);
process.exit(results.every((r) => r.code === 0) ? 0 : 1);
