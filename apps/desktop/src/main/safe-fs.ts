// File access that a shared folder cannot redirect. Folder sync reads and writes inside a folder other people can
// change (a Dropbox folder shared with a co-writer), and a script may sit in one. A link planted there must never
// make this Mac read or write a file outside it, and a FIFO must never hang the main process. So these helpers:
// - open with O_NOFOLLOW (where the platform has it), so a link in the last path component fails instead of being
//   followed, and with O_NONBLOCK, so opening a FIFO returns at once;
// - check the open descriptor with fstat and use it only if it is a regular file (with one name, when links are
//   refused);
// - create new files with O_CREAT | O_EXCL, which never follows a link and never reuses a file someone planted.
// No Electron here, so tests drive it directly.
import { execFile } from "node:child_process";
import { constants, lstatSync, realpath, realpathSync, type Stats } from "node:fs";
import { access, lstat, open, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Not the one in fs/promises: that spells a name as the disk does, while realpathSync keeps the letter case and accents
// it was given, and grants compare the two.
const realpathLater = promisify(realpath);

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

/** A path that is a link, or not a regular file, where only a regular file may be used. */
export class UnsafeFileError extends Error {
  readonly code = "EUNSAFE";
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/**
 * Open a regular file. `follow` false refuses a link in the last component (ELOOP from O_NOFOLLOW; an lstat first
 * where the platform lacks it) and a hard link. Resolves to null when nothing is there (ENOENT).
 */
async function openRegular(path: string, flags: number, follow: boolean): Promise<FileHandle | null> {
  if (!follow && !NOFOLLOW) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new UnsafeFileError(path, `${basename(path)} is a link.`);
    } catch (error) {
      if (errno(error) === "ENOENT") return null;
      throw error;
    }
  }
  let handle: FileHandle;
  try {
    handle = await open(path, flags | NONBLOCK | (follow ? 0 : NOFOLLOW));
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new UnsafeFileError(path, `${basename(path)} is a link.`);
    // A FIFO with no reader (opened for writing) or a socket.
    if (code === "ENXIO" || code === "EOPNOTSUPP") throw new UnsafeFileError(path, `${basename(path)} is not a regular file.`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new UnsafeFileError(path, `${basename(path)} is not a regular file.`);
    // A hard link is a second name for a file elsewhere: reads would bring that file in, writes would change it.
    if (!follow && info.nlink > 1) throw new UnsafeFileError(path, `${basename(path)} is a second name for another file.`);
  } catch (error) {
    await handle.close();
    throw error;
  }
  return handle;
}

export interface OpenedRegular {
  info: Stats;
  read(maximum?: number): Promise<Uint8Array>;
  /**
   * The first `length` bytes, or fewer when the file is shorter. For a file someone else can grow: checking its
   * size and then reading it whole would read whatever it had become by then.
   */
  readFirst(length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** Open a regular file for reading without following a link. Null when there is none. */
export async function openForRead(path: string): Promise<OpenedRegular | null> {
  const handle = await openRegular(path, constants.O_RDONLY, false);
  if (!handle) return null;
  const info = await handle.stat();
  return {
    info,
    read: (maximum?: number) => readHandle(handle, path, maximum),
    readFirst: async (length: number) => {
      const bytes = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(bytes, offset, length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return new Uint8Array(bytes.subarray(0, offset));
    },
    close: () => handle.close(),
  };
}

/**
 * The whole file, or with `maximum` at most that many bytes: a file that grew past it since its size was checked
 * throws instead of being read whole.
 */
async function readHandle(handle: FileHandle, path: string, maximum?: number): Promise<Uint8Array> {
  if (maximum === undefined) return new Uint8Array(await handle.readFile());
  const bytes = Buffer.alloc(maximum + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset > maximum) throw new Error(`${basename(path)} exceeds its size limit.`);
  return new Uint8Array(bytes.subarray(0, offset));
}

/** Read a regular file without following a link. Null when there is none. */
export async function readRegular(path: string): Promise<Uint8Array | null> {
  const opened = await openForRead(path);
  if (!opened) return null;
  try {
    return await opened.read();
  } finally {
    await opened.close();
  }
}

/**
 * Read a file the writer chose (a link they chose is followed), refusing anything but a regular file, so a FIFO
 * or a device never blocks the main process.
 */
export async function readChosenFile(path: string, maximum?: number): Promise<Uint8Array> {
  const handle = await openRegular(path, constants.O_RDONLY, true);
  if (!handle) throw Object.assign(new Error(`${basename(path)} can't be found.`), { code: "ENOENT" });
  try {
    return await readHandle(handle, path, maximum);
  } finally {
    await handle.close();
  }
}

/**
 * Append to an existing regular file without following a link. False when the file is not there; throws
 * UnsafeFileError for a link, a special file, or a file with a second name. With `expected`, also false, writing
 * nothing, unless the file opened is that one (device and inode) at exactly that size: for a caller that has just
 * repaired the file and must not append to whatever replaced it since.
 */
export async function appendRegular(path: string, data: Uint8Array, expected?: { dev: number; ino: number; size: number }): Promise<boolean> {
  const handle = await openRegular(path, constants.O_WRONLY | constants.O_APPEND, false);
  if (!handle) return false;
  try {
    if (expected) {
      const info = await handle.stat();
      if (info.dev !== expected.dev || info.ino !== expected.ino || info.size !== expected.size) return false;
    }
    await handle.writeFile(data);
    if (expected) {
      // Replaced while this was writing: the data went to the old file, and the one at the path now lacks it.
      const now = lstatSync(path, { throwIfNoEntry: false });
      if (!now || now.dev !== expected.dev || now.ino !== expected.ino) return false;
    }
  } finally {
    await handle.close();
  }
  return true;
}

/**
 * Cut an existing regular file back to its first `length` bytes without following a link. It only ever shortens,
 * so it needs no room for new data. False when the file is not there, is no longer the file `expected` names (its
 * device and inode, from an earlier open), or is shorter than `length`; throws UnsafeFileError for a link, a special
 * file, or a file with a second name.
 */
export async function truncateRegular(path: string, length: number, expected: { dev: number; ino: number }): Promise<boolean> {
  const handle = await openRegular(path, constants.O_WRONLY, false);
  if (!handle) return false;
  try {
    const info = await handle.stat();
    if (info.dev !== expected.dev || info.ino !== expected.ino || info.size < length) return false;
    await handle.truncate(length);
  } finally {
    await handle.close();
  }
  return true;
}

/** Create a file that does not exist yet and write it. Anything already at the path, a link included, fails with EEXIST. */
export async function writeNewFile(path: string, data: Uint8Array | string, mode = 0o666): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, mode);
  try {
    await handle.writeFile(data);
  } catch (error) {
    await handle.close();
    await rm(path, { force: true });
    throw error;
  }
  await handle.close();
}

/**
 * Replace `destination` with `data`: a new file at `temp`, renamed over it. Rename replaces whatever is at the
 * destination, a link included, and never writes through it.
 */
export async function replaceFile(destination: string, temp: string, data: Uint8Array | string, mode?: number): Promise<void> {
  await writeNewFile(temp, data, mode);
  try {
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * Replace a script the writer saved. An existing file is copied first and its contents replaced, so its Finder tags,
 * creation date and permissions stay with it. A file the writer locked or set to Read only is refused (EPERM, EACCES):
 * the rename alone needs only the folder. The new contents reach the drive before they take the old file's place, and
 * `check` can still refuse at that point.
 */
export async function replaceScript(destination: string, temp: string, data: Uint8Array | string, check?: () => Promise<void>): Promise<void> {
  const old = await lstat(destination).catch(() => null);
  let handle: FileHandle | null = null;
  if (old?.isFile()) {
    await access(destination, constants.W_OK);
    // Node's own copy keeps neither the tags nor the date.
    if (process.platform === "darwin") {
      try {
        await run("/bin/cp", ["-c", "-p", "-n", destination, temp], { timeout: 10_000 });
        // The old text may have been in another encoding. Other apps believe this note of it over the text itself.
        await run("/usr/bin/xattr", ["-d", "com.apple.TextEncoding", temp], { timeout: 10_000 }).catch(() => undefined);
        handle = await openRegular(temp, constants.O_WRONLY | constants.O_TRUNC, false);
      } catch { /* Saved below as a new file, which is better than not saving. */ }
    }
  }
  try {
    if (!handle) {
      await rm(temp, { force: true });
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, old?.isFile() ? old.mode & 0o777 : 0o666);
    }
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await check?.();
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** A random suffix for temporary names, so nobody can plant a file at the name before it is written. */
export function randomSuffix(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether `path` is a real folder: a directory that is not a link. */
export function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `path` itself is a link. */
export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The real path, or null when it cannot be resolved (missing, or a dangling link). */
export function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** realOrNull without holding up the main process on a slow drive. */
export async function realOrNullLater(path: string): Promise<string | null> {
  return realpathLater(path).catch(() => null);
}

/** Where the path itself sits on disk: its folder's real path plus its own name. A link here is not followed. */
export function realLocation(path: string): string | null {
  const folder = realOrNull(dirname(path));
  return folder === null ? null : join(folder, basename(path));
}

/** realLocation without holding up the main process on a slow drive. */
export async function realLocationLater(path: string): Promise<string | null> {
  const folder = await realOrNullLater(dirname(path));
  return folder === null ? null : join(folder, basename(path));
}
