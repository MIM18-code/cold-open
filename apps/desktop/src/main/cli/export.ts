// `cold-open export`: read a script the way File > Open does, then write files the way File > Export
// does. No Electron in here: the system-font PDF renderer comes in through `deps`, so tests can run this in Node.
import { assertUniqueSceneNumbers, decodeScriptFile, pageLocks } from "@screenplay/engine";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { PDFDocument } from "pdf-lib";

import type { PrintRequest } from "../../shared/channels/print.ts";
import { fdxText, fountainText, readSession, schedulingBreakdown } from "../../renderer/features/file/formats.ts";
import { exchangeLosses } from "../../renderer/features/file/preflight.ts";
import { documentInfo, pdfFontNeeds, printDrawings, systemPdfRequest } from "../../renderer/features/print/export-core.ts";
import { SETTINGS, readPrintSettings, sharedPagination } from "../../renderer/features/print/options.ts";
import { buildPdf, charName, pageList, type Unprintable } from "../../renderer/features/print/pdf.ts";
import { resolveSceneNumbersForDelivery } from "../../renderer/features/revisions/settle.ts";
import { readChosenFile, replaceFile, writeNewFile } from "../safe-fs.ts";
import { CliError, EXIT, type ExportOptions } from "./args.ts";

export type OutputFormat = "pdf" | "fdx" | "fountain" | "sex";

export interface OutputResult {
  format: OutputFormat;
  path: string;
  /** PDF only: pages in the file, the title page included. */
  pages?: number;
  titlePage?: boolean;
  /** PDF only: "courier" is pdf-lib's built-in Courier; "system" is the hidden-window renderer with fallback fonts. */
  fonts?: "courier" | "system";
  /** PDF only: the characters Courier can't print, which sent the PDF to system fonts. */
  unprintable?: UnprintableReport[];
}

export interface UnprintableReport {
  char: string;
  /** "U+041F". */
  codePoint: string;
  /** Page keys ("title", "1", "2A"). */
  pages: string[];
}

export interface ExportResult {
  input: string;
  outputs: OutputResult[];
  /** Things the writer should know that didn't stop the export (repairs, left-out notes, fallback fonts). */
  warnings: string[];
}

export interface ExportDeps {
  /** Folder relative paths start from. */
  cwd: string;
  /** The system-font renderer (print:pdf in the app): the pages' HTML printed to PDF in a hidden window. */
  renderSystemPdf(request: PrintRequest): Promise<Uint8Array>;
}

/** A script file is never this big; reading one this size would only hang the export. */
const MAX_INPUT = 256 * 1024 * 1024;

export async function runExport(options: ExportOptions, deps: ExportDeps): Promise<ExportResult> {
  const input = resolve(deps.cwd, options.input);
  const outputs = (["pdf", "fdx", "fountain", "sex"] as const)
    .filter((format) => options[format])
    .map((format) => ({ format, path: resolve(deps.cwd, options[format]!) }));
  if (new Set(await Promise.all(outputs.map((output) => fileKey(output.path)))).size !== outputs.length) throw new CliError(EXIT.usage, "Each output needs its own file.");
  // Every output is checked before anything is read or written, so a refused run leaves nothing behind.
  for (const output of outputs) await checkOutput(input, output.path, options.force);

  const opened = await openScript(input);
  const { files, warnings } = await renderExports(opened, outputs, options, deps).finally(() => opened.session.destroy());
  for (const { output, data } of files) await writeOutput(output.path, data, options.force);
  return { input, outputs: files.map((file) => file.output), warnings };
}

async function renderExports(
  { session, warnings: repairs }: ReturnType<typeof readSession>, outputs: OutputResult[], options: ExportOptions, deps: ExportDeps,
) {
  const warnings = repairs.length ? [`Opened with ${repairs.length} repair${repairs.length === 1 ? "" : "s"}: ${repairs.join("; ")}`] : [];
  resolveSceneNumbersForDelivery(session);
  const script = session.script();
  try {
    assertUniqueSceneNumbers(script);
  } catch (error) {
    throw new CliError(EXIT.script, message(error).replace(/ Review Production.*$/, " Fix them in Production > Scene Number Conflicts…, save, and export again."));
  }

  const files: { output: OutputResult; data: Uint8Array | string }[] = [];
  const settings = readPrintSettings(printSettings(options));
  const paginate = () => sharedPagination(script, settings, pageLocks(session.doc));
  for (const { format, path } of outputs) {
    if (format === "sex") {
      files.push({ output: { format, path }, data: schedulingBreakdown(script, paginate()) });
    } else if (format === "pdf") {
      const pagination = paginate();
      const drawings = printDrawings(script, session.doc, pagination, settings, options.revisedOnly);
      if (!drawings.length) throw new CliError(EXIT.script, "No page has revisions to print.");
      const info = documentInfo(script, session.name);
      const { missing, rtl } = await pdfFontNeeds(drawings);
      const system = missing.length > 0 || rtl;
      const unprintable = missing.map(({ char, pages }) => ({ char, codePoint: codePoint(char), pages }));
      if (system && !options.systemFonts) {
        throw new CliError(EXIT.glyphs, [
          missing.length ? `Courier can't print ${plural(missing.length, "character")}: ${listUnprintable(missing)}.` : "",
          rtl ? "The script has right-to-left lines, which only the system-font renderer lays out." : "",
          "Run without --no-system-fonts to render the PDF with system fonts.",
        ].filter(Boolean).join(" "), { unprintable, rtl });
      }
      if (missing.length) {
        warnings.push(`Courier can't print ${plural(missing.length, "character")}: ${listUnprintable(missing)}. `
          + "The PDF was rendered with system fonts; check non-Latin shaping in the file.");
      } else if (rtl) warnings.push("The PDF was rendered with system fonts for its right-to-left lines.");
      const data = system
        ? await deps.renderSystemPdf(systemPdfRequest(drawings, pagination.layout.page, info.title))
        : await buildPdf(drawings, pagination.layout.page, info);
      const pages = (await PDFDocument.load(data, { updateMetadata: false })).getPageCount();
      files.push({ output: { format, path, pages, titlePage: drawings[0]?.key === "title", fonts: system ? "system" : "courier",
        ...(unprintable.length ? { unprintable } : {}) }, data });
    } else {
      const lost = exchangeLosses(session.doc, format).filter((loss) => !loss.minor);
      if (lost.length) warnings.push(`Left out of ${basename(path)}: ${lost.map((loss) => loss.text).join(", ")}. A Cold Open file (.screenplay) keeps everything.`);
      if (format === "fdx") {
        const { xml, warnings: skipped } = fdxText(session);
        if (skipped.length) warnings.push(`Final Draft can't hold ${plural(skipped.length, "item")}, left out of ${basename(path)}: ${skipped.join("; ")}`);
        files.push({ output: { format, path }, data: xml });
      } else files.push({ output: { format, path }, data: fountainText(script) });
    }
  }
  return { files, warnings };
}

/** The command line's PDF options as print.* settings, so they go through the app's own reader and defaults. */
function printSettings(options: ExportOptions): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  if (options.titlePage !== undefined) settings[SETTINGS.titlePage] = options.titlePage;
  if (options.sceneNumbers !== undefined) settings[SETTINGS.sceneNumbers] = options.sceneNumbers;
  if (options.paper !== undefined) settings[SETTINGS.paper] = options.paper;
  if (options.header !== undefined) settings[SETTINGS.header] = options.header;
  if (options.revisionMarks !== undefined) settings[SETTINGS.revisionMarks] = options.revisionMarks;
  if (options.revisionColors !== undefined) settings[SETTINGS.revisionColors] = options.revisionColors;
  return settings;
}

export async function openScript(path: string) {
  // The formats File > Open lists. The Fountain reader takes any text, so another file would "export" as one paragraph.
  if (!/\.(screenplay|fdx|fountain|spmd|txt)$/i.test(path)) throw new CliError(EXIT.input, `${path} is not a screenplay (.fdx, .fountain or .screenplay).`);
  let data: Uint8Array;
  try {
    // As File > Open reads: a folder, a pipe or a device is refused without blocking, and the size limit holds even
    // for a file that grows while it is read.
    data = await readChosenFile(path, MAX_INPUT);
  } catch (error) {
    throw new CliError(EXIT.input, `Can't read ${path}: ${fsReason(error)}.`);
  }
  // A .screenplay file is binary on purpose and its reader checks it; the text readers would take anything.
  const native = /\.screenplay$/i.test(path) || new TextDecoder().decode(data.subarray(0, 8)) === "SCRNPLY1";
  if (!native && decodeScriptFile(data.subarray(0, 8192)).text.includes("\0")) throw new CliError(EXIT.input, `${path} is not a text screenplay file.`);
  try {
    return { ...readSession({ path, name: basename(path), data }), data };
  } catch (error) {
    throw new CliError(EXIT.input, `Can't open ${path}: ${message(error)}`);
  }
}

/** Two spellings of one file on a Mac volume (letter case, accents, a linked folder) get the same key. */
async function fileKey(path: string): Promise<string> {
  const folder = await realpath(dirname(path)).catch(() => dirname(path));
  return join(folder, basename(path)).normalize("NFC").toLowerCase();
}

async function checkOutput(input: string, path: string, force: boolean): Promise<void> {
  const folder = dirname(path);
  const info = await stat(folder).catch(() => null);
  if (!info?.isDirectory()) throw new CliError(EXIT.output, `The folder for ${path} doesn't exist.`);
  const existing = await lstat(path, { bigint: true }).catch(() => null);
  if (existing && force) {
    // macOS also accepts other spellings of the same name. Compare the files.
    const source = await stat(input, { bigint: true }).catch(() => null);
    const target = existing.isSymbolicLink() ? await stat(path, { bigint: true }).catch(() => null) : existing;
    if (input === path || (source && target && source.dev === target.dev && source.ino === target.ino)) {
      throw new CliError(EXIT.output, `${path} is the input script. Choose a different output file.`);
    }
  }
  if (existing?.isDirectory()) throw new CliError(EXIT.output, `${path} is a folder.`);
  if (existing && !force) throw new CliError(EXIT.output, `${path} already exists. Add --force to replace it.`);
}

/**
 * Without --force the file is created exclusively, so one that appeared since the check is not replaced. With
 * --force it is written beside the target and renamed over it. Either way a failed write leaves no partial file.
 */
async function writeOutput(path: string, data: Uint8Array | string, force: boolean): Promise<void> {
  try {
    if (force) await replaceFile(path, join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`), data);
    else await writeNewFile(path, data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CliError(EXIT.output, `${path} already exists. Add --force to replace it.`);
    throw new CliError(EXIT.output, `Can't write ${path}: ${fsReason(error)}.`);
  }
}

export function fsReason(error: unknown): string {
  switch ((error as NodeJS.ErrnoException).code) {
    case "ENOENT": return "no such file";
    case "EACCES": case "EPERM": return "permission denied";
    case "EISDIR": return "it is a folder";
    case "ENOSPC": return "the disk is full";
    case "EROFS": return "the disk is read-only";
    default: return message(error).replace(/\.$/, "");
  }
}

/**
 * Every character, grouped by the pages it is on: "П, р, и (page 1) and 李 (pages 2 and 3)". Unlike the app's
 * warning this names all of them, so a script can fix every one in one pass.
 */
function listUnprintable(missing: readonly Unprintable[]): string {
  const groups = new Map<string, { chars: string[]; pages: string[] }>();
  for (const { char, pages } of missing) {
    const key = pages.join(" ");
    const group = groups.get(key) ?? { chars: [], pages };
    group.chars.push(charName(char));
    groups.set(key, group);
  }
  return [...groups.values()].map(({ chars, pages }) => `${chars.join(", ")} (${pageList(pages)})`).join("; ");
}

const codePoint = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
