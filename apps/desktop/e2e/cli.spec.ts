// `cold-open export` on the built app: the PDF matches File > Export PDF page for page, a running copy on the same
// profile is left alone, and the shim script reaches the command line.
import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFdx, type Script } from "@screenplay/engine";
import { PDFDocument, PDFRawStream, decodePDFRawStream, type PDFArray } from "pdf-lib";

import { close, launch, runCommand } from "./helpers.ts";

const desktop = join(import.meta.dirname, "..");
const electron = createRequire(import.meta.url)("electron") as unknown as string;

function longScript(): Script {
  const sentences = (count: number) => Array.from({ length: count }, (_, i) => `Sentence ${i} is right here.`).join(" ");
  const paragraphs: Script["paragraphs"] = [];
  for (let scene = 1; scene <= 14; scene++) {
    paragraphs.push({ id: `h${scene}`, type: "sceneHeading", sceneId: `h${scene}`, sceneNumber: String(scene), runs: [{ text: `INT. ROOM ${scene} - DAY` }] });
    paragraphs.push({ id: `a${scene}`, type: "action", runs: [{ text: sentences(5) }] });
    paragraphs.push({ id: `c${scene}`, type: "character", runs: [{ text: "ANNA" }] });
    paragraphs.push({ id: `d${scene}`, type: "dialogue", runs: [{ text: sentences(scene === 3 ? 60 : 9) }] });
  }
  return { titlePage: [{ key: "Title", values: ["The Long One"] }, { key: "Author", values: ["A. Writer"] }], paragraphs };
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

/** Each page's size and decoded drawing operators: equal when the PDFs draw the same pages. */
async function pages(path: string): Promise<string[]> {
  const doc = await PDFDocument.load(readFileSync(path));
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFRawStream ? [contents] : ((contents as PDFArray | undefined)?.asArray() ?? []).map((ref) => doc.context.lookup(ref) as PDFRawStream);
    return JSON.stringify(page.getSize()) + streams.map((stream) => Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1")).join("\n");
  });
}

test("PDF and scheduling exports match the File menu and leave a running copy alone", async () => {
  // The real path: the command line reports paths from its working folder, where /var is /private/var.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "coldopen-cli-")));
  const script = join(dir, "The Long One.fdx");
  writeFileSync(script, writeFdx(longScript()));
  const appPdf = join(dir, "app.pdf");
  const { electronApp, page, userData } = await launch([script]);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.name)).toBe("The Long One");
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
    }, appPdf);
    await runCommand(page, "print.exportPdf");
    await expect.poll(() => existsSync(appPdf)).toBe(true);
    await expect(page.locator(".toast").last()).toContainText("Exported app.pdf");
    const appSex = join(dir, "app.sex");
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
    }, appSex);
    await runCommand(page, "file.exportSex");
    await expect(page.locator(".toast").last()).toContainText("Exported app.sex");
    const settings = join(userData, "settings.json");
    const settingsBefore = existsSync(settings) ? readFileSync(settings, "utf8") : null;
    const windowsBefore = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

    // Same profile as the running copy: without the command line's own start-up this would hand the arguments to it.
    const cli = await run(electron, [desktop, `--user-data-dir=${userData}`, "export", "The Long One.fdx", "--pdf", "cli.pdf", "--fountain", "cli.fountain", "--sex", "cli.sex", "--json"], dir);
    expect(cli.stderr).toBe("");
    expect(cli.code).toBe(0);
    const result = JSON.parse(cli.stdout);
    expect(result).toMatchObject({ ok: true, outputs: [{ format: "pdf", path: join(dir, "cli.pdf"), titlePage: true, fonts: "courier" }, { format: "fountain" }, { format: "sex" }] });
    expect(readFileSync(join(dir, "cli.sex"))).toEqual(readFileSync(appSex));
    const fromApp = await pages(appPdf), fromCli = await pages(join(dir, "cli.pdf"));
    expect(fromApp.length).toBeGreaterThan(5);
    expect(result.outputs[0].pages).toBe(fromApp.length);
    expect(fromCli).toEqual(fromApp);
    expect(readFileSync(join(dir, "cli.fountain"), "utf8")).toContain("INT. ROOM 14 - DAY");

    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(windowsBefore);
    expect(existsSync(settings) ? readFileSync(settings, "utf8") : null).toBe(settingsBefore);
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.name)).toBe("The Long One");

    // A second run refuses to replace what the first wrote.
    const again = await run(electron, [desktop, "export", "The Long One.fdx", "--pdf", "cli.pdf"], dir);
    expect(again.code).toBe(4);
    expect(again.stderr).toMatch(/cli\.pdf already exists\. Add --force to replace it\./);
  } finally { await close(electronApp, page); rmSync(dir, { recursive: true, force: true }); }
});

test("a script can inspect, preview and save a copy without changing the source", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cold open edit ")));
  const shim = join(desktop, "scripts/cold-open");
  const invoke = (...args: string[]) => run(shim, [...args, "--json"], dir, { ...process.env, COLD_OPEN_SOURCE: "1" });
  try {
    const original = "INT. CAR - DAY\n\nA phone rings.\n";
    writeFileSync(join(dir, "First.fountain"), original);
    const inspect = await invoke("inspect", "First.fountain", "--lines");
    expect(inspect.code, inspect.stderr).toBe(0);
    const { sourceHash, lines } = JSON.parse(inspect.stdout);
    expect(lines[1]).toMatchObject({ text: "A phone rings.", editable: true });
    const changes = [{ line: lines[1].line, before: lines[1].text, after: "A phone buzzes." }];
    writeFileSync(join(dir, "changes.json"), JSON.stringify({ sourceHash, changes }));
    const args = ["edit", "First.fountain", "--changes", "changes.json"];
    const preview = await invoke(...args);
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ ok: true, changes });
    expect(existsSync(join(dir, "New.screenplay"))).toBe(false);
    const saved = await invoke(...args, "--out", "New.screenplay");
    expect(saved.code, saved.stderr).toBe(0);
    const followup = await invoke("inspect", "New.screenplay", "--lines");
    expect(followup.code, followup.stderr).toBe(0);
    expect(JSON.parse(followup.stdout).lines[1].text).toBe(changes[0]!.after);
    expect(readFileSync(join(dir, "First.fountain"), "utf8")).toBe(original);
    const blocked = await invoke(...args, "--out", "New.screenplay");
    expect(blocked.code).toBe(4);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, code: 4 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the cold-open script runs this checkout's build", async () => {
  const shim = join(desktop, "scripts/cold-open");
  const env = { ...process.env, COLD_OPEN_SOURCE: "1", ELECTRON_RUN_AS_NODE: "1" };
  const version = await run(shim, ["--version"], tmpdir(), env);
  expect(version.code).toBe(0);
  expect(version.stdout.trim()).toBe(JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version);
  const help = await run(shim, [], tmpdir(), env);
  expect(help.stdout).toContain("Usage: cold-open export <script>");
  expect(help.stdout).toContain("cold-open mcp");
  expect(help.stdout).toContain("cold-open outline");
  expect(help.stdout).toContain("cold-open review");
  const discovery = await run(shim, ["--help", "--json"], tmpdir(), env);
  expect(discovery.code).toBe(0);
  const index = JSON.parse(discovery.stdout);
  expect(index.version).toBe(version.stdout.trim());
  expect(index.commands).toEqual(expect.arrayContaining(["export", "inspect", "edit", "outline", "review", "mcp"]));
  expect(index.mcpTools).toContain("cold_open_propose_scene_move");
  expect(index.exitCodes).toMatchObject({ ok: 0, usage: 2, output: 4, script: 6 });
  expect(index.usage).toBe(help.stdout);
  const older = mkdtempSync(join(tmpdir(), "old export app "));
  try {
    mkdirSync(join(older, "Contents/Resources"), { recursive: true });
    writeFileSync(join(older, "Contents/Resources/app.asar"), "Usage: cold-open export <script>");
    for (const args of [["help", "--json"], ["--version", "--json"], ["mcp"], ["inspect"], ["edit"], ["export", "draft.fdx", "--sex", "out.sex"], ["export", "draft.fdx", "--sex=out.sex"]]) {
      const result = await run(shim, args, tmpdir(), { ...process.env, COLD_OPEN_APP: older, COLD_OPEN_SOURCE: "" });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("does not have the requested command");
    }
  } finally { rmSync(older, { recursive: true, force: true }); }
  const unknown = await run(shim, ["open.fdx"], tmpdir(), env);
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain('unknown command "open.fdx"');
});

test("the Mac command line previews a scene plan, writes a separate script and compares its saved edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "outline with spaces "));
  const shim = join(desktop, "scripts/cold-open");
  const cli = (...args: string[]) => run(shim, [...args, "--json"], dir, { ...process.env, COLD_OPEN_SOURCE: "1" });
  try {
    const draft = "Harbor.fountain";
    const original = "# One\n\nINT. BOAT - DAY\n\nThe radio crackles.\n\nINT. CAR - DAY\n\nThe window opens.\n\n# Two\n\nEXT. HARBOR - NIGHT\n\nQuiet.\n";
    writeFileSync(join(dir, draft), original);
    const source = await cli("outline", draft);
    expect(source.code, source.stderr).toBe(0);
    const { sourceHash, sections, scenes } = JSON.parse(source.stdout);
    expect(scenes).toHaveLength(3);
    expect(sections).toHaveLength(3);
    writeFileSync(join(dir, "move.json"), JSON.stringify({
      sourceHash, sceneLines: [scenes[0].line, scenes[1].line], sectionLine: sections[2].sectionLine, beforeSceneLine: null,
    }));
    const args = ["outline", draft, "--plan", "move.json"];
    const preview = await cli(...args);
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout).afterSceneLines).toEqual([scenes[2].line, scenes[0].line, scenes[1].line]);
    expect(existsSync(join(dir, "Moved.screenplay"))).toBe(false);
    const copy = await cli(...args, "--out", "Moved.screenplay");
    expect(copy.code, copy.stderr).toBe(0);
    expect(JSON.parse(copy.stdout).acts).toEqual(JSON.parse(preview.stdout).acts);
    expect(readFileSync(join(dir, draft), "utf8")).toBe(original);
    const reordered = await cli("outline", "Moved.screenplay");
    expect(JSON.parse(reordered.stdout).scenes.map((s: { heading: string }) => s.heading)).toEqual(
      ["EXT. HARBOR - NIGHT", "INT. BOAT - DAY", "INT. CAR - DAY"]);
    const review = await cli("review", "Moved.screenplay", "Moved.screenplay");
    expect(review.code, review.stderr).toBe(0);
    expect(JSON.parse(review.stdout).edits).toEqual([]);
    writeFileSync(join(dir, draft), original + "A horn sounds.\n");
    const refused = await cli(...args, "--out", "Stale.screenplay");
    expect(refused.code).toBe(6);
    expect(JSON.parse(refused.stdout).ok).toBe(false);
    expect(existsSync(join(dir, "Stale.screenplay"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
