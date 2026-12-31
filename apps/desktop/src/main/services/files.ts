// File dialogs, reads and writes, and the recent-files list. The renderer converts formats; this only moves bytes.
import { app, clipboard, dialog, shell } from "electron";
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { CHANNELS, MAX_READ_ONLY_OPEN_BYTES, type FileFilter, type OpenedFile, type RichClipboard } from "../../shared/api.ts";
import { importOnly } from "../../shared/import-formats.ts";
import { saveDialogName } from "../../shared/file-name.ts";
import type { ServiceContext } from "../context.ts";
import { registerRecentFiles } from "../recent-files.ts";
import { readError, saveError } from "../file-errors.ts";
import { fileWriter } from "../file-writer.ts";
import { openForRead, readChosenFile } from "../safe-fs.ts";
import { checkRewriteDestination } from "../scene-rewrite.ts";

const digest = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
let offeredRecovery = false;

/** Allow the next window load to offer crash-recovery copies again (used when a crashed renderer reloads). */
export function resetRecoveryOffer(): void {
  offeredRecovery = false;
}

/** The recovery copies each open window keeps, by web contents ID. They belong to that window, so no list offers them. */
export const recoveryInUse = new Map<number, string[]>();

/** The recovery copies of scripts that were saved or given up in a quit. They are removed once every window has closed. */
export const recoveryDone = new Set<string>();

const MAX_CLIPBOARD_RICH = 10_000_000;
const MAX_CLIPBOARD_TEXT = 2_000_000;

async function readBlobText(item: Electron.ClipboardItem, type: string, maxBytes: number): Promise<string | undefined> {
  try {
    const value = await item.getType(type);
    if (!(value instanceof Blob) || value.size === 0 || value.size > maxBytes) return undefined;
    const text = await value.text();
    return text.length <= maxBytes ? text : undefined;
  } catch {
    return undefined;
  }
}

const RTF_CLIPBOARD_TYPES = [
  "text/rtf",
  'electron application/osclipboard;format="public.rtf"',
  'electron application/osclipboard;format="NSRTFPboardType"',
  'electron application/osclipboard;format="Rich Text Format"',
] as const;

const HTML_CLIPBOARD_TYPES = [
  "text/html",
  'electron application/osclipboard;format="public.html"',
] as const;

async function readRichClipboard(): Promise<RichClipboard> {
  const out: RichClipboard = {};
  try {
    const items = await clipboard.read();
    for (const item of items) {
      if (!out.rtf) {
        const rtfType = RTF_CLIPBOARD_TYPES.find((t) => item.types.includes(t));
        if (rtfType) out.rtf = await readBlobText(item, rtfType, MAX_CLIPBOARD_RICH);
      }
      if (!out.html) {
        const htmlType = HTML_CLIPBOARD_TYPES.find((t) => item.types.includes(t));
        if (htmlType) out.html = await readBlobText(item, htmlType, MAX_CLIPBOARD_RICH);
      }
      if (!out.text && item.types.includes("text/plain")) {
        out.text = await readBlobText(item, "text/plain", MAX_CLIPBOARD_TEXT);
      }
    }
  } catch { /* fall back to readText below */ }
  if (!out.text) {
    try {
      const text = await clipboard.readText();
      if (text && text.length <= MAX_CLIPBOARD_TEXT) out.text = text;
    } catch { /* ignore */ }
  }
  return out;
}

/** A chosen file up to `maximum` bytes. The size is checked first, and the read itself stops past the limit. */
async function readLimited(path: string, maximum: number): Promise<Uint8Array> {
  const tooLarge = () => new Error(`${basename(path)} is larger than ${Math.round(maximum / 1024 / 1024)} MB, too large to be a script.`);
  // A stat that fails (no file there) is left to readChosenFile, which says so in its own words.
  if (await stat(path).then((info) => info.size > maximum, () => false)) throw tooLarge();
  return await readChosenFile(path, maximum).catch((error: Error) => {
    throw /exceeds its size limit/.test(error.message) ? tooLarge() : error;
  });
}

async function readDocument(path: string, readOnly = false): Promise<Uint8Array> {
  try { return await (readOnly || importOnly(path) ? readLimited(path, MAX_READ_ONLY_OPEN_BYTES) : readChosenFile(path)); }
  catch (error) { throw readError(error, path); }
}

/** An import can travel to a fresh tab, but only an explicit Save dialog makes it writable. */
export function allowDocumentOpen(ctx: ServiceContext, path: string): void {
  if (importOnly(path)) ctx.allowReadPath(path);
  else ctx.allowPath(path);
}

export function canOpenDocument(ctx: ServiceContext, path: string): boolean {
  return importOnly(path) ? ctx.isReadablePath(path) : ctx.isAllowedPath(path);
}

export function register(ctx: ServiceContext): void {
  ctx.handle("clipboard:read-text", async () => { const text = await clipboard.readText(); if (text.length > 500_000) throw new Error("Paste up to 500,000 characters at a time."); return text; });
  ctx.handle("clipboard:read-rich", () => readRichClipboard());
  ctx.handle("clipboard:paste-match-style-native", (event) => { event.sender.pasteAndMatchStyle(); });
  registerRecentFiles(ctx, (path) => app.addRecentDocument(path));

  // `readOnly` returns the chosen file's bytes without adding it to the allow list: the page can't read it again or
  // write to it. The reference script beside the editor opens this way.
  ctx.handle(CHANNELS.openDialog, async (event, options: { title?: string; filters?: FileFilter[]; multiple?: boolean; readOnly?: boolean } = {}) => {
    const window = ctx.windowOf(event.sender);
    const dialogOptions: Electron.OpenDialogOptions = {
      title: options.title ?? "Open",
      properties: options.multiple ? ["openFile", "multiSelections"] : ["openFile"],
      ...(options.filters ? { filters: options.filters } : {}),
    };
    const result = window ? await dialog.showOpenDialog(window, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled) return [];
    const files: OpenedFile[] = [];
    for (const path of result.filePaths) {
      if (options.readOnly !== true) allowDocumentOpen(ctx, path);
      const data = await readDocument(path, options.readOnly === true);
      files.push({ path: options.readOnly === true ? "" : path, name: basename(path), data, fileHash: digest(data) });
    }
    return files;
  });

  ctx.handle(CHANNELS.saveDialog, async (event, options: { title?: string; defaultPath?: string; filters?: FileFilter[] } = {}) => {
    const window = ctx.windowOf(event.sender);
    // Only a file name: the page builds it from the script's name, which a co-writing host can set, and a path
    // here would open the dialog in a folder of their choosing. The dialog starts in the last folder used.
    const defaultPath = saveDialogName(options.defaultPath);
    const dialogOptions: Electron.SaveDialogOptions = {
      title: options.title ?? "Save",
      ...(defaultPath ? { defaultPath } : {}),
      ...(options.filters ? { filters: options.filters } : {}),
    };
    const result = window ? await dialog.showSaveDialog(window, dialogOptions) : await dialog.showSaveDialog(dialogOptions);
    if (result.canceled || !result.filePath) return null;
    ctx.allowPath(result.filePath);
    return result.filePath;
  });

  ctx.handle(CHANNELS.readFile, async (_event, path: string): Promise<OpenedFile> => {
    if (!canOpenDocument(ctx, path)) throw new Error("That file was not opened through the app, or it was replaced by a link since. Open it again with File > Open…");
    const data = await readDocument(path);
    return { path, name: basename(path), data, fileHash: digest(data) };
  });

  const write = fileWriter(ctx.isAllowedPathLater);
  /** The last write asked for of each recovery copy, until it ends. */
  const recoveryWrites = new Map<string, Promise<unknown>>();
  ctx.handle(CHANNELS.writeFile, async (event, path: string, data: Uint8Array | string, hash?: string) => {
    checkRewriteDestination(event.sender, path);
    const file = resolve(path), isRecovery = dirname(file) === autosaveDir, writing = write(event, path, data, hash);
    if (isRecovery) recoveryWrites.set(file, writing);
    try { return await writing; }
    catch (error) { throw await saveError(error, path, isRecovery ? "The recovery copy" : undefined); }
    finally { if (recoveryWrites.get(file) === writing) recoveryWrites.delete(file); }
  });

  // Crash-recovery copies. Backups found at launch belong to a previous run, so only the first request sees them;
  // File > Recover Unsaved Scripts… uses files:list-all-autosaves so "Keep for later" can be reopened any time.
  const autosaveDir = join(ctx.paths.userData, "autosave");
  const listAutosaves = async (): Promise<string[]> => {
    try {
      const inUse = new Set([...recoveryInUse.values()].flat());
      return (await readdir(autosaveDir)).filter((name) => name.endsWith(".screenplay") && !inUse.has(name)).map((name) => join(autosaveDir, name));
    } catch {
      return [];
    }
  };
  ctx.onQuit(() => Promise.all([...recoveryDone].map(async (name) => {
    const file = join(autosaveDir, basename(name));
    await recoveryWrites.get(file)?.catch(() => undefined);
    await rm(file, { force: true });
  })));
  ctx.handle("files:autosave-dir", async () => {
    await mkdir(autosaveDir, { recursive: true });
    return autosaveDir;
  });
  ctx.handle("files:list-autosaves", async () => {
    if (offeredRecovery) return [];
    offeredRecovery = true;
    return (await listAutosaves()).filter(path => !path.endsWith(".exchange.screenplay"));
  });
  ctx.handle("files:list-all-autosaves", async () => listAutosaves());
  ctx.handle("files:check-autosave", async (_event, id: string, bytes: number, hash: string) => {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id) || !Number.isSafeInteger(bytes) || bytes < 1) return false;
    const file = await openForRead(join(autosaveDir, `${id}.screenplay`));
    if (!file) return false;
    try {
      return file.info.size === bytes && digest(await file.read(bytes)) === hash;
    } finally { await file.close(); }
  });
  ctx.handle("files:remove-autosave", async (_event, path: string) => {
    if (typeof path !== "string" || dirname(resolve(path)) !== autosaveDir) return;
    await rm(resolve(path), { force: true });
    if (path.endsWith(".exchange.screenplay")) ctx.broadcast("files:exchange-copy-removed", resolve(path));
  });

  ctx.handle(CHANNELS.revealInFinder, (_event, path: string) => {
    if (ctx.isAllowedPath(path)) shell.showItemInFolder(path);
  });
}
