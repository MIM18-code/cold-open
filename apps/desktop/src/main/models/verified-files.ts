import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { fileStamp } from "../file-stamp.ts";

export async function fileSHA256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

interface VerifiedFile {
  stamp: string;
  checksum: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}

/** Keep the results of the large speech and voice downloads' file checks for this process only. */
export class VerifiedFiles {
  private readonly files = new Map<string, VerifiedFile>();

  async matches(path: string, size: number, checksum: string): Promise<boolean> {
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || info.size !== size) return false;
    const stamp = fileStamp(info), previous = this.files.get(path);
    if (stamp && previous?.stamp === stamp && previous.checksum === checksum) return true;
    this.files.delete(path);
    if (await fileSHA256(path) !== checksum) return false;
    if (stamp) this.files.set(path, { stamp, checksum, size, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs });
    return true;
  }

  /** A finished download moves from its .part name to its final name. The rename changes ctime. */
  async renamed(part: string, target: string): Promise<void> {
    const prior = this.files.get(part);
    this.files.delete(part);
    this.files.delete(target);
    if (!prior) return;
    const info = await lstat(target).catch(() => null);
    if (!info?.isFile() || info.dev !== prior.dev || info.ino !== prior.ino
      || info.size !== prior.size || info.mtimeMs !== prior.mtimeMs) return;
    const stamp = fileStamp(info);
    if (stamp) this.files.set(target, { ...prior, stamp });
  }

  delete(path: string): void { this.files.delete(path); }

  forgetFolder(path: string): void {
    for (const file of this.files.keys()) if (file.startsWith(path + "/")) this.files.delete(file);
  }
}
