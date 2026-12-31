// New, Open, Save, Save As, Import, Export (FDX, Fountain and Movie Magic), Revert, recent files,
// crash-recovery backups, and asking to save before a window closes. PDF export lives in the print feature.
import { assertUniqueSceneNumbers, isTemplateId, plainText } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";

import { CHANNELS, NATIVE_EXTENSION, type OpenedFile, type QuitStep } from "../../../shared/api.ts";
import { EDITOR_IMPORTS, editorFormat } from "../../../shared/import-formats.ts";
import { ownTemplateName } from "../../../shared/channels/templates.ts";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSession, useSessionState } from "../../core/hooks.ts";
import { baseName, fdxText, fountainText, isPdf, readSession, schedulingBreakdown, windowTitle } from "./formats.ts";
import { EditorImport } from "./editor-import-modal.tsx";
import { PdfImport } from "./pdf-import.tsx";
import { forgetRecoveryHealth, recoveryHealth, recoveryOffer, setRecoveryHealth, useRecoveryHealth, type RecoveryHealth, type SavedRecovery } from "./recovery-health.ts";
import { exchangeLosses, exchangeQuestion, type ExchangeAnswer, type Loss } from "./preflight.ts";
import { decodeNative, encodeForSave, encodeLastComplete, encodeNative, mergeNativeFromDisk, nativeContents, sharesHistory } from "../../core/fileformat.ts";
import { desktop, isDesktop, messageBox } from "../../core/platform.ts";
import { assertOpened, assertStillOpen, chooseDestination } from "../../core/save-sheet.ts";
import { currentPagination } from "../print/live.ts";
import { confirmFormat } from "../proofread/format-check.ts";
import { holdExportedVersion } from "../history/exported.ts";
import { historyId, recordVersion } from "../history/index.tsx";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";
import { chooseTableReadStorage, keepsTableReadFile, restoreTableReadForOpen, writeTableReadSidecar } from "../table-read/sidecar-files.ts";
import { showUnsaved, titleWithoutWords } from "../rewrite/drafts.ts";
import { keepFocus, runFromButton } from "../../shell/script-focus.ts";
import { backlotScript } from "../backlot/link.ts";
import { collab, disconnectNote } from "../collab/index.tsx";
import { openTemplate } from "../document-style/own-templates-ui.tsx";
import { persistProductionBaseline, prepareProductionBaselineSave, productionHeadingIdentities, restoreProductionBaseline, sessionBaseline } from "../backlot/baseline.ts";
import { DocumentSession, fileName, LOCAL_ORIGIN, type SourceFormat } from "../../core/session.ts";

const EDITOR_FILTER = { name: "Highland, Fade In, Open Screenplay Format and Celtx", extensions: [...EDITOR_IMPORTS] };
const OPEN_FILTERS = [
  { name: "Screenplays", extensions: [NATIVE_EXTENSION, "fdx", "fountain", "spmd", "txt", "pdf", ...EDITOR_IMPORTS] },
  EDITOR_FILTER,
  { name: "All files", extensions: ["*"] },
];
const NATIVE_FILTER = [{ name: "Screenplay", extensions: [NATIVE_EXTENSION] }];
const BACKUP_INTERVAL = 30_000;

/** Read a file of any supported format into a session. */
export function sessionFromFile(file: OpenedFile): DocumentSession {
  const { session, warnings } = readSession(file);
  if (warnings.length) app.toast(`Opened with ${warnings.length} repair${warnings.length === 1 ? "" : "s"}: ${warnings[0]}`, "info");
  return session;
}

async function restoredSessionFromFile(file: OpenedFile): Promise<DocumentSession> {
  const session = sessionFromFile(file);
  try { await restoreProductionBaseline(session); }
  catch (error) { app.toast(`Could not restore the production baseline: ${errorMessage(error)}`, "error"); }
  return session;
}

/** Serialize the session in a format. */
export function serialize(session: DocumentSession, format: SourceFormat): Uint8Array | string {
  if (format === "screenplay") return encodeNative(session.doc, session.name, session.historyId);
  const script = session.script();
  if (format === "fdx") {
    const { xml, warnings } = fdxText(session);
    if (warnings.length) {
      const items = `${warnings.length} item${warnings.length === 1 ? "" : "s"}`;
      // Skipped notes, sections and synopses are the usual reason; anything else (control characters, a locked
      // page whose text is gone) is named.
      const other = warnings.find((warning) => !warning.startsWith("Skipped "));
      app.toast(other
        ? `Final Draft can't hold ${items} in this script. ${other}`
        : `Cold Open left ${items} out of the Final Draft file. Check notes, sections and synopses outside scene headings.`, "info");
    }
    return xml;
  }
  return fountainText(script);
}

function nextDocumentChannel(): string {
  return desktop.platform === "darwin" && app.setting("workspace.openInTabs", true) ? CHANNELS.newTab : CHANNELS.newWindow;
}

/** A sidecar is a convenience; a damaged one must never stop a script from opening. */
async function restoreAfterOpen(session: DocumentSession): Promise<void> {
  try { await restoreTableReadForOpen(session); }
  catch (error) { app.toast(errorMessage(error), "error"); }
}

/** Keep the deliberate table-read choice out of the save itself; a failure here never invalidates the save. */
async function writeTableReadAfterSave(session: DocumentSession, target: App): Promise<void> {
  try { await writeTableReadSidecar(session); }
  catch (error) { target.toast(`Saved the script, but not the table read: ${errorMessage(error)}`, "error"); }
}

/** Words typed in a dialog may belong to the script under it. These two only list files. */
const inDialog = () => app.ui.paletteOpen || !!app.ui.modal && !["file.recent", "file.recover"].includes(app.ui.modal.id);
// A draft is free for a file when it's untouched, isn't waiting for another file this window was made for, and has no
// dialog over it.
const takesFile = (session: DocumentSession, path: string) => session.pristine && (session.opening === path || session.opening === null && !inDialog());

/** Open a file unless a window has it or is opening it. That one comes forward instead. */
async function openOnce(path: string, open: () => Promise<void>): Promise<void> {
  if (!isDesktop) return open();
  if (!await desktop.invoke<boolean>(CHANNELS.claimDocument, path)) return;
  try { await open(); } finally { await desktop.invoke(CHANNELS.releaseDocument, path); }
}

/** Save to a file the writer chose, unless another window has it or is opening it. */
async function saveOnce<T>(path: string, write: () => Promise<T>): Promise<T> {
  if (!isDesktop) return write();
  const claimed = await desktop.invoke<boolean>(CHANNELS.claimDocument, path, true).catch((error) => { throw new WriteFailed(errorMessage(error)); });
  if (!claimed) throw new WriteFailed(`${fileName(path)} wasn't saved because it's open in another window.`);
  try { return await write(); } finally { await desktop.invoke(CHANNELS.releaseDocument, path); }
}

/** Verify a file parses before opening another window or tab for it, so a damaged file never leaves a blank one behind. */
function checkReadable(file: OpenedFile): void {
  const { session } = readSession(file);
  session.destroy();
  session.doc.ydoc.destroy();
}

async function openFile(file: OpenedFile, waitingIn = app.session): Promise<void> {
  app.flushPending();
  const preview = editorFormat(file.name) ? "file.importEditor" : isPdf(file.name, file.data) ? "file.importPdf" : null;
  if (app.session !== waitingIn || !takesFile(waitingIn, file.path)) {
    if (!preview) checkReadable(file);
    await desktop.invoke(nextDocumentChannel(), file.path);
    return;
  }
  if (preview) {
    app.openModal(preview, { file, session: waitingIn });
    return;
  }
  const opened = await restoredSessionFromFile(file);
  if (app.session !== waitingIn || !takesFile(app.session, file.path)) {
    opened.destroy();
    opened.doc.ydoc.destroy();
    if (app.session.path !== file.path) await desktop.invoke(nextDocumentChannel(), file.path);
    return;
  }
  app.setSession(opened);
  await desktop.invoke(CHANNELS.addRecent, file.path);
  await restoreAfterOpen(app.session);
}

/** The message for a file that didn't open, naming it, since the window may be a new, empty one. */
export function openFailed(path: string, error: unknown): string {
  return `Couldn't open ${path.split("/").pop()}: ${errorMessage(error)}`;
}

export async function openPath(path: string): Promise<void> {
  if (app.session.path === path) return;
  app.flushPending();
  const waitingIn = app.session;
  await openOnce(path, async () => {
    const file = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path);
    if (app.session.path !== path) await openFile(file, waitingIn);
  });
}

const kindsOf = (losses: readonly Loss[]) => losses.filter((loss) => !loss.minor).map((loss) => loss.kind);

/** Approval travels with one operation, including a switch from Fountain to a Final Draft copy. */
async function confirmExchange(target: App, session: DocumentSession, format: SourceFormat, action: "save" | "export", approved: Set<string>, tableReadKept = false): Promise<ExchangeAnswer> {
  while (format !== "screenplay") {
    const lost = exchangeLosses(session.doc, format, { tableReadKept });
    const kinds = kindsOf(lost);
    if (kinds.every(kind => approved.has(kind))) break;
    const inFdx = format === "fdx" ? lost : exchangeLosses(session.doc, "fdx", { tableReadKept });
    const native = session.format === "screenplay" && !!session.path;
    const question = exchangeQuestion(session.name, format, action, lost, inFdx, native);
    const cancel = question.buttons.length - 1;
    const detail = action === "save" && isDesktop
      ? question.detail + "\n\nSave Anyway keeps a full copy on this Mac in File > Recover Unsaved Scripts."
      : question.detail;
    const answer = question.answers[await messageBox({ type: "warning", message: question.message, detail,
      buttons: question.buttons, defaultId: cancel, cancelId: cancel })] ?? "cancel";
    if (answer === "cancel") return answer;
    assertStillOpen(session, action, target);
    if (answer === "continue") for (const kind of kinds) approved.add(kind);
    if (answer === "fdx") {
      approved.clear();
      for (const kind of kindsOf(inFdx)) if (kinds.includes(kind)) approved.add(kind);
    }
    if (answer !== "continue") return answer;
  }
  return "continue";
}

/** A co-writer can add another kind of loss while this save waits for an earlier write. */
async function writeNamingLosses(target: App, session: DocumentSession, path: string, format: SourceFormat, approved: Set<string>, { tableReadKept = false, chosen = false } = {}): Promise<ExchangeAnswer> {
  for (;;) {
    const answer = await confirmExchange(target, session, format, "save", approved, tableReadKept);
    if (answer !== "continue") return answer;
    if (await saveTo(target, session, path, format, { approved, tableReadKept, chosen })) return answer;
  }
}
/** Origin for disk state merged in before a save; like sync updates, it is not undoable. */
const DISK_MERGE_ORIGIN = Symbol("disk-merge");
/** The script's file could not be written, as opposed to a save that stopped before it got that far. */
class WriteFailed extends Error {}
const isConflict = (error: unknown) => String(error).includes("FILE_CHANGED:");
const writeScript = (path: string, data: Uint8Array | string, expectedHash?: string): Promise<string> =>
  desktop.invoke<string>(CHANNELS.writeFile, path, data, expectedHash).catch((error) => { throw new WriteFailed(errorMessage(error)); });
/** Waits for work on this Mac's own files, but not for good: a drive can stop answering. */
const patiently = <T,>(work: Promise<T>): Promise<T> =>
  Promise.race([work, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error("The drive isn't responding.")), 5000); })]);
const saveQueues = new WeakMap<DocumentSession, Promise<unknown>>();
const keptComplete = new WeakSet<DocumentSession>();
/** Part of a co-writer's change is missing, and it can still come or the file is still whole. A script opened with a gap from long ago saves like any other. */
const isIncomplete = (session: DocumentSession) => session.doc.isWaiting && (session.fileGap !== session.doc.gap || collab.state.mode !== "idle" || collab.state.folder.active);
/** Part of a co-writer's change can still be missing. The script as it was before that goes to Draft History, before one with a gap takes the place of its file or recovery copy. Those are written whether or not it works. */
async function keepComplete(session: DocumentSession): Promise<void> {
  if (!session.doc.isWaiting) return void keptComplete.delete(session);
  if (!isDesktop || keptComplete.has(session)) return;
  keptComplete.add(session);
  try {
    const id = historyId(session, true), data = encodeLastComplete(session.doc, session.name, session.historyId);
    if (id && data) await patiently(recordVersion(id, "Before a missing co-writer change", data));
  } catch {
    app.toast("Draft History couldn't save the last version before some co-writer changes went missing. You can still save your script.", "error");
  }
}
async function saveTo(target: App, session: DocumentSession, path: string, format: SourceFormat,
  options: { approved: Set<string>; tableReadKept: boolean; chosen: boolean } | "autosave"): Promise<boolean> {
  const write = async () => {
    if (options === "autosave" && (target.session !== session || session.path !== path || session.format !== "screenplay" || session.readOnly || isIncomplete(session))) return false;
    assertStillOpen(session, "save", target);
    await keepComplete(session);
    assertStillOpen(session, "save", target);
    const losses = format === "screenplay" || options === "autosave" ? [] : exchangeLosses(session.doc, format, { tableReadKept: options.tableReadKept });
    const omitted = kindsOf(losses);
    if (options !== "autosave" && omitted.some(kind => !options.approved.has(kind))) return false;
    const expectedHash = session.path === path ? session.fileHash ?? undefined : undefined;
    const previousScript = backlotScript(session);
    // A native file carries its local-history identity, so snapshots taken later never have to write one into a
    // clean document and leave it looking edited.
    if (format === "screenplay") historyId(session, true);
    prepareProductionBaselineSave(session, format);
    const savedHeadings = productionHeadingIdentities(session);
    let version = session.version, gap = session.doc.gap;
    let copy: string | undefined;
    let hash: string;
    try {
      const data = format === "screenplay"
        ? await encodeForSave(session.doc, session.name, session.historyId)
        : serialize(session, format);
      if (options === "autosave" && target.session !== session) return false;
      assertStillOpen(session, "save", target);
      if (isDesktop && losses.length) {
        // Capture the same version as the text. A later edit gets its own crash backup.
        const full = encodeNative(session.doc, session.name, session.historyId);
        copy = await exchangeCopyPath();
        assertStillOpen(session, "save", target);
        await writeScript(copy, full);
        assertStillOpen(session, "save", target);
      }
      hash = await writeScript(path, data, expectedHash).catch((error) => {
        // Chosen again in Save As after the file there was moved or deleted: nothing is left to compare with.
        if (options === "autosave" || !options.chosen || !expectedHash || isConflict(error)) throw error;
        return writeScript(path, data);
      });
    } catch (error) {
      if (copy) await removeExchangeCopy(copy);
      // Another Mac syncing through the same folder, or another window, saved this .screenplay since we last did.
      // When it shares our history, merge what it has and save over it; anything else still goes to the writer.
      if (!isConflict(error) || format !== "screenplay" || session.path !== path) throw error;
      const disk = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path).catch(() => { throw error; });
      if (options === "autosave" && target.session !== session) return false;
      if (!disk.fileHash || !sharesHistory(session.doc, disk.data)) throw error;
      // The merge brings in the other copy's deletions too, and the save then replaces the only file on disk, so
      // keep this window's version in Draft History first. Without that copy, leave the decision to the writer.
      const label = "Before merging another copy";
      const before = encodeNative(session.doc, session.name, session.historyId);
      // Under this window's ID only. The merge may leave another copy's ID in the document's metadata, but the
      // window keeps its own and saves it into the file, so this is where the snapshot is found, now and after
      // reopening. Filing it under the merged ID too would write into whatever history that ID names.
      const idBefore = historyId(session, true);
      if (!idBefore) throw error;
      try {
        await recordVersion(idBefore, label, before);
      } catch {
        throw error;
      }
      const merged = mergeNativeFromDisk(session.doc, disk.data, DISK_MERGE_ORIGIN);
      if (merged === "unrelated") throw error;
      if (merged === "merged") {
        app.toast("Merged changes from another copy of this script. Your version before the merge is in Draft History.", "info");
      }
      version = session.version;
      gap = session.doc.gap;
      const data = await encodeForSave(session.doc, session.name, session.historyId);
      assertStillOpen(session, "save", target);
      hash = await writeScript(path, data, disk.fileHash);
    }
    // A save represents a specific document version even if a collaborator changes the draft mid-write.
    const productionBaseline = sessionBaseline(session);
    const previousCopy = session.exchangeSave?.copy;
    session.exchangeSave = losses.length ? { path, format, approved: omitted, copy } : undefined;
    session.fileHash = hash;
    session.fileGap = gap;
    session.markSaved(path, format, baseName(path.split("/").pop() ?? path), version);
    const savedScript = backlotScript(session);
    if (isDesktop && (previousScript.path !== path || previousScript.fileHash !== savedScript.fileHash)) {
      try { await desktop.invoke("backlot:script-saved", previousScript, savedScript); }
      catch (error) { app.toast(`Script saved. Choose the Backlot project again. ${errorMessage(error)}`, "error"); }
    }
    try { await persistProductionBaseline(session, productionBaseline, savedHeadings); }
    catch (error) { app.toast(`Saved the script, but not the production baseline: ${errorMessage(error)}`, "error"); }
    await desktop.invoke(CHANNELS.addRecent, path);
    if (!session.dirty) void clearBackup(session);
    if (previousCopy) await removeExchangeCopy(previousCopy);
    return true;
  };
  // The caller of a failed save sees its own error. A later Save still gets a turn.
  const next = (saveQueues.get(session) ?? Promise.resolve()).then(write, write);
  saveQueues.set(session, next);
  try { return await next; } finally { if (saveQueues.get(session) === next) saveQueues.delete(session); }
}
/** Optional in-place saving is native-only and never opens a dialog or overwrites an external edit. "paused" when it waits for the rest of a co-writer's change. */
export async function autosaveNative(target: App = app): Promise<boolean | "paused"> {
  target.flushPending(); const session = target.session;
  if (!isDesktop || !session.path || session.format !== "screenplay" || session.readOnly || !session.dirty || !session.fileHash) return false;
  return await saveTo(target, session, session.path, "screenplay", "autosave") || isIncomplete(session) && "paused";
}

export async function save(target: App = app): Promise<boolean> {
  // A section title or synopsis still being typed goes into the document first, so Save writes what the writer sees.
  target.flushPending();
  const session = target.session;
  assertOpened(session);
  if (!session.path || session.path.startsWith("browser:") && !isDesktop) return saveAs(target);
  try {
    const storage = await chooseTableReadStorage(session);
    assertStillOpen(session, "save", target);
    if (storage === "master") return saveAs(target, "screenplay");
    const last = session.exchangeSave;
    const approved = new Set(last?.path === session.path && last.format === session.format ? last.approved : []);
    const answer = await writeNamingLosses(target, session, session.path, session.format, approved, { tableReadKept: keepsTableReadFile(session) });
    if (answer === "fdx" || answer === "screenplay") return saveAs(target, answer, approved);
    if (answer === "cancel") return false;
    await writeTableReadAfterSave(session, target);
    return true;
  } catch (error) {
    if (!isConflict(error)) return saveElsewhere(target, session, session.format, error);
    const choice = await messageBox({
      type: "warning", message: "This script was changed outside this window.",
      detail: "Your edits are still here. Save a separate copy to keep both versions, or reload the file from disk.",
      buttons: ["Save a Copy…", "Reload Disk Version…", "Cancel"], defaultId: 0, cancelId: 2,
    });
    if (choice === 0) {
      assertStillOpen(session, "save", target);
      return saveAs(target, session.format);
    }
    if (choice === 1) {
      // The writer may have moved to another script while this sheet was up.
      if (target.session !== session) return false;
      const yes = await messageBox({
        type: "warning", message: "Replace your unsaved draft with the disk version?",
        detail: "Any edits not in the file on disk will be lost. Save a copy instead to keep both.",
        buttons: ["Keep My Draft", "Reload Disk Version"], defaultId: 0, cancelId: 0,
      });
      if (yes !== 1 || target.session !== session) return false;
      // The draft can still change while the disk file is read: typing, Undo, a production setting such as Revision
      // Mode, a co-writer. Reloading then would drop that change unasked, so any change at all keeps the draft. So
      // does a Save As meanwhile: the draft now belongs to another file, and the one being read is no longer its own.
      const { version, path, format } = session;
      const file = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path!);
      // The writer may have moved to another script while the file was read, or its baseline restored.
      if (target.session !== session) return false;
      const reloaded = await restoredSessionFromFile(file);
      target.flushPending();
      if (target.session !== session || session.version !== version || session.path !== path || session.format !== format) {
        reloaded.destroy();
        reloaded.doc.ydoc.destroy();
        if (target.session === session) target.toast("Kept your draft, because it changed while the disk version was being read.", "info");
        return false;
      }
      target.setSession(reloaded);
      await restoreAfterOpen(reloaded);
      return true;
    }
    return false;
  }
}

/** Say why the file couldn't be written and offer another one, so a failed save never leaves the draft with nowhere to go. */
async function saveElsewhere(target: App, session: DocumentSession, format: SourceFormat, error: unknown): Promise<boolean> {
  if (!(error instanceof WriteFailed)) throw error;
  const choice = await messageBox({
    type: "warning", message: isConflict(error) ? "This script was changed outside this window." : error.message,
    detail: "Your edits are still open in this window. Use Save As to keep them in another file.",
    buttons: ["Save As…", "Cancel"], defaultId: 0, cancelId: 1,
  });
  if (choice !== 0) return false;
  assertStillOpen(session, "save", target);
  return saveAs(target, format);
}

export async function saveAs(target: App = app, format: SourceFormat = "screenplay", approved = new Set<string>()): Promise<boolean> {
  target.flushPending();
  const session = target.session;
  assertOpened(session);
  if (format !== "screenplay") {
    const storage = await chooseTableReadStorage(session);
    assertStillOpen(session, "save", target);
    if (storage === "master") return saveAs(target, "screenplay");
  }
  const answer = await confirmExchange(target, session, format, "save", approved);
  if (answer === "fdx" || answer === "screenplay") return saveAs(target, answer, approved);
  if (answer === "cancel") return false;
  const extension = format === "screenplay" ? NATIVE_EXTENSION : format;
  const path = await chooseDestination(session, {
    title: format === "screenplay" ? "Save" : `Export ${format === "fdx" ? "Final Draft" : "Fountain"}`,
    defaultPath: `${session.name}.${extension}`,
    filters: format === "screenplay" ? NATIVE_FILTER : [{ name: format === "fdx" ? "Final Draft" : "Fountain", extensions: [extension] }],
  }, "save", target);
  if (!path) return false;
  let late: ExchangeAnswer;
  try { late = await saveOnce(path, () => writeNamingLosses(target, session, path, format, approved, { chosen: true })); }
  catch (error) { return saveElsewhere(target, session, format, error); }
  if (late === "fdx" || late === "screenplay") return saveAs(target, late, approved);
  if (late === "cancel") return false;
  await writeTableReadAfterSave(session, target);
  return true;
}

async function exportAs(format: "fdx" | "fountain", approved = new Set<string>()): Promise<void> {
  app.flushPending();
  const session = app.session;
  assertOpened(session);
  resolveSceneNumbersForDelivery(session);
  assertUniqueSceneNumbers(session.script());
  const answer = await confirmExchange(app, session, format, "export", approved);
  if (answer === "fdx") return exportAs("fdx", approved);
  if (answer === "screenplay") { await saveAs(app, "screenplay"); return; }
  if (answer === "cancel") return;
  // Deliver the exact checked version even if a co-writer edits while the save dialog is open.
  assertStillOpen(session, "export");
  assertUniqueSceneNumbers(session.script());
  const version = session.version;
  if (!await confirmFormat(app, session.script(), "export")) return;
  assertStillOpen(session, "export");
  if (session.version !== version) return exportAs(format, approved);
  const data = serialize(session, format), keep = holdExportedVersion(session);
  const path = await chooseDestination(session, {
    title: `Export ${format === "fdx" ? "Final Draft" : "Fountain"}`,
    defaultPath: `${session.name}.${format}`,
    filters: [{ name: format === "fdx" ? "Final Draft" : "Fountain", extensions: [format] }],
  });
  if (!path) return;
  if (session.path === path) throw new Error("Choose a different name for the export. Use File > Save to update the open script.");
  await desktop.invoke(CHANNELS.writeFile, path, data);
  app.toast(`Exported ${path.split("/").pop()}`, "success");
  await keep?.(path);
}

async function exportSex(): Promise<void> {
  app.flushPending();
  const session = app.session;
  assertOpened(session);
  resolveSceneNumbersForDelivery(session);
  assertUniqueSceneNumbers(session.script());
  // toScript already projects tags authored in the app, so their definitions resolve here.
  const script = session.script();
  const headings = new Set(script.paragraphs.filter(p => p.type === "sceneHeading").map(p => p.id));
  if (!await confirmFormat(app, script, "export", headings)) return;
  const data = schedulingBreakdown(script, currentPagination(app, script)), keep = holdExportedVersion(session);
  const path = await chooseDestination(session, {
    title: "Export Movie Magic Scheduling",
    defaultPath: `${session.name}.sex`,
    filters: [{ name: "Movie Magic Scheduling", extensions: ["sex"] }],
  });
  if (!path) return;
  await desktop.invoke(CHANNELS.writeFile, path, data);
  app.toast(`Exported ${path.split("/").pop()}`, "success");
  await keep?.(path);
}

/** What closing does to co-writers on a session this Mac hosts. A team relay goes on without it. */
function disconnects(): string {
  const { mode, inviteRoute, participants } = collab.state;
  const others = participants.filter((person) => !person.self).length;
  return mode === "host" && inviteRoute !== "relay" && others ? disconnectNote(others) : "";
}

/** Close requests this window has started, and whether one is being handled now. */
let closesStarted = 0, closing = false;
export function isClosing(): boolean { return closing; }
const isRewriteWindow = () => app.features.some(f => f.id === "rewrite-window");
/** Scripts whose last close was kept open by an edit made after the writer answered; the next close asks even if that edit was saved. */
const askOnNextClose = new WeakSet<DocumentSession>();
/** The script and version this window agreed to close for a quit that is still asking other windows. */
interface Agreement { quit: number; session: DocumentSession; version: number }
let agreedToQuit: Agreement | null = null;
/** Stops watching for what comes in after this window's last answer in the last step of a quit. */
let answeredQuit = () => {};
/** Something was typed or clicked in this window since confirmForms last looked. A form changes nothing in the script until it is saved. */
let touched = false;
const touch = () => { touched = true; };

/** Ask about words that are only in an open form or note so far. False when the writer goes back to them. */
async function confirmForms(): Promise<boolean> {
  touched = false;
  if (app.closeGuard && !await app.closeGuard()) return false;
  // A pending draft makes the document dirty, so closing asks instead of dropping it.
  const written = app.flushPending(), title = titleWithoutWords(app.session);
  if (written && !title || await messageBox({
    type: "warning", message: "Some of what you typed isn't in the script yet.",
    detail: "The open note shows why. If you continue, that text will be lost.",
    buttons: ["Go Back", "Continue"], defaultId: 0, cancelId: 0,
  }) === 1) return true;
  if (title) showUnsaved(title);
  return false;
}

/**
 * Ask to save unsaved changes. Resolves true when it is fine to discard the document. `answered` runs as soon as
 * the writer has answered (or there was nothing to ask), before any save starts. What the writer `agreed` to and has
 * not changed since is not asked again.
 */
export async function confirmDiscard(action = "closing", answered?: () => void, agreed?: Agreement): Promise<boolean> {
  const again = agreed?.session === app.session ? agreed : undefined;
  if (again && !touched) app.flushPending();
  else if (!await confirmForms()) { answered?.(); return false; }
  const session = app.session;
  if (again?.session === session && again.version === session.version) { answered?.(); return true; }
  const leaving = disconnects();
  if (!session.dirty && !askOnNextClose.has(session)) {
    const stop = !leaving || await messageBox({ type: "warning", message: "Stop sharing with your co-writers?", detail: leaving, buttons: ["Keep Sharing", "Stop Sharing"], defaultId: 0, cancelId: 0 }) === 1;
    answered?.();
    return stop;
  }
  const choice = await messageBox({
    type: "warning",
    message: `Save changes to "${session.name}" before ${action}?`,
    // Asked again after a late edit kept the last close open (E25): that edit may already be saved.
    detail: (isRewriteWindow()
      ? "Save keeps this scene in a separate file. Choose Cancel, then Review rewrite… to update the original script."
      : session.dirty ? collab.state.folder.active ? "Folder sync has already shared your changes. Even if you don't save, they'll come back when you reopen the script." : "Your changes are lost if you don't save them." : "The script changed while the window was closing. That change is already saved.") + (leaving && ` ${leaving}`),
    buttons: ["Save", "Don't Save", "Cancel"],
    defaultId: 0,
    cancelId: 2,
  });
  answered?.();
  if (choice === 2) return false;
  if (choice === 0) {
    // A Save that fails, is cancelled, or leaves the script dirty (typing while it wrote) keeps the window open, so
    // the next close still asks, even if autosave saves that typing first.
    const saved = (await save()) && !app.session.dirty;
    if (saved) askOnNextClose.delete(session);
    else askOnNextClose.add(session);
    return saved;
  }
  askOnNextClose.delete(session);
  return true;
}

/** Only what needs the writer: a failed recovery copy, or a full draft that is kept nowhere else. The title bar has the unsaved dot and Save. */
function RecoveryStatus() {
  const session = useSession();
  const { dirty, readOnly } = useSessionState();
  const health = useRecoveryHealth(session.id);
  if (!isDesktop) return null;
  if (!dirty) return session.exchangeSave?.copy && !readOnly
    ? <button className="recovery-health recovery-save" title="File > Recover Unsaved Scripts holds the full draft on this Mac."
        onMouseDown={keepFocus} onClick={(event) => void runFromButton(event.currentTarget, "file.saveAs")}>Full draft on this Mac · Save a Cold Open copy…</button>
    : null;
  if (health.state !== "error") return null;
  return <button className="recovery-health recovery-health-error" title={health.reason} aria-label={`Recovery backup failed: ${health.reason}. Retry now`}
    onMouseDown={keepFocus} onClick={() => void runBackup(app.session)}>Recovery failed · Retry</button>;
}
// Keep the last successful save until both writes finish. A failed or cancelled write leaves that copy intact.
async function exchangeCopyPath(): Promise<string> {
  return `${await desktop.invoke<string>("files:autosave-dir")}/${crypto.randomUUID()}.exchange.${NATIVE_EXTENSION}`;
}

async function removeExchangeCopy(path: string): Promise<void> {
  await desktop.invoke("files:remove-autosave", path).catch(() => undefined);
}

// Crash recovery: a dirty document is copied to userData/autosave every 30 seconds.
async function backupPath(session: DocumentSession): Promise<string | null> {
  if (!isDesktop) return null;
  const dir = await desktop.invoke<string>("files:autosave-dir");
  return `${dir}/${session.id}.${NATIVE_EXTENSION}`;
}
async function writeBackup(session: DocumentSession): Promise<SavedRecovery> {
  const last = recoveryHealth(session.id);
  // A dirty script can sit untouched for hours. Reuse a backup only while the exact file is still there.
  if (last.state === "saved" && last.version === session.version) {
    const intact = await desktop.invoke<boolean>("files:check-autosave", session.id, last.bytes, last.hash).catch(() => false);
    if (intact && last.version === session.version && last.title === session.name && last.historyId === session.historyId) return last;
  }
  const path = await backupPath(session);
  if (!path) throw new Error("The recovery folder is unavailable.");
  await keepComplete(session);
  const { version, name: title, historyId } = session;
  const data = await encodeForSave(session.doc, title, historyId);
  const hash = await desktop.invoke<string>(CHANNELS.writeFile, path, data);
  return { state: "saved", at: Date.now(), version, title, historyId, bytes: data.byteLength, hash };
}
// The backup write in flight for each session. clearBackup waits for it, because the main process finishes a
// write even after this window is gone, and a copy landing after the clear would come back at next launch.
const backupWrites = new Map<string, Promise<SavedRecovery>>();
async function runBackup(session: DocumentSession): Promise<void> {
  if (!session.dirty || !isDesktop || backupWrites.has(session.id) || backupCleanups.has(session.id)) return;
  const write = writeBackup(session);
  backupWrites.set(session.id, write);
  let result: RecoveryHealth;
  try {
    result = await write;
  } catch (error) {
    result = { state: "error", reason: errorMessage(error) };
  }
  // clearBackup took this write over; the copy is being removed, so its outcome no longer matters.
  if (backupWrites.get(session.id) !== write) return;
  backupWrites.delete(session.id);
  setRecoveryHealth(session.id, result);
}
/** Whether the recovery copy has the script as it is now, or at least as it was at another version. */
function isBackedUp(session: DocumentSession, version = session.version): boolean {
  const last = recoveryHealth(session.id);
  return last.state === "saved" && last.version >= version;
}
/** Write a recovery copy of the script as it is now. One already being written or removed is older, so that ends first. False when it can't be written. */
async function backUpNow(session: DocumentSession): Promise<boolean> {
  for (let busy; (busy = backupWrites.get(session.id) ?? backupCleanups.get(session.id));) await busy.catch(() => undefined);
  await runBackup(session);
  return recoveryHealth(session.id).state === "saved";
}
// One cleanup per session at a time. Save starts one without waiting; the close that follows must wait for that
// same cleanup, and the backup write it waits on, before the window goes.
const backupCleanups = new Map<string, Promise<void>>();
export function clearBackup(session: DocumentSession): Promise<void> {
  const running = backupCleanups.get(session.id);
  if (running) return running;
  const cleanup = removeBackup(session).finally(() => backupCleanups.delete(session.id));
  backupCleanups.set(session.id, cleanup);
  return cleanup;
}
async function removeBackup(session: DocumentSession): Promise<void> {
  const write = backupWrites.get(session.id);
  backupWrites.delete(session.id);
  await write?.catch(() => undefined);
  // A stale backup must not be reported on the next edit.
  forgetRecoveryHealth(session.id);
  const path = await backupPath(session);
  if (path) await desktop.invoke("files:remove-autosave", path).catch(() => undefined);
  if (session.recoveredFrom) {
    await desktop.invoke("files:remove-autosave", session.recoveredFrom).catch(() => undefined);
    session.recoveredFrom = null;
  }
}

/**
 * Load a crash-recovery copy as an unsaved document. The copy stays on disk until the recovered document is
 * saved or discarded, so nothing is lost if the window closes or the app crashes again first. A new draft made from
 * a Draft History version (history/versions.ts) arrives the same way.
 */
async function recoverPath(path: string, mode: "recover" | "draft" = "recover"): Promise<void> {
  app.flushPending();
  if (!app.session.pristine) {
    await desktop.invoke(CHANNELS.newWindow, path, mode);
    return;
  }
  const file = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path);
  if (!app.session.pristine) {
    await desktop.invoke(CHANNELS.newWindow, path, mode);
    return;
  }
  const waitingIn = app.session;
  const session = await restoredSessionFromFile(file);
  if (app.session !== waitingIn || !takesFile(app.session, path)) {
    await desktop.invoke(CHANNELS.newWindow, path, mode);
    return;
  }
  session.path = null;
  // A backup's file name is the session ID; the script's title is in the backup's header.
  const { header } = nativeContents(file.data);
  session.name = mode === "draft" ? header.title || "Untitled" : `${header.title || session.name} (recovered)`;
  session.recoveredFrom = path;
  session.markDirty();
  app.setSession(session);
}

interface RecoveryPreview { name: string; savedAt: string; preview: string; error?: string; }
const isExchangeCopy = (path: string) => path.endsWith(".exchange.screenplay");
async function recoveryPreview(path: string): Promise<RecoveryPreview> {
  try {
    const file = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path);
    const { header, doc } = decodeNative(file.data);
    try {
      const lines: string[] = [];
      for (const p of doc.paragraphs()) {
        const line = plainText(p.runs).trim();
        if (line) lines.push(line);
        if (lines.length === 3) break;
      }
      return { name: header.title || "Unnamed draft", savedAt: header.savedAt || "", preview: lines.join(" · ").slice(0, 240) };
    } finally { doc.ydoc.destroy(); }
  } catch (failure) {
    return { name: "Recovery copy", savedAt: "", preview: "Preview unavailable. The file is kept.", error: errorMessage(failure) };
  }
}

function RecoverModal({ close, props }: ModalProps<{ files: string[] }>) {
  const [left, setLeft] = useState(props.files);
  const [details, setDetails] = useState<Record<string, RecoveryPreview>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    // Each file can include a whole storyboard. Read one at a time and stop when the window closes.
    void (async () => {
      for (const path of props.files) {
        const preview = await recoveryPreview(path);
        if (!active) return;
        setDetails(previous => ({ ...previous, [path]: preview }));
      }
    })();
    return () => { active = false; };
  }, [props.files]);
  // Each Recover button waits for its preview, so the dialog opens on Keep for later. Move to the first draft unless the
  // writer has gone somewhere else.
  const list = useRef<HTMLDivElement>(null), keep = useRef<HTMLButtonElement>(null);
  const ready = left.some((path) => details[path]);
  useEffect(() => {
    const active = document.activeElement;
    if (ready && !busy && (!active || active === document.body || active === keep.current || active.matches(".modal"))) {
      list.current?.querySelector<HTMLElement>("button:enabled")?.focus();
    }
  }, [ready, busy, left]);
  const recover = async (path: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await recoverPath(path);
      const rest = left.filter((p) => p !== path);
      setLeft(rest);
      if (!rest.length) close();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  const discard = async () => {
    if (busy || !left.length) return;
    const one = left.length === 1;
    const choice = await messageBox({
      type: "warning", message: `Discard ${left.length} recovery ${one ? "copy" : "copies"}?`,
      detail: left.some(isExchangeCopy)
        ? one ? "This permanently deletes the full draft saved on this Mac. It may be the only copy of notes and pictures that Final Draft and Fountain files don't save."
          : "This will permanently delete full drafts saved on this Mac. They may be the only copies of notes and pictures left out of Final Draft or Fountain files."
        : one ? "This recovery copy will be permanently deleted. Keep Copy leaves it for later."
          : "These recovery copies will be permanently deleted. Keep Copies leaves them for later.",
      buttons: one ? ["Keep Copy", "Discard Copy"] : ["Keep Copies", "Discard Copies"], defaultId: 0, cancelId: 0,
    });
    if (choice !== 1) return;
    setBusy(true); setError("");
    try {
      for (const path of left) await desktop.invoke("files:remove-autosave", path);
      setLeft([]); close();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  return <div>
    {error && <p role="alert">{error}</p>}
    <div className="recovery-list" ref={list}>{left.map((path) => {
      const info = details[path];
      return <div key={path} className="recovery-copy">
        <div>
          <strong>{info?.name ?? "Loading draft…"}</strong>
          {isExchangeCopy(path) && <small>Full draft from a Final Draft or Fountain save</small>}
          {info?.savedAt ? <small>Recovery copy: {new Date(info.savedAt).toLocaleString()}</small> : null}
          {info?.preview ? <span>{info.preview}</span> : null}
          {info?.error ? <small>{info.error}</small> : null}
        </div>
        <button type="button" className="button primary" disabled={busy || !info} aria-label={info && `Recover ${info.name}`}
          onClick={() => void recover(path)}>Recover</button>
      </div>;
    })}</div>
    <div className="modal-actions">
      <button ref={keep} type="button" className="button" disabled={busy} onClick={close}>Keep for later</button>
      <button type="button" className="button" disabled={busy || !left.length} onClick={() => void discard()}>{left.length === 1 ? "Discard copy…" : "Discard copies…"}</button>
    </div>
  </div>;
}

/** The page a new script starts with. An untouched template has more on it, or its own layout. */
function isBlank(session: DocumentSession): boolean {
  const { paragraphs, titlePage, fdx, template } = session.script();
  return paragraphs.length === 1 && paragraphs[0]!.type === "sceneHeading" && !plainText(paragraphs[0]!.runs) && !titlePage.length && !fdx && !template;
}

const feature: Feature = {
  id: "file",
  commands: [
    { id: "file.new", label: "New", menu: "File", group: "new", accelerator: "CmdOrCtrl+N", inDialogs: true, run: async (a) => {
      a.flushPending();
      const { session } = a;
      if (session.pristine && (session.opening || isBlank(session))) return;
      // A script shared with a co-writer, or joined from one, can be pristine too. It keeps its window. So does a script
      // under an open dialog, whose words may not be in it yet.
      if (!a.ui.modal && !a.ui.paletteOpen && session.pristine && session.name === "Untitled" && collab.state.mode === "idle") {
        a.setSession(DocumentSession.untitled());
        a.setView("script");
        requestAnimationFrame(() => { if (!a.ui.modal) a.editor?.focus(); });
        return;
      }
      if (isDesktop) await desktop.invoke(CHANNELS.newWindow);
      else if (await confirmDiscard("starting a new script")) a.setSession(DocumentSession.untitled());
    } },
    { id: "file.open", label: "Open…", menu: "File", group: "open", accelerator: "CmdOrCtrl+O", run: async () => {
      const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, { title: "Open", filters: OPEN_FILTERS });
      if (file) await openOnce(file.path, () => openFile(file)).catch((error) => { throw new Error(openFailed(file.name, error)); });
    } },
    { id: "file.importEditor", label: "Import Screenplay…", menu: "File", group: "open", run: async () => {
      const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, { title: "Import Screenplay", filters: [EDITOR_FILTER] });
      if (file) await openFile(file);
    } },
    { id: "file.importPdf", label: "Import PDF…", menu: "File", group: "open", run: async () => {
      const [file] = await desktop.invoke<OpenedFile[]>(CHANNELS.openDialog, {
        title: "Import PDF", filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (file) await openFile(file);
    } },
    { id: "file.save", label: "Save", menu: "File", group: "save", accelerator: "CmdOrCtrl+S", inDialogs: true, run: (a) => save(a) },
    { id: "file.saveAs", label: "Save As…", menu: "File", group: "save", accelerator: "CmdOrCtrl+Shift+S", run: (a) => saveAs(a) },
    // Its dialog and the templates themselves are in the document-style feature.
    { id: "template.save", label: "Save as Template…", menu: "File", group: "save", enabled: (a) => isDesktop && !a.session.opening, run: (a) => { a.flushPending(); a.openModal("template.save"); } },
    { id: "file.revert", label: "Revert to Saved…", menu: "File", group: "save",
      enabled: (a) => !!a.session.path && a.session.dirty,
      run: async (a) => {
        // The unsaved edits are in the sync folder by now, and would come straight back.
        if (collab.state.folder.active) throw new Error("Folder sync has already shared these edits, so Revert can't discard them. Use Undo, or restore an earlier version from Draft History.");
        const waitingIn = a.session, path = waitingIn.path!, closes = closesStarted;
        // The writer may have moved to another script while the file was read, or its baseline restored. A close
        // that started meanwhile asked about this draft, and its answer (Save, say) is the one that stands. A Save As
        // meanwhile gave the draft another file, and the one being read is no longer its own.
        const stale = () => a.session !== waitingIn || waitingIn.path !== path || closing || closesStarted !== closes;
        const choice = await messageBox({ message: `Revert "${waitingIn.name}" to the saved version?`, detail: "Your unsaved changes will be lost.", buttons: ["Revert", "Cancel"], cancelId: 1 });
        if (choice !== 0 || stale()) return;
        const file = await desktop.invoke<OpenedFile>(CHANNELS.readFile, path);
        if (stale()) return;
        const session = await restoredSessionFromFile(file);
        if (stale()) return;
        a.setSession(session);
        await restoreAfterOpen(session);
      } },
    { id: "file.recover", label: "Recover Unsaved Scripts…", menu: "File", group: "save", enabled: () => isDesktop,
      run: async (a) => {
        const files = await desktop.invoke<string[]>("files:list-all-autosaves");
        if (!files.length) {
          a.toast("No unsaved recovery copies were found.", "info");
          return;
        }
        a.openModal("file.recover", { files });
      } },
    { id: "file.exportFdx", label: "Export Final Draft (.fdx)…", menu: "File", group: "export-primary", run: () => exportAs("fdx") },
    { id: "file.exportFountain", label: "Export Fountain…", menu: "File", group: "export-primary", run: () => exportAs("fountain") },
    { id: "file.exportSex", label: "Export Movie Magic Scheduling (.sex)…", menu: "File", group: "export-primary", run: () => exportSex() },
    { id: "file.reveal", label: "Show in Finder", menu: "File", group: "reveal", enabled: (a) => !!a.session.path && isDesktop,
      run: (a) => desktop.invoke(CHANNELS.revealInFinder, a.session.path) },
  ],
  status: [{ id: "file.recovery", order: 5, component: RecoveryStatus }],
  modals: [
    { id: "file.importEditor", title: "Import Screenplay", width: 660, component: EditorImport },
    { id: "file.importPdf", title: "Import PDF", width: 640, component: PdfImport },
    { id: "file.recover", title: "Recover Unsaved Scripts", width: 520, component: RecoverModal },
  ],
  activate(a) {
    // Window title, edited dot and proxy icon.
    const syncTitle = () => {
      const s = a.session;
      void desktop.invoke(CHANNELS.setWindowState, { title: isDesktop ? windowTitle(s.name, s.path) : s.name, edited: s.dirty, ...(s.path ? { path: s.path } : {}),
        recovery: [`${s.id}.${NATIVE_EXTENSION}`, ...(s.recoveredFrom ? [s.recoveredFrom.split("/").pop()!] : [])] });
      a.refreshMenu();
    };
    let offState = a.session.onState(syncTitle);
    a.onSession((session, previous) => {
      offState();
      offState = session.onState(syncTitle);
      syncTitle();
      void clearBackup(previous);
    });
    syncTitle();

    const rewriting = isRewriteWindow();
    desktop.on(CHANNELS.openPath, (path) => {
      const opening = rewriting ? desktop.invoke(CHANNELS.newWindow, path) : openPath(path as string);
      void opening.catch((error) => a.toast(openFailed(path as string, error), "error"));
    });
    desktop.on("files:exchange-copy-removed", (path) => {
      // Recover Unsaved Scripts can discard the full copy from another window.
      const session = a.session;
      if (typeof path !== "string" || session.exchangeSave?.copy !== path) return;
      session.exchangeSave = undefined;
      session.markDirty();
      a.toast("The full copy on this Mac was removed. Save a Cold Open copy to keep this draft.", "info");
    });
    desktop.on(CHANNELS.showError, (message) => {
      if (typeof message === "string" && message) a.toast(message, "error");
    });
    for (const event of ["input", "pointerdown", "click"]) window.addEventListener(event, touch, true);
    desktop.on(CHANNELS.quitReleased, () => { answeredQuit(); a.hold(false); });
    desktop.on(CHANNELS.closeRequested, async (...args) => {
      const [quit, step] = args as [number, QuitStep];
      const agreed = quit && agreedToQuit?.quit === quit ? agreedToQuit : undefined;
      if (step === "hold") {
        // Leaving a field can put its words in the script, so this comes before the comparison.
        a.hold(true);
        a.flushPending();
        const same = !touched && agreed?.session === a.session && agreed.version === a.session.version;
        if (!same) a.hold(false);
        await desktop.invoke(CHANNELS.quitHeld, step, same);
        return;
      }
      if (step === "finish" || step === "close" && quit) {
        // Every window has agreed and is held, but a co-writer's change, a dictation or an AI result can still come in.
        const { session } = a, since = agreed?.session === session ? agreed.version : undefined;
        const same = !session.dirty || since === session.version;
        // Co-writers can type faster than a copy is written. Theirs is in their own scripts too, so in the end a copy from
        // after the window agreed will do if it has all that came in here.
        const settled = same || isBackedUp(session, step === "finish" ? Math.max((since ?? 0) + 1, session.ownVersion) : undefined) && "kept";
        // More can come in while the copy is written, so then this is asked again. With no copy, the main process asks the
        // writer, unless an autosave has just saved it all.
        if (!settled && !await backUpNow(session) && session.dirty) return;
        // Another window may take longer to answer. What comes in here until then counts too.
        answeredQuit();
        if (settled) answeredQuit = session.onChange(() => {
          if (step === "close" || session.ownVersion === session.version) void desktop.invoke(CHANNELS.quitHeld, step, "more");
        });
        await desktop.invoke(CHANNELS.quitHeld, step, settled);
        return;
      }
      if (rewriting && a.session.readOnly) {
        await desktop.invoke("shell:close-cancelled");
        return;
      }
      // The main process ignores further close requests until it hears back, so every path must answer.
      // The writer can still type, undo or redo after answering the sheet, while Save and the backup cleanup run.
      // That edit would go with the window, so it keeps the window open and the next close asks again.
      let watched: DocumentSession | null = null, edited = false;
      const onUpdate = (_update: Uint8Array, origin: unknown) => {
        if (origin === LOCAL_ORIGIN || origin === watched?.undo) edited = true;
      };
      const watch = (session: DocumentSession) => {
        watched?.doc.ydoc.off("update", onUpdate);
        watched = session;
        session.doc.ydoc.on("update", onUpdate);
      };
      closesStarted++; closing = true;
      try {
        let allowed = false;
        try {
          allowed = await confirmDiscard("closing", () => watch(a.session), agreed);
        } catch (error) {
          a.toast(`Couldn't save: ${errorMessage(error)}`, "error");
        }
        if (!allowed) { await desktop.invoke("shell:close-cancelled"); return; }
        // Reload disk version, chosen during Save, replaces the session on purpose; its replacement is what closes.
        const approved = a.session;
        // Another window can still call the quit off, so this one keeps its recovery copy and its unsaved changes.
        if (step === "ask") {
          agreedToQuit = { quit, session: approved, version: approved.version };
          await desktop.invoke(CHANNELS.closeAllowed);
          return;
        }
        if (watched !== approved) { edited = false; watch(approved); }
        // Any change from here on (a production setting such as Revision Mode, too) would go with the window.
        const settled = approved.version;
        await patiently(clearBackup(approved)).catch(() => undefined);
        // Words typed in a form since then would go too.
        const goBack = touched && !await confirmForms();
        a.hold(true);
        a.flushPending();
        // An Open that landed during the cleanup put another script in this window.
        const changed = edited || approved.version !== settled;
        if (goBack || changed || a.session !== approved) {
          // The writer saw the window stay open; ask on the next close even if autosave saves the change first.
          if (changed) askOnNextClose.add(approved);
          a.hold(false);
          await desktop.invoke("shell:close-cancelled");
          return;
        }
      } finally {
        closing = false;
        (watched as DocumentSession | null)?.doc.ydoc.off("update", onUpdate);
      }
      await desktop.invoke(CHANNELS.closeAllowed);
    });
    if (!isDesktop) {
      window.addEventListener("beforeunload", (event) => {
        if (a.session.dirty) event.preventDefault();
      });
    }

    const params = new URLSearchParams(location.search);
    const initial = params.get("open");
    const drafting = params.get("draft");
    const recovering = drafting ?? params.get("recover");
    const template = params.get("template");
    // This window was made for `initial`. App's constructor locked its empty draft until the file is in
    // (DocumentSession.setOpening); close the empty window if the open fails, and unlock otherwise.
    const placeholder = initial ? a.session : null;
    if (initial) placeholder!.setOpening(initial);
    let closedOnFailure = false;
    const opening = initial
      ? openPath(initial).catch(async (error) => {
          if (isDesktop && a.session === placeholder && placeholder!.pristine) {
            const closed = await desktop.invoke<boolean>(CHANNELS.openFailed).catch(() => false);
            if (closed) { closedOnFailure = true; return; }
          }
          a.toast(openFailed(initial, error), "error");
        }).finally(() => placeholder!.setOpening(null))
      : Promise.resolve();
    if (recovering) void recoverPath(recovering, drafting ? "draft" : "recover").catch((error) => a.toast(`Couldn't ${drafting ? "open the draft" : "recover the script"}: ${errorMessage(error)}`, "error"));
    // A new window opened from New from Template starts on that template's layout and act structure.
    if (!initial && !recovering && isTemplateId(template)) a.setSession(DocumentSession.untitled(template));
    const ownTemplate = !initial && !recovering ? ownTemplateName(template) : null;
    if (ownTemplate !== null) {
      // Locked like a window opening a file, so nothing typed meanwhile goes into a script about to be replaced.
      const empty = a.session;
      empty.setOpening(ownTemplate);
      void openTemplate(ownTemplate).then((session) => {
        if (a.session === empty) a.setSession(session);
        else session.destroy();
      }).catch((error) => a.toast(errorMessage(error), "error")).finally(() => empty.setOpening(null));
    }
    // Tell the main process this window now receives open-file messages (it queues them until then).
    void desktop.invoke("shell:renderer-ready").catch(() => undefined);

    setInterval(() => void runBackup(a.session), BACKUP_INTERVAL);
    // Only the first window at launch (or after a crash reload) gets the one-shot recovery list.
    if (isDesktop && !recovering && !rewriting) {
      void opening.then(() => closedOnFailure ? [] : desktop.invoke<string[]>("files:list-autosaves")).then((files) => {
        if (!files.length) return;
        if (!a.ui.modal) return a.openModal("file.recover", { files });
        // A PDF can open straight into its preview. Offer recovery once the writer finishes there.
        recoveryOffer.waiting = true;
        const off = a.subscribe(() => {
          if (a.ui.modal) return;
          off();
          recoveryOffer.waiting = false;
          a.openModal("file.recover", { files });
        });
      });
    }
  },
};

export default feature;
