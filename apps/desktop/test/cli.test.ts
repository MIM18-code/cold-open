// `cold-open export`: the command line's parsing and the export itself, run in Node with a stand-in for the
// system-font renderer. e2e/cli.spec.ts runs the built app and compares its PDF with File > Export PDF.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ScreenplayDoc, newRevisionSet, revisedRanges, revisionState, updateRevisionState, pageLocks, parseFdx, parseFountain, parseSex, sexScenes, writeFdx, type Script } from "@screenplay/engine";
import { PDFDocument } from "pdf-lib";

import { CliError, EXIT, cliArguments, listedCommands, parseCommand, type ExportOptions } from "../src/main/cli/args.ts";
import { runDraft, describeDraft } from "../src/main/cli/draft.ts";
import { runExport, openScript } from "../src/main/cli/export.ts";
import { createRecord, putRecord } from "../src/renderer/features/rewrite/records.ts";
import { encodeNative, nativeContents } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { changes, decide, setTracking } from "../src/renderer/features/track-changes/model.ts";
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

test("agents can request JSON help without turning Finder file launches into commands", () => {
  const list = listedCommands();
  for (const name of ["export", "inspect", "edit", "outline", "review", "mcp", "help"])
    assert.ok(list.includes(name), name);
  for (const flag of ["--help", "-h", "help", "--version"]) {
    assert.deepEqual(cliArguments(["Cold Open", flag, "--json"], true), [flag, "--json"]);
    assert.equal(cliArguments(["Cold Open", "story.fdx", flag, "--json"], true), null);
  }
  assert.equal(cliArguments(["Cold Open", "--help", "--json", "story.fdx"], true), null);
});

test("inspect and edit run without the window, but only edit accepts a new output", () => {
  assert.deepEqual(cliArguments(["Cold Open", "inspect", "a.fdx"], true), ["inspect", "a.fdx"]);
  assert.deepEqual(cliArguments(["electron", "app", "edit", "a.fdx"], false), ["edit", "a.fdx"]);
  assert.deepEqual(parseCommand(["inspect", "--lines", "--json", "--", "-my script.fdx"]),
    { kind: "inspect", input: "-my script.fdx", lines: true, json: true });
  assert.deepEqual(parseCommand(["edit", "s.fdx", "--changes=changes.json"]),
    { kind: "edit", input: "s.fdx", changes: "changes.json", json: false });
  for (const args of [
    ["inspect"], ["inspect", "s.fdx", "s2.fdx"], ["inspect", "s.fdx", "--out", "new.screenplay"],
    ["edit", "s.fdx"], ["edit", "s.fdx", "--changes", "one", "--changes", "two"],
    ["edit", "s.fdx", "--changes", "one", "--out", "source.fdx"],
    ["edit", "s.fdx", "--changes", "one", "--out", "s.screenplay", "--force"],
  ]) assert.throws(() => parseCommand(args), (error: unknown) => error instanceof CliError && error.code === EXIT.usage, args.join(" "));
});

test("inspect reports page lengths and character appearances consistently across imports, text only on request", async () => {
  const { dir, options: { input } } = setup({}, writeFdx(script(2)));
  const command = { kind: "inspect", input, json: true, lines: false } as const;
  const info = await runDraft(command, dir);
  assert.deepEqual(info, await runDraft(command, dir));
  assert.equal(info.stats.scenes, 2);
  assert.ok(info.stats.pages > 0);
  assert.equal(info.scenes[1]!.line, 5);
  assert.ok(info.scenes[1]!.eighths > 0);
  assert.equal(info.characters[0]!.name, "BOB");
  assert.equal(info.characters[0]!.speeches, 2);
  assert.doesNotMatch(JSON.stringify(info), /Sentence 00/);
  assert.match(describeDraft(info), /INT. ROOM 1/);
  const lines = (await runDraft({ ...command, lines: true }, dir)).lines!;
  assert.equal(lines[3]!.type, "dialogue");
  assert.equal(lines[3]!.line, 4);
  assert.match(lines[3]!.text, /^Sentence 00/);
});

test("the scheduling breakdown agrees with inspect on scene numbers, pages and eighths", async () => {
  const command = parseCommand(["export", "Script.fdx", "--sex", "Breakdown.sex"]);
  assert.ok(command.kind === "export");
  const { dir, deps } = setup(command.options);
  const result = await runExport(command.options, deps);
  assert.deepEqual(result.outputs, [{ format: "sex", path: join(dir, "Breakdown.sex") }]);
  const breakdown = sexScenes(parseSex(readFileSync(result.outputs[0]!.path)));
  const info = await runDraft({ kind: "inspect", input: command.options.input, json: true, lines: false }, dir);
  assert.deepEqual(breakdown.map(({ scene, length }) => [scene.number, scene.page, length!.pages * 8 + length!.eighths]),
    info.scenes.map(s => [s.number, s.page, s.eighths]));
  await rejects(runExport(command.options, deps), EXIT.output, /already exists/);
});

test("edit previews, then saves a new native file with the original's formatting, title and private notes", async () => {
  const draft = script(1), input = "First.screenplay";
  draft.paragraphs[0]!.runs.push({ text: "private heading note", note: true });
  draft.paragraphs[1]!.runs = [{ text: "The door", italic: true }, { text: " opens." }];
  draft.paragraphs[3]!.runs = [{ text: "Hi." }, { text: "my secret note", note: true }];
  const doc = ScreenplayDoc.fromScript(draft);
  const original = encodeNative(doc, "First", "old-history");
  const { dir } = setup({}, original, input);
  const info = await runDraft({ kind: "inspect", input, lines: true, json: true }, dir);
  assert.doesNotMatch(JSON.stringify(info), /my secret note|private heading note/);
  assert.equal(info.scenes[0]!.heading, "INT. ROOM 1 - DAY");
  assert.equal(info.lines![0]!.editable, false);
  assert.deepEqual(info.lines![3], { line: 4, type: "dialogue", text: "Hi.", editable: false });
  const command = { kind: "edit", input, changes: "plan.json", json: true } as const;
  const out = "New.screenplay";
  const plan = (changes: unknown[]) => writeFileSync(join(dir, command.changes), JSON.stringify({ sourceHash: info.sourceHash, changes }));
  plan([{ line: 4, before: "Hi.", after: "No." }]);
  await rejects(runDraft({ ...command, out }, dir), EXIT.script, /cannot be edited/);
  plan([{ line: 2, before: "The door opens.", after: "The door slams shut." }, { line: 3, before: "BOB", after: "SUE" }]);
  const preview = await runDraft(command, dir);
  assert.match(describeDraft(preview), /Preview only/);
  assert.equal(preview.characters[0]!.name, "SUE");
  assert.equal(existsSync(join(dir, out)), false);
  const done = await runDraft({ ...command, out }, dir);
  assert.equal(done.output, join(dir, out));
  assert.deepEqual(done.stats, preview.stats);
  const { session } = await openScript(done.output!);
  try {
    const copy = session.script();
    assert.deepEqual(copy.titlePage, draft.titlePage);
    assert.deepEqual(copy.paragraphs[1]!.runs, [{ text: "The door", italic: true }, { text: " slams shut." }]);
    assert.deepEqual(copy.paragraphs[0], draft.paragraphs[0]);
    assert.deepEqual(copy.paragraphs[3], draft.paragraphs[3]);
    assert.equal(copy.paragraphs[2]!.runs[0]!.text, "SUE");
    assert.deepEqual(session.doc.validate(), []);
    assert.equal(nativeContents(readFileSync(done.output!)).header.historyId, null);
  } finally { session.destroy(); }
  await rejects(runDraft({ ...command, out }, dir), EXIT.output, /already exists/);
  await rejects(runDraft({ ...command, out: input }, dir), EXIT.output, /already exists/);
  assert.deepEqual(new Uint8Array(readFileSync(join(dir, input))), original);
});

test("edits on a revised script are attributed to its current set and still open for review", async () => {
  const input = "Revised.screenplay", out = "For review.screenplay";
  const source = new DocumentSession(ScreenplayDoc.fromScript(script(1)));
  source.edit(() => updateRevisionState(source.doc, state => {
    const first = newRevisionSet(state, { date: "12/28/26" });
    const second = newRevisionSet({ ...state, sets: [first] }, { date: "12/29/26" });
    return { sets: [first, second], currentSetId: second.id, tracking: true };
  }));
  setTracking(source, true);
  const setId = revisionState(source.doc).currentSetId;
  const original = encodeNative(source.doc, "Revised", null);
  source.destroy();
  const { dir, options, deps } = setup({ input: out, pdf: "Revised pages.pdf", revisedOnly: true }, original, input);
  const { sourceHash } = await runDraft({ kind: "inspect", input, lines: true, json: true }, dir);
  writeFileSync(join(dir, "changes.json"), JSON.stringify({
    sourceHash, changes: [{ line: 3, before: "BOB", after: "SUE" }],
  }));
  await runDraft({ kind: "edit", input, changes: "changes.json", out, json: true }, dir);
  const { session } = await openScript(join(dir, out));
  try {
    const updated = session.script().paragraphs[2]!;
    assert.equal(revisionState(session.doc).currentSetId, setId);
    assert.deepEqual(revisedRanges(updated), [{ from: 0, to: 3, setId }]);
    const proposed = changes(session.doc);
    assert.ok(proposed.some(c => c.added === "SUE" && c.author === "Cold Open CLI"));
    assert.equal((await runExport(options, deps)).outputs[0]!.pages, 1);
    await decide(session, proposed, "reject");
    assert.equal(session.script().paragraphs[2]!.runs[0]!.text, "BOB");
    assert.deepEqual(changes(session.doc), []);
    assert.deepEqual(session.doc.validate(), []);
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, input))), original);
  } finally { session.destroy(); }
});

test("a stale snapshot, mismatched words or malformed change cancels the whole batch", async () => {
  const input = "Draft.fountain", out = "New.screenplay", changes = "plan.json";
  const { dir } = setup({}, "INT. CAR - NIGHT\n\nRain.\n\nWind.\n", input);
  const { sourceHash } = await runDraft({ kind: "inspect", input, lines: true, json: true }, dir);
  const first = { line: 2, before: "Rain.", after: "Snow." };
  const edit = (items: unknown[]) => {
    writeFileSync(join(dir, changes), JSON.stringify({ sourceHash, changes: items }));
    return runDraft({ kind: "edit", input, changes, out, json: true }, dir);
  };
  for (const bad of [first, { ...first, delete: true }, { ...first, after: " " }, { ...first, after: "One\nTwo" },
    { ...first, after: "\ud800" }, { ...first, line: 1.5 }, { ...first, line: 3, after: first.before }]) {
    await assert.rejects(edit([first, bad]), CliError);
  }
  await rejects(edit([first, { ...first, line: 3 }]), EXIT.script, /does not match/);
  assert.equal(existsSync(join(dir, out)), false);
  writeFileSync(join(dir, input), "INT. CAR - DAY\n\nRain.\n\nWind.\n");
  await rejects(edit([first]), EXIT.script, /script changed/);
  assert.equal(existsSync(join(dir, out)), false);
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
  await rejects(runExport({ ...options, pdf: "new.x", fountain: "NEW.x", force: true }, deps), EXIT.usage, /its own file/);
  assert.throws(() => readFileSync(join(dir, "new.x")), /ENOENT/);
});

test("--force never replaces the input or an alias of it with an export", async () => {
  const { dir, options, deps } = setup({ pdf: "other.pdf", force: true });
  const source = join(dir, options.input);
  const original = readFileSync(source);
  linkSync(source, join(dir, "alias.sex"));
  symlinkSync(source, join(dir, "link.sex"));
  for (const sex of [options.input, "alias.sex", "link.sex"]) {
    await rejects(runExport({ ...options, sex }, deps), EXIT.output, /input script/);
    assert.deepEqual(readFileSync(source), original);
    assert.equal(existsSync(join(dir, "other.pdf")), false);
  }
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
