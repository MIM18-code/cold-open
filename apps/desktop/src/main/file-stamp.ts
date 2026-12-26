import type { Stats } from "node:fs";

type FileInfo = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;

/** HFS+ and some shared volumes report whole seconds. Two writes of equal length can then
 * look identical. Don't cache a result until that timestamp's interval has passed. */
export function fileStamp(info: FileInfo, now = Date.now()): string | undefined {
  if (info.ctimeMs % 1000 === 0 && now - info.ctimeMs < 2000) return;
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}
