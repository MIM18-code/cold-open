// One temp folder per Playwright run. Every profile and file a test makes with os.tmpdir() lands inside it, in every
// worker and in the app itself, and it goes when the run ends, whether the tests passed or not.
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Short: the app puts a Unix socket under its temp folder, and macOS allows a socket path 103 characters.
const parent = () => realpathSync(process.platform === "darwin" ? "/tmp" : tmpdir());
const NAME = /^cold-open-e2e-(\d+)-[A-Za-z0-9]{6}$/;

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Delete a folder a test run made. An app still quitting can write to it for a moment, so it is tried again. */
export function removeTemp(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    console.warn(`Could not delete the test folder ${path}: ${(error as Error).message}`);
  }
}

/** Folders of runs that were killed before they could clean up. A run whose process is alive keeps its own. */
export function removeAbandoned(folder = parent()): void {
  for (const name of readdirSync(folder)) {
    const match = NAME.exec(name);
    if (!match || running(Number(match[1]))) continue;
    const path = join(folder, name), info = lstatSync(path, { throwIfNoEntry: false });
    if (info?.isDirectory() && info.uid === process.getuid?.()) removeTemp(path);
  }
}

/** Playwright's global setup. It hands the changed environment to the workers and runs the returned teardown last. */
export default function setup(): () => void {
  removeAbandoned();
  const before = process.env.TMPDIR, root = mkdtempSync(join(parent(), `cold-open-e2e-${process.pid}-`));
  process.env.TMPDIR = root;
  return () => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    removeTemp(root);
  };
}
