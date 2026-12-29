// Only the isolated PDF reader needs Electron. Use the same screenplay reconstruction as File > Import PDF.
import { inspectPdf, plainText, ScreenplayDoc, scriptFromPdf, type PdfPage } from "@screenplay/engine";
import { createHash } from "node:crypto";
import { basename, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MAX_READ_ONLY_OPEN_BYTES } from "../../shared/api.ts";
import { encodeNative } from "../../renderer/core/fileformat.ts";
import { DocumentSession } from "../../renderer/core/session.ts";
import { fdxText, fountainText } from "../../renderer/features/file/formats.ts";
import { readChosenFile, writeNewFile } from "../safe-fs.ts";
import { CliError, EXIT } from "./args.ts";

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

function parse(args: string[]) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: {
      out: { type: "string", multiple: true }, title: { type: "string", multiple: true },
      "expect-hash": { type: "string", multiple: true },
      "keep-headers": { type: "boolean" }, "allow-blank-pages": { type: "boolean" },
      lines: { type: "boolean" }, json: { type: "boolean" },
    },
  });
  const title = values.title?.[0] ?? "auto";
  if (positionals.length !== 1 || !/\.pdf$/i.test(positionals[0]!)) throw new Error("Give one PDF to import.");
  if ((values.title?.length ?? 0) > 1 || !["auto", "yes", "no"].includes(title)) {
    throw new Error("Use --title once with auto, yes or no.");
  }
  if (values.out && (values.out.length !== 1 || !/\.(fdx|fountain|screenplay)$/i.test(values.out[0]!))) {
    throw new Error("Give one new .fdx, .fountain or .screenplay file for --out.");
  }
  const expected = values["expect-hash"];
  if (expected && (expected.length !== 1 || !/^[0-9a-f]{64}$/.test(expected[0]!))) {
    throw new Error("Use --expect-hash once with the sourceHash from the PDF preview.");
  }
  return { input: positionals[0]!, out: values.out?.[0], expected: expected?.[0], title, lines: values.lines,
    keepHeaders: !!values["keep-headers"], allowBlank: !!values["allow-blank-pages"] };
}

export async function importPdf(args: string[], cwd: string, readPages: (bytes: Uint8Array) => Promise<PdfPage[]>) {
  let options: ReturnType<typeof parse>;
  try { options = parse(args); }
  catch (error) { throw new CliError(EXIT.usage, reason(error)); }
  const input = resolve(cwd, options.input);
  const output = options.out ? resolve(cwd, options.out) : undefined;
  let sourceHash: string;
  let pdf: ReturnType<typeof inspectPdf>;
  try {
    const bytes = await readChosenFile(input, MAX_READ_ONLY_OPEN_BYTES);
    sourceHash = createHash("sha256").update(bytes).digest("hex");
    if (options.expected && options.expected !== sourceHash) {
      throw new CliError(EXIT.script, "The PDF changed. Preview it again before saving a copy.");
    }
    pdf = inspectPdf(await readPages(bytes));
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(EXIT.input, `Can't read ${input}. ${reason(error)}`);
  }

  const { emptyPages } = pdf;
  const titlePage = options.title === "auto" ? pdf.titlePage : options.title === "yes";
  const warnings = ["Check headings, scene numbers and dialogue against the PDF before scheduling."];
  if (emptyPages.length) {
    const missing = `No script text detected on PDF ${emptyPages.length === 1 ? "page" : "pages"} ${emptyPages.join(", ")}.`;
    if (output && !options.allowBlank) throw new CliError(EXIT.script,
      `${missing} Run OCR on scanned pages or use --allow-blank-pages if you checked them. No file was written.`, { emptyPages });
    warnings.unshift(missing);
  }
  const script = scriptFromPdf(pdf, titlePage, !options.keepHeaders);
  if (!script.paragraphs.length) throw new CliError(EXIT.script, "No screenplay text remains. Check --title and --keep-headers.");
  const session = new DocumentSession(ScreenplayDoc.fromScript(script));
  try {
    if (session.doc.validate().length) throw new CliError(EXIT.script, "Could not build a valid script. No file was written.");
    const { paragraphs } = session.script();
    const report = {
      input, output, sourceHash, pages: pdf.rows.length, titlePage, emptyPages,
      removedHeaders: options.keepHeaders ? 0 : pdf.furniture.size,
      paragraphs: paragraphs.length, scenes: paragraphs.filter(p => p.type === "sceneHeading").length, warnings,
      titleFields: options.lines ? script.titlePage : undefined,
      lines: options.lines ? paragraphs.map((p, i) => ({
        line: i + 1, type: p.type, sceneNumber: p.sceneNumber, text: plainText(p.runs),
      })) : undefined,
    };
    if (output) {
      let contents: string | Uint8Array;
      switch (extname(output).toLowerCase()) {
        case ".fdx": {
          const { xml, warnings: omitted } = fdxText(session);
          if (omitted.length) throw new CliError(EXIT.script, "Saving as Final Draft would leave out some content. Save a .screenplay copy instead.");
          contents = xml;
          break;
        }
        case ".fountain": contents = fountainText(session.script()); break;
        default: contents = encodeNative(session.doc, basename(output, extname(output)), null);
      }
      try { await writeNewFile(output, contents, 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CliError(EXIT.output, `${output} already exists. Choose a new name.`);
        throw new CliError(EXIT.output, `Can't write ${output}. ${reason(error)}`);
      }
    }
    return report;
  } finally { session.destroy(); }
}

export function describePdf(report: Awaited<ReturnType<typeof importPdf>>): string {
  return [
    `${report.input}  ${report.pages} PDF pages · ${report.scenes} scenes · ${report.paragraphs} paragraphs`,
    `Title page: ${report.titlePage ? "yes" : "no"} · page numbers and repeated headers removed: ${report.removedHeaders}`,
    ...(report.titleFields ?? []).map(field => `${field.key}  ${field.values.join(" ")}`),
    ...(report.lines ?? []).map(p => `${p.line}  ${p.type}${p.sceneNumber ? " #" + p.sceneNumber : ""}  ${p.text}`),
    report.output ? `Wrote ${report.output}` : "Preview only. Give --out FILE to save a copy.",
  ].join("\n") + "\n";
}
