// `cold-open export`: the command line's parsing and the export itself, run in Node with a stand-in for the
// system-font renderer. e2e/cli.spec.ts runs the built app and compares its PDF with File > Export PDF.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ScreenplayDoc, pageLocks, parseFdx, parseFountain, writeFdx, type Script } from "@screenplay/engine";
import { PDFDocument } from "pdf-lib";

import { CliError, EXIT, cliArguments, parseCommand, type ExportOptions } from "../src/main/cli/args.ts";
import { runExport } from "../src/main/cli/export.ts";
import { createRecord, putRecord } from "../src/renderer/features/rewrite/records.ts";
import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { printDrawings } from "../src/renderer/features/print/export-core.ts";
import { paginateForPrint, readPrintSettings } from "../src/renderer/features/print/options.ts";
import type { PrintRequest } from "../src/shared/channels/print.ts";

const sentences = (count: number) => Array.from({ length: count }, (_, i) => `Sentence ${String(i).padStart(2, "0")} is here.`).join(" ");

function script(scenes = 8): Script {
  const paragraphs: Script["paragraphs"] = [];
  for (let scene = 1; scene <= scenes; scene++) {
    paragraphs.push({ id: `h${scene}`, type: "sceneHeading", sceneId: `s${scene}`, sceneNumber: String(scene), runs: [{ text: `INT. ROOM ${scene} - DAY` }] });
    paragraphs.push({ id: `a${scene}`, type: "action", runs: [{ text: sentences(8) }] });
    paragraphs.push({ id: `c${scene}`, type: "character", runs: [{ text: "BOB" }] });
    paragraphs.push({ id: `d${scene}`, type: "dialogue", runs: [{ text: sentences(6) }] });
  }
  return { titlePage: [{ key: "Title", values: ["Synthetic"] }, { key: "Author", values: ["A. Writer"] }], paragraphs };
}

const root = mkdtempSync(join(tmpdir(), "cold-open-export-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** A folder with the script as FDX, and the options to export it. */
function setup(extra: Partial<ExportOptions> = {}, content: string | Uint8Array = writeFdx(script()), name = "Script.fdx") {
  const dir = mkdtempSync(join(root, "case-"));
  writeFileSync(join(dir, name), content);
  const options: ExportOptions = { input: name, revisedOnly: false, systemFonts: true, force: false, json: false, ...extra };
  const rendered: PrintRequest[] = [];
  const deps = {
    cwd: dir,
    // Stands in for the hidden-window renderer: one blank page per page in the HTML.
    renderSystemPdf: async (request: PrintRequest) => {
      rendered.push(request);
      const doc = await PDFDocument.create();
      for (let i = 0; i < (request.html.match(/class="page/g) ?? []).length; i++) doc.addPage();
      return doc.save();
    },
  };
  return { dir, options, deps, rendered };
}

async function rejects(promise: Promise<unknown>, code: number, pattern: RegExp): Promise<CliError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof CliError, `expected a CliError, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    assert.match(error.message, pattern);
    return error;
  }
  assert.fail("expected the export to fail");
}

const pageCount = async (path: string) => (await PDFDocument.load(readFileSync(path))).getPageCount();

test("the command line is found after the program, the app folder and Chromium switches", () => {
  assert.deepEqual(cliArguments(["/Applications/Cold Open.app/Contents/MacOS/Cold Open", "export", "a.fdx"], true), ["export", "a.fdx"]);
  assert.deepEqual(cliArguments(["electron", "/repo/apps/desktop", "export", "a.fdx", "--pdf", "a.pdf"], false), ["export", "a.fdx", "--pdf", "a.pdf"]);
  assert.deepEqual(cliArguments(["electron", ".", "--user-data-dir=/tmp/x", "export", "a.fdx"], false), ["export", "a.fdx"]);
  assert.deepEqual(cliArguments(["Cold Open", "--version"], true), ["--version"]);
  assert.deepEqual(cliArguments(["Cold Open", "help"], true), ["help"]);
  // Opening a file, or a plain launch with switches, still starts the app.
  assert.equal(cliArguments(["Cold Open", "/Users/me/export.fdx"], true), null);
  assert.equal(cliArguments(["Cold Open", "--user-data-dir=/tmp/x"], true), null);
  assert.equal(cliArguments(["Cold Open"], true), null);
  assert.equal(cliArguments(["Cold Open", "a.fdx", "export"], true), null);
});

test("options parse to print settings, and mistakes are usage errors", () => {
  const command = parseCommand(["export", "in.fountain", "--pdf=out.pdf", "--fdx", "out.fdx", "--no-title-page", "--scene-numbers", "left",
    "--paper", "A4", "--header", "Blue draft", "--revised-only", "--no-revision-marks", "--revision-colors", "--no-system-fonts", "--force", "--json"]);
  assert.deepEqual(command, { kind: "export", options: {
    input: "in.fountain", pdf: "out.pdf", fdx: "out.fdx", titlePage: false, sceneNumbers: "left", paper: "a4", header: "Blue draft",
    revisedOnly: true, revisionMarks: false, revisionColors: true, systemFonts: false, force: true, json: true,
  } });
  assert.equal((parseCommand(["export", "--fountain", "x", "--", "-odd name.fdx"]) as { options: ExportOptions }).options.input, "-odd name.fdx");
  assert.deepEqual(parseCommand(["--help"]), { kind: "help" });
  assert.deepEqual(parseCommand(["export", "-h"]), { kind: "help" });
  assert.deepEqual(parseCommand(["--version"]), { kind: "version" });
  const usage = (args: string[], pattern: RegExp) => assert.throws(() => parseCommand(args), (error: unknown) =>
    error instanceof CliError && error.code === EXIT.usage && pattern.test(error.message));
  usage(["convert", "a.fdx"], /Unknown command "convert"/);
  usage(["export", "a.fdx"], /at least one output/);
  usage(["export", "--pdf", "a.pdf"], /Give the script/);
  usage(["export", "a.fdx", "b.fdx", "--pdf", "a.pdf"], /one script; got 2/);
  usage(["export", "a.fdx", "--pdf"], /--pdf needs a value/);
  usage(["export", "a.fdx", "--pdf", "--force"], /--pdf needs a value/);
  usage(["export", "a.fdx", "--pdf", "", "--fdx", "a2.fdx"], /--pdf needs a file name/);
  usage(["export", "a.fdx", "--pdf", "a.pdf", "--scene-numbers", "top"], /both, left, right, none/);
  usage(["export", "a.fdx", "--pdf", "a.pdf", "--paper", "legal"], /letter or a4/);
  usage(["export", "a.fdx", "--pdf", "a.pdf", "--landscape"], /Unknown option --landscape/);
  usage(["export", "a.fdx", "--pdf", "a.pdf", "--force=yes"], /--force takes no value/);
});

test("the PDF has the pages File > Export PDF draws, with the settings the options name", async () => {
  const { dir, options, deps } = setup({ pdf: "out.pdf" });
  const result = await runExport(options, deps);
  const parsed = ScreenplayDoc.fromScript(parseFdx(writeFdx(script())));
  const settings = readPrintSettings({});
  const expected = printDrawings(parsed.toScript(), parsed, paginateForPrint(parsed.toScript(), settings, pageLocks(parsed)), settings).length;
  assert.deepEqual(result.outputs, [{ format: "pdf", path: join(dir, "out.pdf"), pages: expected, titlePage: true, fonts: "courier" }]);
  assert.deepEqual(result.warnings, []);
  assert.equal(await pageCount(join(dir, "out.pdf")), expected);
  const pdf = await PDFDocument.load(readFileSync(join(dir, "out.pdf")));
  // Final Draft's title page carries the title in capitals.
  assert.equal(pdf.getTitle(), "SYNTHETIC");
  assert.equal(pdf.getAuthor(), "A. Writer");

  // No title page; A4 paginates differently from letter.
  const without = setup({ pdf: "out.pdf", titlePage: false });
  assert.equal((await runExport(without.options, without.deps)).outputs[0]!.pages, expected - 1);
  const a4 = setup({ pdf: "out.pdf", paper: "a4", titlePage: false });
  await runExport(a4.options, a4.deps);
  const size = (await PDFDocument.load(readFileSync(join(a4.dir, "out.pdf")))).getPage(0).getSize();
  assert.deepEqual([Math.round(size.width), Math.round(size.height)], [595, 842]);
});

test("FDX and Fountain come from the engine's writers and read back to the same script", async () => {
  const { dir, options, deps } = setup({ fdx: "out.fdx", fountain: "out.fountain" }, writeFdx(script()));
  const result = await runExport(options, deps);
  assert.deepEqual(result.outputs.map((output) => output.format), ["fdx", "fountain"]);
  const text = (doc: Script) => doc.paragraphs.map((p) => [p.type, p.runs.map((run) => run.text).join("")]);
  assert.deepEqual(text(parseFdx(readFileSync(join(dir, "out.fdx"), "utf8"))), text(script()));
  const fountain = parseFountain(readFileSync(join(dir, "out.fountain"), "utf8"));
  assert.deepEqual(text(fountain), text(script()));
  const field = (key: string) => fountain.titlePage.find((entry) => entry.key === key)?.values;
  assert.deepEqual([field("Title"), field("Author")], [["SYNTHETIC"], ["A. Writer"]]);
});

test("existing outputs are refused unless --force, before anything is written", async () => {
  const { dir, options, deps } = setup({ pdf: "out.pdf", fountain: "out.fountain" });
  writeFileSync(join(dir, "out.fountain"), "keep me");
  await rejects(runExport(options, deps), EXIT.output, /out\.fountain already exists\. Add --force/);
  assert.equal(readFileSync(join(dir, "out.fountain"), "utf8"), "keep me");
  assert.throws(() => readFileSync(join(dir, "out.pdf")), /ENOENT/);
  await runExport({ ...options, force: true }, deps);
  assert.match(readFileSync(join(dir, "out.fountain"), "utf8"), /INT\. ROOM 1 - DAY/);
  assert.ok((await pageCount(join(dir, "out.pdf"))) > 1);
  await rejects(runExport({ ...options, pdf: join(dir, "missing", "out.pdf") }, deps), EXIT.output, /folder for .* doesn't exist/);
  await rejects(runExport({ ...options, fountain: "out.pdf", force: true }, deps), EXIT.usage, /its own file/);
});

test("characters Courier can't print go to system fonts and are named, or fail with --no-system-fonts", async () => {
  const fountain = "Title: Glyphs\n\nINT. ROOM - DAY\n\nAnna says Привет.\n\nINT. HALL - NIGHT\n\nA sign reads 李.\n";
  const fallback = setup({ pdf: "out.pdf", titlePage: false }, fountain, "Glyphs.fountain");
  const result = await runExport(fallback.options, fallback.deps);
  assert.equal(fallback.rendered.length, 1);
  assert.equal(fallback.rendered[0]!.title, "Glyphs");
  assert.equal(result.outputs[0]!.fonts, "system");
  assert.deepEqual(result.outputs[0]!.unprintable?.map((entry) => entry.codePoint),
    ["U+041F", "U+0440", "U+0438", "U+0432", "U+0435", "U+0442", "U+674E"]);
  assert.match(result.warnings[0]!, /Courier can't print 7 characters: П, р, и, в, е, т, 李 \(page 1\)\. The PDF was rendered with system fonts/);

  const strict = setup({ pdf: "out.pdf", systemFonts: false }, fountain, "Glyphs.fountain");
  const error = await rejects(runExport(strict.options, strict.deps), EXIT.glyphs, /Courier can't print 7 characters: .*Run without --no-system-fonts/);
  assert.equal((error.details?.unprintable as unknown[]).length, 7);
  assert.equal(strict.rendered.length, 0);
  assert.throws(() => readFileSync(join(strict.dir, "out.pdf")), /ENOENT/);

  // Right-to-left lines always need the system renderer, as in the app.
  const rtl = setup({ pdf: "out.pdf", systemFonts: false }, "INT. ROOM - DAY\n\nשלום עולם\n", "Rtl.fountain");
  await rejects(runExport(rtl.options, rtl.deps), EXIT.glyphs, /right-to-left/);
});

test("unreadable inputs and undeliverable scripts have their own exit codes", async () => {
  const missing = setup({ pdf: "out.pdf", input: "nope.fdx" });
  await rejects(runExport(missing.options, missing.deps), EXIT.input, /Can't read .*nope\.fdx: no such file/);
  const folder = setup({ pdf: "out.pdf", input: "Folder.fdx" });
  mkdirSync(join(folder.dir, "Folder.fdx"));
  await rejects(runExport(folder.options, folder.deps), EXIT.input, /Folder\.fdx is not a regular file/);
  // A named pipe would block a plain read forever.
  const pipe = setup({ pdf: "out.pdf", input: "Pipe.fountain" });
  execFileSync("/usr/bin/mkfifo", [join(pipe.dir, "Pipe.fountain")]);
  await rejects(runExport(pipe.options, pipe.deps), EXIT.input, /Pipe\.fountain is not a regular file/);
  const binary = setup({ pdf: "out.pdf" }, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), "picture.png");
  await rejects(runExport({ ...binary.options, input: "picture.png" }, binary.deps), EXIT.input, /is not a screenplay/);
  const disguised = setup({ pdf: "out.pdf" }, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), "Picture.fountain");
  await rejects(runExport({ ...disguised.options, input: "Picture.fountain" }, disguised.deps), EXIT.input, /is not a text screenplay file/);
  const json = setup({ pdf: "out.pdf" }, '{ "name": "not a script" }', "package.json");
  await rejects(runExport({ ...json.options, input: "package.json" }, json.deps), EXIT.input, /package\.json is not a screenplay/);
  const damaged = setup({ pdf: "out.pdf" }, "<FinalDraft><Content><Paragraph", "Broken.fdx");
  await rejects(runExport({ ...damaged.options, input: "Broken.fdx" }, damaged.deps), EXIT.input, /Can't open .*Broken\.fdx/);
  const native = setup({ pdf: "out.pdf" }, "SCRNPLY1 not really", "Fake.screenplay");
  await rejects(runExport({ ...native.options, input: "Fake.screenplay" }, native.deps), EXIT.input, /Can't open/);

  const unrevised = setup({ pdf: "out.pdf", revisedOnly: true });
  await rejects(runExport(unrevised.options, unrevised.deps), EXIT.script, /No page has revisions/);
  const duplicates = setup({ pdf: "out.pdf" }, "INT. A - DAY #1#\n\nHi.\n\nINT. B - DAY #1#\n\nHo.\n", "Dup.fountain");
  await rejects(runExport({ ...duplicates.options, input: "Dup.fountain" }, duplicates.deps), EXIT.script, /Duplicate scene numbers: 1\. Fix them/);
});

test("a UTF-16 script exports, with the change of encoding in the warnings", async () => {
  const { options, deps, dir } = setup({ fountain: "out.fountain" }, new Uint8Array(Buffer.from("\ufeffINT. CAF\u00c9 - DAY\n", "utf16le")), "wide.txt");
  const { warnings } = await runExport({ ...options, input: "wide.txt" }, deps);
  assert.equal(readFileSync(join(dir, "out.fountain"), "utf8"), "INT. CAF\u00c9 - DAY\n");
  assert.match(warnings[0]!, /Opened as UTF-16 text/);
});

test("a .screenplay file exports, and what FDX and Fountain can't keep is named", async () => {
  const doc = ScreenplayDoc.fromScript(script(2));
  putRecord(doc, createRecord("note", "", "A note"));
  const { dir, options, deps } = setup({ fountain: "out.fountain", pdf: "out.pdf" }, encodeNative(doc, "Native"), "Native.screenplay");
  const result = await runExport({ ...options, input: "Native.screenplay" }, deps);
  assert.ok(result.outputs[0]!.pages! >= 2);
  assert.deepEqual(result.warnings, ["Left out of out.fountain: 1 note. A Cold Open file (.screenplay) keeps everything."]);
  assert.match(readFileSync(join(dir, "out.fountain"), "utf8"), /INT\. ROOM 2 - DAY/);
});
