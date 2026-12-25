// The end-to-end suite in two passes. Most tests share the Mac, several spec files at a time. Tests tagged @alone
// then run one by one: they use the real clipboard or check how fast something is, and other apps would upset both.
// Both passes always run, and either one failing fails the command. Set E2E_WORKERS to change how many files run at
// once. Any arguments go to one ordinary single-worker Playwright run instead.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json")), "cli.js");
const args = process.argv.slice(2);
const workers = process.env.E2E_WORKERS ?? "4";
if (!/^[1-9]\d*$/.test(workers)) throw new Error(`E2E_WORKERS must be a whole number above 0, not "${workers}"`);

// Playwright empties its output folder when it starts, so each pass keeps its traces in its own.
const passes = args.length ? [args] : [
  ["--grep-invert", "@alone", `--workers=${workers}`, "--output=test-results/together"],
  ["--grep", "@alone", "--workers=1", "--output=test-results/alone"],
];

let failed = false;
for (const pass of passes) {
  const { status, signal, error } = spawnSync(process.execPath, [cli, "test", ...pass], { cwd: desktop, stdio: "inherit" });
  if (error) throw error;
  if (signal || status === 130) process.exit(130);
  if (status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
