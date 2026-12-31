// The recent-files list. It is also an access list: a recent file can be opened again without a dialog, after a
// restart too, so only files the writer already reached (a dialog, Finder, the Dock) may join it, and at launch
// only entries that are still screenplay files, and not links, are allowed again: a link could have been put in a
// script's place (in a folder a co-writer shares) while the app was closed. A folder above the script could have
// been swapped for a link too, which the path alone does not show, so each entry is stored with where it really
// sat (its folder's real path plus its name) and is allowed again only while it still sits there. Kept apart from
// files.ts so it can be tested without Electron.
import { statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";

import { CHANNELS } from "../shared/api.ts";
import type { ServiceContext } from "./context.ts";
import { isLink, realLocation, realLocationLater } from "./safe-fs.ts";

export const RECENT_KEY = "files.recent";
/** Path → where it really sat when it joined the recent list. Main-owned like every files.* setting. */
export const RECENT_LOCATIONS_KEY = "files.recentLocations";
const RECENT_LIMIT = 15;
/** How long the list waits for a drive before it shows that drive's files unchecked. */
const ANSWER_MS = 400;
/** File types the app opens as screenplays. */
export const SCREENPLAY_EXTENSIONS: readonly string[] = ["screenplay", "fdx", "fountain", "spmd", "txt"];

const isScreenplayName = (path: unknown): path is string =>
  typeof path === "string" && isAbsolute(path) && SCREENPLAY_EXTENSIONS.includes(extname(path).slice(1).toLowerCase());

/** A path that may be reopened from the recent list: an existing regular file of a type the app opens. */
export function isScreenplayFile(path: unknown): path is string {
  if (!isScreenplayName(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether a path remembered from an earlier run may be opened again without a dialog: still a screenplay file, not
 * a link, and still at the real location stored with it. A path remembered before locations were stored has none
 * and is taken as it is, once; the caller stores its location from then on.
 */
export function reopenable(path: unknown, location: unknown): path is string {
  return isScreenplayFile(path) && !isLink(path) && (typeof location !== "string" || realLocation(path) === location);
}

export function registerRecentFiles(ctx: ServiceContext, addRecentDocument: (path: string) => void, disk = { drives: "/Volumes", stat }): void {
  const stored = (): string[] => {
    const value = ctx.settings.get<unknown>(RECENT_KEY);
    return Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : [];
  };
  const locations = (): Map<string, string> => {
    const value = ctx.settings.get<unknown>(RECENT_LOCATIONS_KEY);
    const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
    return new Map(entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  };
  /** Keep locations for the listed paths only, so the map never outgrows the list. */
  const storeLocations = (paths: string[], known: Map<string, string>) => {
    const next = Object.fromEntries(paths.flatMap((path) => known.has(path) ? [[path, known.get(path)!]] : []));
    if (JSON.stringify(next) !== JSON.stringify(Object.fromEntries(locations()))) ctx.settings.set(RECENT_LOCATIONS_KEY, next);
  };

  const known = locations();
  for (const path of stored()) {
    if (!reopenable(path, known.get(path))) continue;
    ctx.allowPath(path);
    const location = realLocation(path);
    if (!known.has(path) && location) known.set(path, location);
  }
  storeLocations(stored(), known);

  /** Files not to offer now, by drive. A drive has one check at a time: one that never answers must not use up the app's file access. */
  const checks = new Map<string, Promise<Set<string>>>();
  const unusable = async (paths: string[]) => {
    const found = new Set<string>();
    for (const path of paths) {
      const info = await disk.stat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR" ? null : undefined);
      if (info === null || (info && (!info.isFile() || !(await ctx.isAllowedPathLater(path))))) found.add(path);
    }
    return found;
  };
  // Only entries this run may open: a moved or deleted file, or one that was never a screenplay, is not offered. A file
  // on a drive that is disconnected or slow to answer is not gone. The stored list keeps them all.
  ctx.handle(CHANNELS.recentFiles, async () => {
    const paths = stored().filter((path) => ctx.allowedLocation(path) !== null);
    // The names in this folder say which drives are connected without asking any of them.
    const connected = new Set(await readdir(disk.drives).catch(() => []));
    const byDrive = Map.groupBy(paths, (path) => path.startsWith(disk.drives + "/") ? path.slice(disk.drives.length + 1).split("/")[0]! : "");
    const answers = await Promise.all([...byDrive].map(([drive, files]) => {
      if (drive && !connected.has(drive)) return null;
      let check = checks.get(drive);
      if (!check) checks.set(drive, check = unusable(files).finally(() => checks.delete(drive)));
      return Promise.race([check, new Promise<null>((resolve) => { setTimeout(resolve, ANSWER_MS, null); })]);
    }));
    return paths.filter((path) => !answers.some((found) => found?.has(path)));
  });
  ctx.handle(CHANNELS.addRecent, async (_event, path: unknown) => {
    // Every save comes here, so nothing in it waits for the drive in the main process.
    if (typeof path !== "string" || !(await ctx.isAllowedPathLater(path))) throw new Error("That file was not opened through the app.");
    if (!isScreenplayName(path) || !(await stat(path).catch(() => null))?.isFile()) return;
    // Where the writer chose the file, not where its folder leads by now.
    const location = ctx.allowedLocation(path) ?? await realLocationLater(path);
    const paths = [path, ...stored().filter((p) => p !== path)].slice(0, RECENT_LIMIT);
    if (stored()[0] !== path) ctx.settings.set(RECENT_KEY, paths);
    const all = locations();
    if (location) all.set(path, location);
    else all.delete(path);
    storeLocations(paths, all);
    addRecentDocument(path);
  });
}
