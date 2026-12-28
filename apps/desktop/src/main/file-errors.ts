// System errors in words a writer can act on. Node's own text names a temporary file and never says what was lost.
import { basename } from "node:path";

import { readChosenFile, UnsafeFileError } from "./safe-fs.ts";

/** The system's code for an error, or undefined when the app wrote the message itself. */
function systemCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return error instanceof UnsafeFileError || typeof code !== "string" || !/^E[A-Z]+$/.test(code) ? undefined : code;
}

const isLocked = (code: string) => code === "EACCES" || code === "EPERM" || code === "EROFS";
const isFull = (code: string) => code === "ENOSPC" || code === "EDQUOT";

/** Why `path` couldn't be saved. FILE_CHANGED passes through only while there is a file on disk to compare with. */
export async function saveError(error: unknown, path: string, name = basename(path)): Promise<unknown> {
  if (String(error).includes("FILE_CHANGED:")) {
    const unread = await readChosenFile(path).then(() => null, (reason: unknown) => reason);
    if (!unread) return error;
    if (systemCode(unread) === "ENOENT") return new Error(`${name} wasn't saved because it was moved, renamed or deleted, or its drive isn't connected.`);
    error = unread;
  }
  const code = systemCode(error);
  if (!code) return error;
  return new Error(`${name} wasn't saved because ${isLocked(code) ? "the file or its folder is locked or read-only"
    : isFull(code) ? "the disk is full"
    : code === "ENOENT" ? "its folder can't be found"
    : `of a disk error (${code})`}.`);
}

export function readError(error: unknown, path: string): unknown {
  const code = systemCode(error);
  // A missing file already has its own sentence.
  if (!code || code === "ENOENT") return error;
  return new Error(isLocked(code) ? `You don't have permission to read ${basename(path)}.` : `${basename(path)} couldn't be read because of a disk error (${code}).`);
}

export function syncError(error: unknown): unknown {
  const code = systemCode(error);
  if (!code) return error;
  return new Error(code === "ENOENT" ? "The sync folder is missing. Click Retry folder sync to recreate it."
    : isLocked(code) ? "The sync folder is locked or read-only. Unlock it in Finder, then try again."
    : isFull(code) ? "Folder sync stopped because the disk is full. Free some space, then try again."
    : `Folder sync stopped because of a disk error (${code}). Try again.`);
}
