// The opening window owns the bytes. Read only a project's main text, in memory. Nothing from an
// archive is extracted to disk, executed as HTML, or used as a path for a later save.
import {
  ERR_BAD_FORMAT, ERR_CENTRAL_DIRECTORY_NOT_FOUND, ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND, ERR_EOCDR_NOT_FOUND, ERR_INVALID_CRC32, ERR_UNSUPPORTED_FORMAT,
  Uint8ArrayReader, ZipReader, type FileEntry,
} from "@zip.js/zip.js/lib/zip-native.js";
import { parseFountain, plainText, ScreenplayDoc, setRevisionState, writeInline, type RevisionState, type Script } from "@screenplay/engine";
import { MAX_READ_ONLY_OPEN_BYTES, type OpenedFile } from "../../../shared/api.ts";
import { editorFormat } from "../../../shared/import-formats.ts";
import { DocumentSession } from "../../core/session.ts";
import { baseName } from "./formats.ts";
import { readOsf } from "./osf.ts";
import { readCeltx } from "./celtx.ts";

export interface ImportedScript {
  script: Script;
  warnings: string[];
  revisions?: RevisionState;
}

export interface ImportChoice extends ImportedScript {
  name: string;
  format: string;
  scenes: number;
  notes: number;
}

const MAX_TEXT = 8 * 1024 * 1024;

function decode(bytes: Uint8Array): string {
  if (bytes.length > MAX_TEXT) throw new Error("The script text exceeds the 8 MB import limit.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("The script text isn’t UTF-8. Export a UTF-8 or Final Draft copy from its original app."); }
  if (/\0/.test(text)) throw new Error("The script contains binary data.");
  return text;
}

async function readEntry(entry: FileEntry, signal?: AbortSignal): Promise<string> {
  if (entry.encrypted) throw new Error("Open the protected document in its original app and export an unprotected copy.");
  if (entry.uncompressedSize > MAX_TEXT) throw new Error("The script text exceeds the 8 MB import limit.");
  const data = new Uint8Array(entry.uncompressedSize);
  let at = 0;
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      if (at + chunk.length > data.length) throw new Error("The script exceeds the size listed in its archive.");
      data.set(chunk, at);
      at += chunk.length;
    },
  }), { signal, checkSignature: true, checkOverlappingEntry: true, useWebWorkers: false });
  if (at !== data.length) throw new Error("The script is incomplete.");
  return decode(data);
}

/** Only the top of the text can be a title page, so a header or footer above one goes below it. */
function titleFirst(source: string): string {
  const above = /^\s*(?:\{\{(?:HEADER|FOOTER):.*\}\}\s*)+/i.exec(source)?.[0];
  if (!above) return source;
  const rest = source.slice(above.length);
  if (!parseFountain(rest).titlePage.length) return source;
  const end = /\r?\n[ \t]*\r?\n/.exec(rest)?.index ?? rest.length;
  return `${rest.slice(0, end)}\n\n${above.trim()}\n${rest.slice(end)}`;
}

function highland(path: string, source: string): ImportedScript {
  const fountain = /\.fountain$/i.test(path);
  const warnings = ["Only the current text comes across. Images, the Bin, document settings and revision history stay in Highland."];
  if (!fountain) warnings.push("This is a plain text document. Check the paragraph types before saving.");
  // Preserve print directives as notes, never as spoken lines. Never follow a path from an INCLUDE.
  const text = titleFirst(source).replace(/^[ \t]*(\{\{(?:HEADER:|FOOTER:|INCLUDE:|%m\b).*?\}\})[ \t]*$/gim, (_, line: string) =>
    `\n${writeInline([{ note: true, text: line }])}\n`);
  if (source !== text) warnings.push("Highland instructions appear as notes. Insert any linked scenes separately.");
  return { script: parseFountain(text), warnings };
}

function describe(file: OpenedFile, format: string, result: ImportedScript, entry?: string): ImportChoice {
  const { paragraphs, titlePage } = result.script;
  if (!paragraphs.some(p => plainText(p.runs).trim())) throw new Error("No script text was found. Check the file in its original app.");
  if (paragraphs.length > 50_000) throw new Error("This script has more than 50,000 paragraphs. Export it in smaller parts.");
  const title = titlePage.find(t => t.key.toLowerCase() === "title")?.values.join(" ").trim();
  const name = entry ? title || baseName(entry.split("/").pop()!) : baseName(file.name);
  let scenes = 0, notes = 0;
  for (const p of paragraphs) {
    if (p.type === "sceneHeading") scenes++;
    if (p.type === "note") notes++;
    else notes += p.runs.filter((r, i) => r.note && !p.runs[i - 1]?.note).length;
  }
  return { ...result, format, name, scenes, notes };
}

export async function inspectEditorFile(file: OpenedFile, signal?: AbortSignal): Promise<ImportChoice[]> {
  const format = editorFormat(file.name);
  if (!format) throw new Error("Choose a Highland, Fade In, Open Screenplay Format or legacy Celtx file.");
  if (file.data.length > MAX_READ_ONLY_OPEN_BYTES) throw new Error("This file exceeds the 50 MB import limit.");
  signal?.throwIfAborted();
  if (format === "osf") return [describe(file, "Open Screenplay Format", readOsf(decode(file.data)))];

  const reader = new ZipReader(new Uint8ArrayReader(file.data), { strictness: "strict", useWebWorkers: false });
  try {
    const files: FileEntry[] = [];
    let count = 0, total = 0;
    const match = format === "highland" ? /^(?:[^/]+\.textbundle\/)?text\.(?:fountain|txt)$/i
      : format === "fadein" ? /^(?:[^/]+\.fadein\/)?document\.xml$/i : /^(?:[^/]+\/)?script(?:-[^/]+)?\.html?$/i;
    for await (const entry of reader.getEntriesGenerator({ signal })) {
      if (++count > 4096) throw new Error("This project has too many files to import. Export the script as FDX or Fountain.");
      if (entry.directory || entry.filename.startsWith("__MACOSX/") || !match.test(entry.filename)
        || entry.filename.split("/").some(part => part === "." || part === ".." || part.includes("\\"))) continue;
      total += entry.uncompressedSize;
      if (files.length >= 32 || total > MAX_TEXT) throw new Error("This project exceeds the import limit of 32 scripts or 8 MB of script text.");
      files.push(entry);
    }
    if (!files.length) throw new Error("No screenplay was found in the project. Export a screenplay as FDX or Fountain in the original app.");
    if (format !== "celtx" && files.length !== 1) throw new Error("This file has more than one main script. Export the one you want from its original app.");
    const choices: ImportChoice[] = [];
    let skipped = 0;
    for (const entry of files) {
      signal?.throwIfAborted();
      try {
        const text = await readEntry(entry, signal);
        if (format === "highland") choices.push(describe(file, "Highland", highland(entry.filename, text)));
        else if (format === "fadein") choices.push(describe(file, "Fade In", readOsf(text)));
        else choices.push(describe(file, "Celtx", readCeltx(text), files.length > 1 ? entry.filename : undefined));
      } catch (error) {
        signal?.throwIfAborted();
        if (files.length === 1) throw error;
        skipped++;
      }
    }
    if (!choices.length) throw new Error("None of the scripts in this Celtx project could be read.");
    if (skipped) for (const choice of choices) {
      choice.warnings.push(`Couldn’t read ${skipped} of the ${files.length} scripts. Check them in Celtx.`);
    }
    return choices;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && [ERR_BAD_FORMAT, ERR_INVALID_CRC32, ERR_CENTRAL_DIRECTORY_NOT_FOUND, ERR_EOCDR_NOT_FOUND, ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND, ERR_UNSUPPORTED_FORMAT].includes(error.message)) {
      throw new Error("This project is damaged or in an older format. Export it as FDX or Fountain from its original app.");
    }
    throw error;
  } finally { await reader.close(); }
}

export function importedSession({ script, name, revisions }: ImportChoice): DocumentSession {
  const doc = ScreenplayDoc.fromScript(script);
  if (revisions) setRevisionState(doc, revisions);
  const session = new DocumentSession(doc, { name });
  session.markDirty();
  return session;
}
