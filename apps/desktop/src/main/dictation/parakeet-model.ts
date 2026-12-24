// On-demand verified download and integrity checks for the default Parakeet Core ML speech model.
// Every file is pinned by revision, byte size and SHA-256 in scripts/parakeet-files.json.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import parakeetManifest from "../../../scripts/parakeet-files.json" with { type: "json" };
import type { SpeechModelProgress, SpeechModelStatus } from "../../shared/channels/dictation.ts";
import { fileSHA256 } from "../models/voice-manager.ts";
import { safeRelative } from "../models/voice-manifest.ts";

export interface ParakeetFileEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface ParakeetManifest {
  revision: string;
  repo: string;
  files: ParakeetFileEntry[];
  totalBytes: number;
}

export const PARAKEET_REPO = "FluidInference/parakeet-tdt-0.6b-v3-coreml";
export const PARAKEET_LICENSE = "cc-by-4.0";
export const PARAKEET_LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";
export const PARAKEET_PROVENANCE = "NVIDIA Parakeet TDT 0.6B v3; FluidInference Core ML int8-v2 conversion.";

export function parakeetNoticeText(revision: string): string {
  return `Parakeet TDT 0.6B v3 by NVIDIA (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3).
Core ML conversion and int8-v2 encoder by FluidInference: https://huggingface.co/${PARAKEET_REPO}/tree/${revision}
Licensed under Creative Commons Attribution 4.0 International: ${PARAKEET_LICENSE_URL}
Cold Open redistributes the required Core ML components and vocabulary unchanged.
`;
}

export function defaultParakeetManifest(): ParakeetManifest {
  const raw = parakeetManifest as { revision: string; files: Record<string, string>; sizes: Record<string, number> };
  const files: ParakeetFileEntry[] = Object.entries(raw.files).map(([path, sha256]) => {
    const size = raw.sizes[path];
    if (!safeRelative(path) || !/^[a-f0-9]{64}$/.test(sha256) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid Parakeet manifest entry: ${path}`);
    }
    return { path, sha256, size };
  });
  const totalBytes = files.reduce((sum, entry) => sum + entry.size, 0);
  if (!/^[a-f0-9]{40}$/.test(raw.revision) || !files.length || !Number.isSafeInteger(totalBytes)) {
    throw new Error("Invalid Parakeet manifest.");
  }
  return { revision: raw.revision, repo: PARAKEET_REPO, files, totalBytes };
}

export class ParakeetModelMissingError extends Error {
  constructor() {
    super("Parakeet Core ML weights are not downloaded. Download the offline speech engine in Cold Open first.");
    this.name = "ParakeetModelMissingError";
  }
}

export interface ParakeetModelManagerOptions {
  /** Owned folder under userData where Cold Open downloads and verifies the weights. */
  root: string;
  /** Optional read-only pre-bundled copy inside Contents/Resources (legacy / custom builds). */
  bundledDir?: string;
  manifest?: ParakeetManifest;
  fetchFile?: typeof fetch;
}

interface VerifiedStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  checksum: string;
}

export class ParakeetModelManager {
  readonly root: string;
  readonly bundledDir?: string;
  readonly manifest: ParakeetManifest;
  private readonly fetchFile: typeof fetch;
  private readonly verified = new Map<string, VerifiedStat>();
  private pendingVerify: Promise<string> | null = null;
  private activeDownload: { controller: AbortController; promise: Promise<string>; progress: SpeechModelProgress } | null = null;
  private removing = false;

  constructor(options: ParakeetModelManagerOptions) {
    this.root = options.root;
    this.bundledDir = options.bundledDir;
    this.manifest = options.manifest ?? defaultParakeetManifest();
    this.fetchFile = options.fetchFile ?? fetch;
  }

  get downloading(): boolean {
    return this.activeDownload !== null;
  }

  private async ensureDirectory(base: string, path: string): Promise<void> {
    await mkdir(base, { recursive: true, mode: 0o700 });
    const relative = path.slice(base.length).split("/").filter(Boolean);
    let current = base;
    for (const component of ["", ...relative]) {
      if (component) current = join(current, component);
      await mkdir(current, { recursive: true, mode: 0o700 });
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe speech model directory.");
    }
  }

  private async existingDirectory(base: string, path: string): Promise<void> {
    const relative = path.slice(base.length).split("/").filter(Boolean);
    let current = base;
    for (const component of ["", ...relative]) {
      if (component) current = join(current, component);
      const info = await lstat(current).catch(() => null);
      if (!info) throw new ParakeetModelMissingError();
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe speech model directory.");
    }
  }

  private async matches(path: string, size: number, checksum: string): Promise<boolean> {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || info.size !== size) return false;
    const previous = this.verified.get(path);
    if (previous?.size === size && previous.mtimeMs === info.mtimeMs && previous.ctimeMs === info.ctimeMs
      && previous.ino === info.ino && previous.checksum === checksum) return true;
    if (await fileSHA256(path) !== checksum) {
      this.verified.delete(path);
      return false;
    }
    this.verified.set(path, { size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, checksum });
    return true;
  }

  private async verifyFolder(folder: string, writable: boolean): Promise<string> {
    await this.existingDirectory(folder, folder);
    const allowed = new Set(this.manifest.files.map((f) => f.path));
    allowed.add("NOTICE.txt");
    const inspect = async (directory: string, prefix = ""): Promise<void> => {
      for (const name of await readdir(directory)) {
        const rel = prefix + name;
        const full = join(directory, name);
        const info = await lstat(full).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink()) throw new Error("Unsafe speech model asset.");
        if (info.isDirectory()) await inspect(full, rel + "/");
        else if (!allowed.has(rel) && !rel.endsWith(".part") && name !== ".DS_Store") {
          throw new Error(`Unverified speech model asset: ${rel}`);
        }
      }
    };
    await inspect(folder);
    for (const file of this.manifest.files) {
      const full = join(folder, file.path);
      await this.existingDirectory(folder, dirname(full));
      if (!await this.matches(full, file.size, file.sha256)) {
        throw new ParakeetModelMissingError();
      }
    }
    if (writable) await this.writeNotice(folder);
    return folder;
  }

  private async writeNotice(folder: string): Promise<void> {
    const expected = parakeetNoticeText(this.manifest.revision);
    const noticePath = join(folder, "NOTICE.txt");
    if (await readFile(noticePath, "utf8").catch(() => null) === expected) return;
    const temporary = `${noticePath}.${randomUUID()}.part`;
    try {
      await writeFile(temporary, expected, { mode: 0o600, flag: "wx" });
      await rename(temporary, noticePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (await readFile(noticePath, "utf8").catch(() => null) !== expected) throw error;
    }
  }

  verifiedDirectory(): Promise<string> {
    if (this.pendingVerify) return this.pendingVerify;
    const run = (async () => {
      if (this.bundledDir) {
        const bundled = await this.verifyFolder(this.bundledDir, false).catch(() => null);
        if (bundled) return bundled;
      }
      return this.verifyFolder(this.root, true);
    })().finally(() => {
      if (this.pendingVerify === run) this.pendingVerify = null;
    });
    this.pendingVerify = run;
    return run;
  }

  private async pruneStaleFiles(folder: string): Promise<void> {
    const allowed = new Set(this.manifest.files.map((f) => f.path));
    allowed.add("NOTICE.txt");
    const allowedParts = new Set(this.manifest.files.map((f) => `${f.path}.part`));
    const clean = async (directory: string, prefix = ""): Promise<void> => {
      for (const name of await readdir(directory).catch(() => [] as string[])) {
        const rel = prefix + name;
        const full = join(directory, name);
        const info = await lstat(full).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink()) throw new Error("Unsafe speech model asset.");
        if (info.isDirectory()) {
          await clean(full, rel + "/");
          const left = await readdir(full).catch(() => [] as string[]);
          if (!left.length && full !== folder) await rm(full, { recursive: true, force: true });
        } else if (!allowed.has(rel) && !allowedParts.has(rel) && name !== ".DS_Store") {
          await rm(full, { force: true });
          this.verified.delete(full);
        }
      }
    };
    await clean(folder);
  }

  private async diskUsage(path: string): Promise<number> {
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink()) return 0;
    if (info.isFile()) return info.size;
    if (!info.isDirectory()) return 0;
    const entries = await readdir(path).catch(() => [] as string[]);
    const sizes = await Promise.all(entries.map((name) => this.diskUsage(join(path, name))));
    return sizes.reduce((sum, n) => sum + n, 0);
  }

  /** Fast non-verifying status when the active engine or helper has no Parakeet dependency. */
  idleStatus(): SpeechModelStatus {
    return {
      installed: false,
      bundled: false,
      required: false,
      downloading: this.activeDownload !== null,
      totalBytes: this.manifest.totalBytes,
      diskBytes: 0,
      ...(this.activeDownload ? { progress: { ...this.activeDownload.progress } } : {}),
      license: PARAKEET_LICENSE,
      licenseUrl: PARAKEET_LICENSE_URL,
      provenance: PARAKEET_PROVENANCE,
    };
  }

  async status(required = true): Promise<SpeechModelStatus> {
    const installedDir = await this.verifiedDirectory().catch(() => null);
    const installed = installedDir !== null;
    const bundled = installed && !!this.bundledDir && installedDir === this.bundledDir;
    const diskBytes = await this.diskUsage(this.root);
    return {
      installed,
      bundled,
      required: required && !installed,
      downloading: this.activeDownload !== null,
      totalBytes: this.manifest.totalBytes,
      diskBytes,
      ...(this.activeDownload ? { progress: { ...this.activeDownload.progress } } : {}),
      license: PARAKEET_LICENSE,
      licenseUrl: PARAKEET_LICENSE_URL,
      provenance: PARAKEET_PROVENANCE,
    };
  }

  download(onProgress?: (progress: SpeechModelProgress) => void): Promise<string> {
    if (this.removing) return Promise.reject(new Error("The offline speech engine is being removed."));
    if (this.activeDownload) return this.activeDownload.promise;
    const controller = new AbortController();
    const progress: SpeechModelProgress = { completedBytes: 0, totalBytes: this.manifest.totalBytes };
    const report = (completedBytes: number) => {
      progress.completedBytes = Math.min(completedBytes, this.manifest.totalBytes);
      onProgress?.({ ...progress });
    };
    const promise = this.runDownload(controller.signal, report).finally(() => {
      if (this.activeDownload?.promise === promise) this.activeDownload = null;
    });
    this.activeDownload = { controller, promise, progress };
    return promise;
  }

  cancel(): void {
    this.activeDownload?.controller.abort(new Error("Download cancelled."));
  }

  private async runDownload(signal: AbortSignal, report: (completedBytes: number) => void): Promise<string> {
    if (this.bundledDir) {
      const bundled = await this.verifyFolder(this.bundledDir, false).catch(() => null);
      if (bundled) {
        report(this.manifest.totalBytes);
        return bundled;
      }
    }
    await this.ensureDirectory(this.root, this.root);
    await this.pruneStaleFiles(this.root);
    let remainingBytes = 0;
    for (const file of this.manifest.files) {
      const target = join(this.root, file.path);
      await this.ensureDirectory(this.root, dirname(target));
      if (await this.matches(target, file.size, file.sha256)) continue;
      const partial = await lstat(`${target}.part`).catch(() => null);
      const retained = partial?.isFile() && !partial.isSymbolicLink() && partial.size <= file.size ? partial.size : 0;
      remainingBytes += file.size - retained;
    }
    const disk = await statfs(this.root);
    if (disk.bavail * disk.bsize < remainingBytes) {
      throw new Error("Not enough free disk space for the offline speech engine.");
    }
    let completedBytes = 0;
    for (const file of this.manifest.files) {
      signal.throwIfAborted();
      const target = join(this.root, file.path);
      const part = `${target}.part`;
      await this.ensureDirectory(this.root, dirname(target));
      if (await this.matches(target, file.size, file.sha256)) {
        completedBytes += file.size;
        report(completedBytes);
        continue;
      }
      await rm(target, { force: true });
      const info = await lstat(part).catch(() => null);
      if (info && (!info.isFile() || info.isSymbolicLink())) throw new Error("Unsafe partial speech download.");
      let offset = info?.size ?? 0;
      if (offset > file.size) {
        await rm(part, { force: true });
        offset = 0;
      }
      if (offset < file.size) {
        const url = `https://huggingface.co/${this.manifest.repo}/resolve/${this.manifest.revision}/${file.path.split("/").map(encodeURIComponent).join("/")}`;
        let response: Response;
        try {
          response = await this.fetchFile(url, { signal, headers: offset ? { Range: `bytes=${offset}-` } : {} });
        } catch (error) {
          if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw new Error("Download cancelled.");
          }
          throw new Error("Could not reach the download server. Check your internet connection.");
        }
        if (!response.ok || !response.body) {
          throw new Error(`Speech engine download failed (HTTP ${response.status}).`);
        }
        if (offset && response.status === 206) {
          if (response.headers.get("content-range") !== `bytes ${offset}-${file.size - 1}/${file.size}`) {
            throw new Error("The download server returned an unexpected file range.");
          }
        } else if (response.status === 200) {
          offset = 0;
        } else {
          throw new Error("The download server returned an unexpected response.");
        }
        const handle = await open(part, offset ? "a" : "w", 0o600);
        let received = offset;
        let lastReported = completedBytes + received;
        report(lastReported);
        try {
          for await (const chunk of response.body) {
            signal.throwIfAborted();
            received += chunk.byteLength;
            if (received > file.size) throw new Error("The downloaded speech file was larger than expected.");
            let written = 0;
            while (written < chunk.byteLength) {
              const result = await handle.write(chunk, written, chunk.byteLength - written);
              if (!result.bytesWritten) throw new Error("The speech download could not be written to disk.");
              written += result.bytesWritten;
            }
            const totalNow = completedBytes + received;
            if (totalNow - lastReported >= 512 * 1024 || received === file.size) {
              lastReported = totalNow;
              report(totalNow);
            }
          }
        } catch (error) {
          if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
            throw new Error("Download cancelled.");
          }
          throw error;
        } finally {
          await handle.close();
        }
        if (received < file.size) {
          throw new Error("The speech download was interrupted before finishing.");
        }
      }
      if (!await this.matches(part, file.size, file.sha256)) {
        await rm(part, { force: true });
        throw new Error("Speech download failed verification and was discarded. Try downloading again.");
      }
      const verifiedPart = this.verified.get(part);
      await rename(part, target);
      this.verified.delete(part);
      if (verifiedPart) {
        const moved = await lstat(target).catch(() => null);
        if (moved?.isFile() && !moved.isSymbolicLink() && moved.size === file.size
          && moved.ino === verifiedPart.ino && moved.mtimeMs === verifiedPart.mtimeMs) {
          this.verified.set(target, { ...verifiedPart, ctimeMs: moved.ctimeMs });
        }
      }
      completedBytes += file.size;
      report(completedBytes);
    }
    await this.writeNotice(this.root);
    const verified = await this.verifyFolder(this.root, true);
    report(this.manifest.totalBytes);
    return verified;
  }

  async remove(): Promise<void> {
    if (this.activeDownload) throw new Error("Cancel the active download before removing the offline speech engine.");
    if (this.removing) throw new Error("The offline speech engine is already being removed.");
    this.removing = true;
    try {
      await rm(this.root, { recursive: true, force: true });
      for (const path of this.verified.keys()) {
        if (path.startsWith(this.root + "/")) this.verified.delete(path);
      }
    } finally {
      this.removing = false;
    }
  }
}
