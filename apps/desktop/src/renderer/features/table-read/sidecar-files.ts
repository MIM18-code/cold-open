// Reading, writing and restoring the table-read file beside an FDX or Fountain script. Kept apart from
// sidecar.ts so the matching and validation rules stay testable without the renderer platform.
import { TABLE_READ } from "../../../shared/channels/table-read.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, isDesktop, messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import {
  applySidecar, buildSidecar, hasTableReadData, matchSidecar, parseSidecar,
  type RestoreProps, type SidecarFormat, type TableReadSidecar,
} from "./sidecar.ts";

function storage(): Storage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}

export type SidecarMode = "sidecar" | "master";

export function sidecarMode(path: string): SidecarMode | null {
  const value = storage()?.getItem(`tableRead.sidecar.mode:${path}`);
  return value === "sidecar" || value === "master" ? value : null;
}

export function setSidecarMode(path: string, mode: SidecarMode): void {
  storage()?.setItem(`tableRead.sidecar.mode:${path}`, mode);
}

export function tableReadScriptFormat(session: DocumentSession): SidecarFormat | null {
  const path = session.path?.toLowerCase() ?? "";
  // A Fountain import from a .txt file is readable, but a sidecar name is only unambiguous for the exchange
  // file's own extension. Those scripts can still travel as a bundle once saved as .fountain.
  if (session.format === "fdx" && path.endsWith(".fdx")) return "fdx";
  if (session.format === "fountain" && path.endsWith(".fountain")) return "fountain";
  return null;
}

export async function readTableReadSidecar(path: string): Promise<TableReadSidecar | null> {
  if (!isDesktop) return null;
  const text = await desktop.invoke<string | null>(TABLE_READ.readSidecar, path);
  return text === null ? null : parseSidecar(JSON.parse(text));
}

/**
 * Offer the deliberate storage choice once per working file. Returns "master" when the writer chose a native
 * master, so the caller saves that instead of the exchange file. Declining still saves the exchange file.
 */
export async function chooseTableReadStorage(session: DocumentSession): Promise<"exchange" | "master"> {
  const path = session.path, format = tableReadScriptFormat(session);
  if (!isDesktop || !path || !format || session.readOnly) return "exchange";
  const store = storage();
  const offered = `tableRead.sidecar.offered:${path}`;
  if (sidecarMode(path) || store?.getItem(offered) || !hasTableReadData(session.doc, format)) return "exchange";
  store?.setItem(offered, "1");
  const choice = await messageBox({
    type: "question",
    message: "Where should the table read live?",
    detail: "Voice assignments, pronunciations and listening notes are not part of a Final Draft or Fountain file. "
      + "Save a Cold Open copy to keep everything in one script file, or keep a table-read file next to this script. "
      + "You can change this later in Table Read.",
    buttons: ["Save Cold Open Copy…", "Keep Table-Read File Next to Script", "Not Now"],
    defaultId: 1, cancelId: 2,
  });
  if (choice === 0) { setSidecarMode(path, "master"); return "master"; }
  if (choice === 1) setSidecarMode(path, "sidecar");
  return "exchange";
}

/**
 * Write the sidecar after a save. Only a deliberate sidecar choice writes automatically; `force` is the panel's
 * explicit action. Read-only sessions, native files and scripts without table-read data never write.
 */
/**
 * Scripts whose table-read file wasn't attached in full when they opened (it didn't match, couldn't be read, or the
 * writer didn't accept all of a partial match): an automatic save never writes over that file. Attaching it, or replacing it with
 * Update in Table Read, lifts this.
 */
const refusedAtOpen = new WeakMap<DocumentSession, string>();
/** The table-read file beside this script was attached after review, so saves may keep it current again. */
export function sidecarAttached(session: DocumentSession): void { refusedAtOpen.delete(session); }

export async function writeTableReadSidecar(session: DocumentSession, options: { force?: boolean } = {}): Promise<boolean> {
  const path = session.path, format = tableReadScriptFormat(session);
  if (!isDesktop || !path || !format || session.readOnly) return false;
  // The guard is for the file beside the script as it opened; a copy saved elsewhere has its own.
  if (!options.force && !keepsTableReadFile(session)) return false;
  const existing = await readTableReadSidecar(path).catch(() => null);
  // A sidecar that already exists is updated even when the writer has just removed the last cast row: leaving the
  // old file in place would restore data the writer deleted. Without either data or a file there is nothing to do.
  if (!hasTableReadData(session.doc) && !existing) return false;
  const sidecar = buildSidecar(session, {
    projectId: existing?.projectId ?? crypto.randomUUID(),
    created: existing?.created,
  });
  await desktop.invoke(TABLE_READ.writeSidecar, path, JSON.stringify(sidecar, null, 2));
  if (options.force) { setSidecarMode(path, "sidecar"); refusedAtOpen.delete(session); }
  return true;
}

/** Whether saving this script over its own file also saves its table read, in a file next to it. */
export function keepsTableReadFile(session: DocumentSession): boolean {
  const path = session.path;
  return isDesktop && !!path && !!tableReadScriptFormat(session) && !session.readOnly
    && sidecarMode(path) === "sidecar" && refusedAtOpen.get(session) !== path;
}

/** Say that a table read which belongs to this script was refused, and why. */
export async function reportRefused(source: "sidecar" | "bundle", reason: string | undefined): Promise<void> {
  await messageBox({
    type: "warning",
    message: source === "bundle" ? "This table-read bundle could not be attached." : "This table-read file could not be attached.",
    detail: `${reason ?? ""} Nothing was attached and neither file was changed.`.trim(),
    buttons: ["Keep It"], defaultId: 0, cancelId: 0,
  });
}

/** Restore, review or refuse. Never attaches across a mismatch; never writes in a read-only session. */
export async function restoreTableRead(
  session: DocumentSession, sidecar: TableReadSidecar, source: "sidecar" | "bundle",
): Promise<"exact" | "partial" | "mismatch" | "skipped"> {
  const format = tableReadScriptFormat(session);
  if (!format) return "skipped";
  const match = matchSidecar(sidecar, session.script(), format);
  if (match.kind === "exact") {
    if (session.readOnly) return "skipped";
    const wasClean = !session.dirty;
    const result = applySidecar(session, sidecar, match);
    if (!result.applied) {
      await reportRefused(source, result.reason);
      return "mismatch";
    }
    // The sidecar already holds exactly what was attached, so opening it again should not ask to save the FDX.
    if (wasClean && source === "sidecar" && session.path) {
      session.markSaved(session.path, session.format, session.name, session.version);
    }
    return "exact";
  }
  if (match.kind === "partial") {
    app.openModal("tableRead.restore", { sessionId: session.id, sidecar, match, source } satisfies RestoreProps);
    return "partial";
  }
  await messageBox({
    type: "warning",
    message: source === "bundle" ? "This table-read bundle does not match this script." : "This table-read file does not match this script.",
    detail: "Nothing was attached and neither file was changed. The cast, pronunciations and notes stay with the script they were made for.",
    buttons: ["Keep It"], defaultId: 0, cancelId: 0,
  });
  return "mismatch";
}

export async function restoreTableReadForOpen(session: DocumentSession): Promise<"exact" | "partial" | "mismatch" | "skipped"> {
  const path = session.path, format = tableReadScriptFormat(session);
  if (!isDesktop || !path || !format || session.readOnly) return "skipped";
  let sidecar: TableReadSidecar | null;
  try {
    sidecar = await readTableReadSidecar(path);
  } catch (error) {
    // Unreadable is still someone's file: saves must not replace bytes Cold Open couldn't read.
    refusedAtOpen.set(session, path);
    app.toast(`The table-read file next to this script could not be read: ${errorMessage(error)}`, "error");
    return "skipped";
  }
  if (!sidecar) return "skipped";
  const result = await restoreTableRead(session, sidecar, "sidecar");
  // A table-read file that matches this script exactly and was attached is the writer's choice to keep one, even
  // when this profile has no record of it: stored choices live in the page's own storage, which doesn't survive a
  // change of the page's origin (file:// to app://cold-open/ in beta 27) or a new profile. A file that doesn't match
  // is never taken as the choice, so a save can't overwrite another draft's table read.
  if (result === "exact" && !sidecarMode(path)) setSidecarMode(path, "sidecar");
  // A file that didn't match belongs to another draft, whatever was chosen for this path before.
  if (result === "mismatch" || result === "partial") refusedAtOpen.set(session, path);
  return result;
}
