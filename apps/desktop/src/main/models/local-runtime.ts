// The optional Mac runtime comes from Ollama's release assets. Verify the pinned archive before extracting it.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { DEFAULT_OLLAMA_ENDPOINT } from "../../shared/channels/ai.ts";
import { OLLAMA_SIGNER, trustedProgram } from "../trusted-program.ts";
import { OllamaModels } from "./ollama.ts";
import { fileSHA256 } from "./voice-manager.ts";

const exec = promisify(execFile);
export const VERSION = "0.40.13";
const ARCHIVE = `https://github.com/ollama/ollama/releases/download/v${VERSION}/ollama-darwin.tgz`;
const SHA256 = "bae29252232b9e1358cf5801a7d65a07442af18fb5467cb68c7fc3711f59c511";

export async function installRuntime(root: string, signal: AbortSignal): Promise<string> {
  if (process.platform !== "darwin") throw new Error("Automatic local AI setup needs macOS.");
  const destination = join(root, `ollama-${VERSION}`);
  const binary = join(destination, "ollama");
  if (existsSync(binary)) {
    // This folder holds the release this app downloads and nothing else. What's there runs only if it is Ollama's
    // and that release (the signature is checked before anything runs it); anything else is replaced.
    const checked = await checkedOllama(binary);
    if (checked?.version === VERSION) return checked.binary;
    await rm(destination, { recursive: true, force: true });
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, ".install-"));
  try {
    const archive = join(stage, "download.tgz");
    await exec("/usr/bin/curl", ["-q", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
      "--proto-redir", "=https", "--max-filesize", "186689993", "--connect-timeout", "20", "--max-time", "1800",
      "--output", archive, ARCHIVE], { signal });
    if (await fileSHA256(archive) !== SHA256) throw new Error("The download did not match Ollama’s release.");
    const unpacked = join(stage, "runtime");
    await mkdir(unpacked);
    await exec("/usr/bin/tar", ["-xzf", archive, "-C", unpacked], { signal });
    signal.throwIfAborted();
    await rename(unpacked, destination);
    return binary;
  } catch (error) {
    signal.throwIfAborted();
    // Another app instance may have finished the same release; whatever is there now passes the same checks first.
    const checked = existsSync(binary) ? await checkedOllama(binary) : null;
    if (checked?.version === VERSION) return checked.binary;
    throw new Error("Could not install local AI. Check your internet connection and free space, then try again.", { cause: error });
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export const UNSIGNED_OLLAMA = "Local AI was not started: the Ollama program in Cold Open’s folder is not signed by Ollama. " +
  "Delete the local-ai folder in Cold Open’s Application Support folder and try again.";
// Ollama starts these from its own folder, so in a sealed app they must carry Ollama's signature too.
const OLLAMA_RUNNERS = ["llama-server", "llama-quantize"];

/**
 * The path to start for an Ollama binary, or null when a signed release must not run it (trusted-program.ts).
 * A Homebrew build is not signed by Ollama; its owner can still run `ollama serve`, which start() uses as is.
 */
export async function trustedOllama(candidate: string): Promise<string | null> {
  const binary = await trustedProgram(candidate, OLLAMA_SIGNER);
  if (!binary) return null;
  for (const runner of OLLAMA_RUNNERS.map((name) => join(dirname(binary), name)).filter(existsSync)) {
    if (!(await trustedProgram(runner, OLLAMA_SIGNER))) return null;
  }
  return binary;
}

/**
 * The oldest Ollama this app starts. A signature says a build is Ollama's, not that it is current: 0.17.1 fixed
 * CVE-2026-7482, a critical out-of-bounds read in the model loader. Raise this when a newer Ollama fixes something
 * as serious; newer releases always pass, so updates never stop working.
 */
export const MIN_OLLAMA = "0.17.1";

/** Whether version `a` (major.minor.patch) is older than `b`. */
export function olderThan(a: string, b: string): boolean {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/**
 * The version an Ollama that already passed the signature check reports, or null when it doesn't say. Only ever call
 * it on such a binary. Pointed at port 0, which nothing can listen on, so no server can put its own text in the
 * answer: the binary reports only itself, on one line that must match exactly.
 */
export async function ollamaVersion(binary: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await exec(binary, ["--version"], { timeout: 5000, env: { ...ollamaEnvironment(process.env), OLLAMA_HOST: "127.0.0.1:0" } });
    return /^Warning: client version is (\d+\.\d+\.\d+)$/m.exec(`${stdout}\n${stderr}`)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Which file a path holds right now: rewriting it or renaming another file over it changes the answer. */
async function fileIdentity(path: string): Promise<string | null> {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  } catch {
    return null;
  }
}

/**
 * A signed Ollama and the version it reports, or null when it isn't signed. The resolved file is probed (not the
 * candidate path, which a symlink could point elsewhere by then), then its signature is checked again and it must
 * still be the file that was probed, so a binary swapped in during the probe doesn't pass on the old one's answer.
 * A file that changed reports no version. The remaining window, from here to `serve`, is S8's.
 */
async function checkedOllama(candidate: string): Promise<{ binary: string; version: string | null } | null> {
  const binary = await trustedOllama(candidate);
  if (!binary) return null;
  const before = await fileIdentity(binary);
  const version = await ollamaVersion(binary);
  const same = !!before && (await trustedOllama(binary)) === binary && (await fileIdentity(binary)) === before;
  return { binary, version: same ? version : null };
}

/** The first installed candidate that may run. */
export async function pickRuntime(candidates: string[]): Promise<string | undefined> {
  for (const candidate of candidates.filter(existsSync)) {
    const checked = await checkedOllama(candidate);
    if (checked) {
      // A signed Ollama older than MIN_OLLAMA, or one that won't say its version, is passed over, so an old signed
      // release placed where the app looks isn't started; the app's own current download is used instead.
      const { binary, version } = checked;
      if (version && !olderThan(version, MIN_OLLAMA)) return binary;
      console.error(`Local AI: skipped ${candidate}, ${version ? `Ollama ${version}, which is older than ${MIN_OLLAMA}` : "which didn't say its version"}.`);
      continue;
    }
    // A signed release turned this one down. Said once per start: it tells a writer reading Console why their own
    // Ollama was not used, and it is how the release check knows the planted program was looked at and refused.
    console.error(`Local AI: skipped ${candidate}, which is not signed by Ollama.`);
  }
  return undefined;
}

/**
 * The environment the Ollama this app starts runs with. Only what it needs: where the writer's home and models are,
 * how to reach the network, and the Ollama settings a writer tunes. Anything else the app was started with, such as
 * keys exported in a shell, stays out of a program the app did not write. So do the Ollama variables that say where
 * it loads code from or who may call it: whatever launched the app must not steer a program the app vouches for.
 */
export function ollamaEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = /^(HOME|USER|LOGNAME|PATH|TMPDIR|LANG|LC_[A-Z_]+|(HTTPS?|ALL|NO)_PROXY|OLLAMA_(MODELS|KEEP_ALIVE|NUM_PARALLEL|MAX_LOADED_MODELS|MAX_QUEUE|CONTEXT_LENGTH|FLASH_ATTENTION|KV_CACHE_TYPE|GPU_OVERHEAD|LOAD_TIMEOUT|NOPRUNE|DEBUG))$/i;
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && keep.test(name)) out[name] = value;
  return { ...out, OLLAMA_HOST: new URL(DEFAULT_OLLAMA_ENDPOINT).host, OLLAMA_NO_CLOUD: "1" };
}

export class LocalRuntime {
  private child?: ChildProcess;
  private readonly root: string;
  constructor(userData: string) { this.root = join(userData, "local-ai"); }

  async start(signal: AbortSignal, report: (message: string) => void, allowDownload: boolean): Promise<void> {
    const models = new OllamaModels();
    if (await models.list().then(() => true, () => false)) return;
    signal.throwIfAborted();
    if (process.platform === "win32") {
      if (!allowDownload) return;
      throw new Error("Install and start Ollama for Windows, then try again.");
    }
    let binary = await pickRuntime([join(this.root, `ollama-${VERSION}`, "ollama"), "/Applications/Ollama.app/Contents/Resources/ollama",
      join(homedir(), "Applications/Ollama.app/Contents/Resources/ollama"), "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama"]);
    if (!binary) {
      if (!allowDownload) return;
      report("Downloading and verifying Ollama (187 MB)…");
      const installed = await trustedOllama(await installRuntime(this.root, signal));
      if (!installed) throw new Error(UNSIGNED_OLLAMA);
      binary = installed;
    }
    signal.throwIfAborted();
    report("Starting local AI…");
    let spawned: ChildProcess | undefined;
    if (!this.child) {
      const child = spawn(binary, ["serve"], { stdio: "ignore", env: ollamaEnvironment(process.env) });
      this.child = spawned = child;
      child.once("error", () => {}); // Failure to start also emits close.
      child.once("close", () => { if (this.child === child) this.child = undefined; });
    }
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        await delay(300, undefined, { signal });
        const ready = await models.list().then(() => true, () => false);
        // A cancel that came during the check wins, even if the server answered.
        signal.throwIfAborted();
        if (ready) return;
        if (!this.child) break;
      }
      throw new Error("Local AI could not start. Close other copies of Ollama and try again.");
    } catch (error) {
      // Cancelled or never answered: a server left running would be orphaned if the app crashed. Only the server
      // this start spawned: another start (automatic startup) may still be waiting on its own. Forget it at once,
      // so a start right after this one spawns a fresh server instead of waiting on the one being killed.
      if (spawned) {
        spawned.kill();
        if (this.child === spawned) this.child = undefined;
      }
      throw error;
    }
  }

  stop(): void { this.child?.kill(); }
}
