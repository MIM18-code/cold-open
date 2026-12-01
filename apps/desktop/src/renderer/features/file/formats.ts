// Reading a script file of any supported format into a session, and writing a script as FDX or Fountain. Shared
// by the File feature and `cold-open export` in the main process, so no DOM and no app state in here.
import { ScreenplayDoc, parseFdx, parseFountain, writeFdx, writeFountain, type Script } from "@screenplay/engine";

import type { OpenedFile } from "../../../shared/api.ts";
import { NATIVE_EXTENSION } from "../../../shared/api.ts";
import { decodeNative, isNative } from "../../core/fileformat.ts";
import { DocumentSession, type SourceFormat } from "../../core/session.ts";
import { titleFields } from "../title-page/titlepage.ts";

export function baseName(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

export function formatOf(name: string, data: Uint8Array): SourceFormat {
  // A .screenplay file must decode as one; a damaged one is an error, never re-read as Fountain.
  if (isNative(data) || name.toLowerCase().endsWith(`.${NATIVE_EXTENSION}`)) return "screenplay";
  if (/\.fdx$/i.test(name)) return "fdx";
  const head = new TextDecoder().decode(data.subarray(0, 400));
  if (/<FinalDraft[\s>]/.test(head)) return "fdx";
  return "fountain";
}

/** A file of any supported format as a session, with the repairs the FDX reader made. Throws on a damaged file. */
export function readSession(file: OpenedFile): { session: DocumentSession; warnings: string[] } {
  const format = formatOf(file.name, file.data);
  const name = baseName(file.name);
  const warnings: string[] = [];
  let session: DocumentSession;
  if (format === "screenplay") {
    const { doc, historyId } = decodeNative(file.data);
    session = new DocumentSession(doc, { path: file.path, format, name, historyId });
  } else {
    const text = new TextDecoder().decode(file.data);
    const script: Script = format === "fdx" ? parseFdx(text, { warnings }) : parseFountain(text);
    session = new DocumentSession(ScreenplayDoc.fromScript(script), { path: file.path, format, name });
  }
  session.undo.clear();
  session.dirty = false;
  session.fileHash = file.fileHash ?? null;
  return { session, warnings };
}

/** The script as Final Draft XML, with what Final Draft can't hold (notes, sections, synopses) listed in `warnings`. */
export function fdxText(script: Script): { xml: string; warnings: string[] } {
  const warnings: string[] = [];
  return { xml: writeFdx(script, { warnings }), warnings };
}

/** The script as Fountain. A script opened from Final Draft keeps its title page as Final Draft's XML; Fountain needs fields. */
export function fountainText(script: Script): string {
  return writeFountain({ ...script, titlePage: titleFields(script) });
}
