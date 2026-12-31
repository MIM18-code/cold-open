// Reading a script file of any supported format into a session, and writing a script as FDX or Fountain. Shared
// by the File feature and `cold-open export` in the main process, so no DOM and no app state in here.
import { ScreenplayDoc, XmlError, decodeScriptFile, parseFdx, parseFountain, sceneEighths, sexFromScript, withCastNames, writeFdx, writeFountain, writeSex, type Pagination, type Script } from "@screenplay/engine";

import { editorFormat } from "../../../shared/import-formats.ts";
import type { OpenedFile } from "../../../shared/api.ts";
import { NATIVE_EXTENSION } from "../../../shared/api.ts";
import { decodeNative, isNative } from "../../core/fileformat.ts";
import { DocumentSession, type SourceFormat } from "../../core/session.ts";
import { keepCastNames } from "../characters/names.ts";
import { settleStoredCast } from "../table-read/cast-store.ts";
import { titleFields } from "../title-page/titlepage.ts";
import { openDialogueAlts, withDialogueAlts } from "./alternate-dialogue.ts";

export function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

/** The window and tab title: the file's name, with the extension shown for exchange files, so a master and its
 * FDX or Fountain copy can be told apart. */
export function windowTitle(name: string, path: string | null): string {
  const file = path?.split("/").pop();
  if (!file || file.toLowerCase().endsWith(`.${NATIVE_EXTENSION}`)) return name;
  return file;
}

export function isPdf(name: string, data: Uint8Array): boolean {
  return /\.pdf$/i.test(name) || new TextDecoder().decode(data.subarray(0, 5)) === "%PDF-";
}

export function formatOf(name: string, data: Uint8Array): SourceFormat {
  if (editorFormat(name)) throw new Error("Use File > Import Screenplay… to open an editable copy of this project.");
  if (/\.docx?$/i.test(name)) throw new Error("Cold Open can't read Word files. Save the file from Word as a PDF or plain text, then open that.");
  if (data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4) throw new Error("This isn't a script Cold Open can read.");
  if (/\.fdr$/i.test(name)) throw new Error("This is an older Final Draft file. Open it in Final Draft and save it as .fdx.");
  if (isPdf(name, data)) throw new Error("Use File > Import PDF… to open an editable copy of a PDF.");
  // A .screenplay file must decode as one; a damaged one is an error, never re-read as Fountain.
  if (isNative(data) || name.toLowerCase().endsWith(`.${NATIVE_EXTENSION}`)) return "screenplay";
  if (/\.fdx$/i.test(name)) return "fdx";
  // Compare looks at the first 400 characters too. One can take four bytes.
  const head = decodeScriptFile(data.subarray(0, 1600)).text.slice(0, 400);
  if (/<FinalDraft[\s>]/.test(head)) return "fdx";
  return "fountain";
}

/** Text has no use for control characters, apart from tabs, line and page breaks and an old end-of-file mark, or for
 * characters Unicode has not defined, which binary data gives when it reads as UTF-16. A stray one is let through. */
function isBinary(text: string): boolean {
  return (text.match(/[\0-\x08\x0e-\x19\x1b-\x1f\p{Cn}\p{Co}]/gu)?.length ?? 0) > 1 + text.length / 100;
}

/** A file of any supported format as a session, with the repairs the FDX reader made. Throws on a damaged file. */
export function readSession(file: OpenedFile): { session: DocumentSession; warnings: string[] } {
  const format = formatOf(file.name, file.data);
  const name = baseName(file.name);
  const warnings: string[] = [];
  let session: DocumentSession;
  if (format === "screenplay") {
    const { doc, historyId } = decodeNative(file.data, { forEditing: true });
    session = new DocumentSession(doc, { path: file.path, format, name, historyId });
    settleStoredCast(session);
  } else {
    const { text, warning } = decodeScriptFile(file.data);
    // Opened as Fountain it would be pages of symbols, and Save would write them over the original.
    if (format === "fountain" && isBinary(text)) throw new Error("This isn't a script Cold Open can read.");
    if (warning) warnings.push(warning);
    const script = format === "fdx" ? readFdx(text, warnings) : parseFountain(text);
    const doc = format === "fdx" ? openDialogueAlts(script, warnings) : ScreenplayDoc.fromScript(script);
    session = new DocumentSession(doc, { path: file.path, format, name });
    if (script.castNames) keepCastNames(session, script.castNames);
  }
  session.undo.clear();
  session.dirty = false;
  session.fileHash = file.fileHash ?? null;
  return { session, warnings };
}

// The XML reader's messages ("2:0: text data outside of root node.") mean nothing to a writer.
function readFdx(text: string, warnings: string[]): Script {
  try { return parseFdx(text, { warnings }); }
  catch (error) {
    if (error instanceof XmlError) throw new Error("It isn't a Final Draft file Cold Open can read. It may be damaged, or saved by another program.");
    throw error;
  }
}

/** Movie Magic uses the first page number and the length in eighths from the Scenes report. */
export function schedulingBreakdown(script: Script, pagination: Pagination): Uint8Array {
  const pages = new Map<string, string>();
  for (const page of pagination.pages) {
    for (const sceneId of page.sceneIds) if (!pages.has(sceneId)) pages.set(sceneId, page.number);
  }
  return writeSex(sexFromScript(script, { pages, lengths: sceneEighths(script, pagination) }));
}

/** The script as Final Draft XML, with what Final Draft can't hold (notes, sections, synopses) listed in `warnings`. */
export function fdxText(session: DocumentSession): { xml: string; warnings: string[] } {
  const warnings: string[] = [];
  return { xml: writeFdx(withCastNames(withDialogueAlts(session.script(), session.doc), session.doc), { warnings }), warnings };
}

/** The script as Fountain. A script opened from Final Draft keeps its title page as Final Draft's XML; Fountain needs fields. */
export function fountainText(script: Script): string {
  return writeFountain({ ...script, titlePage: titleFields(script) });
}
