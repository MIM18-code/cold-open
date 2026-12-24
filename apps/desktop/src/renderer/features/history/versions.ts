// How a stored version is named, and opening one as a new script.
import { newId } from "@screenplay/engine";

import { CHANNELS, NATIVE_EXTENSION } from "../../../shared/api.ts";
import { AUTOMATIC_LABEL, type HistoryEntry } from "../../../shared/channels/history.ts";
import { decodeNative, encodeNative } from "../../core/fileformat.ts";
import { desktop } from "../../core/platform.ts";
import { HISTORY_ID_KEY } from "../../core/session.ts";

/** Nobody named it: the minute timer or an export kept it. */
export const isAutomatic = (entry: HistoryEntry): boolean => !entry.named && entry.label === AUTOMATIC_LABEL;

/** A version nobody named goes by the last file exported from it, if there is one. */
export function versionTitle(entry: HistoryEntry): string {
  if (!isAutomatic(entry)) return entry.label;
  return entry.exports?.length ? `Exported ${entry.exports[0]!.name}` : "Automatic";
}

export function versionDate(at: string, now = new Date()): string {
  const date = new Date(at);
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** "Night Bus (Before the new ending)", or "Night Bus (Dec 20 draft)" for a version nobody named. It becomes a file name. */
export function draftName(script: string, entry: HistoryEntry): string {
  const label = isAutomatic(entry) ? `${new Date(entry.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })} draft` : entry.label;
  return `${script} (${label.replace(/[/:\\]/g, "-").slice(0, 80).trim()})`;
}

/** The stored version without its history ID, so the new script starts its own history when it is saved. */
export function newDraftFile(data: Uint8Array, name: string): Uint8Array {
  const { doc } = decodeNative(data);
  try {
    doc.meta.delete(HISTORY_ID_KEY);
    return encodeNative(doc, name, null);
  } finally { doc.ydoc.destroy(); }
}

/**
 * Open a stored version as a new, unsaved script in its own window. It is written to the recovery folder first, so the
 * draft survives a crash until it is saved, and everything in the version comes along: notes, beats, tags, locks.
 */
export async function openAsNewDraft(data: Uint8Array, name: string): Promise<void> {
  const file = newDraftFile(data, name);
  const path = `${await desktop.invoke<string>("files:autosave-dir")}/${newId()}.${NATIVE_EXTENSION}`;
  await desktop.invoke(CHANNELS.writeFile, path, file);
  try { await desktop.invoke(CHANNELS.newWindow, path, "draft"); }
  catch (error) { await desktop.invoke("files:remove-autosave", path).catch(() => undefined); throw error; }
}
