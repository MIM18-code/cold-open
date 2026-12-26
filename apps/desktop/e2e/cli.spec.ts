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

test("the command line's PDF is File > Export PDF's, and a running copy on the same profile is left alone", async () => {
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
    const settings = join(userData, "settings.json");
    const settingsBefore = existsSync(settings) ? readFileSync(settings, "utf8") : null;
    const windowsBefore = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

    // Same profile as the running copy: without the command line's own start-up this would hand the arguments to it.
    const cli = await run(electron, [desktop, `--user-data-dir=${userData}`, "export", "The Long One.fdx", "--pdf", "cli.pdf", "--fountain", "cli.fountain", "--json"], dir);
    expect(cli.stderr).toBe("");
    expect(cli.code).toBe(0);
    const result = JSON.parse(cli.stdout);
    expect(result).toMatchObject({ ok: true, outputs: [{ format: "pdf", path: join(dir, "cli.pdf"), titlePage: true, fonts: "courier" }, { format: "fountain" }] });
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
  } finally { await close(electronApp, page); }
});

test("the cold-open script runs this checkout's build", async () => {
  const shim = join(desktop, "scripts/cold-open");
  const env = { ...process.env, COLD_OPEN_SOURCE: "1" };
  const version = await run(shim, ["--version"], tmpdir(), env);
  expect(version.code).toBe(0);
  expect(version.stdout.trim()).toBe(JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).version);
  const help = await run(shim, [], tmpdir(), env);
  expect(help.stdout).toContain("Usage: cold-open export <script>");
  expect(help.stdout).toContain("cold-open mcp");
  const older = mkdtempSync(join(tmpdir(), "old export app "));
  try {
    mkdirSync(join(older, "Contents/Resources"), { recursive: true });
    writeFileSync(join(older, "Contents/Resources/app.asar"), "Usage: cold-open export <script>");
    const result = await run(shim, ["mcp"], tmpdir(), { ...process.env, COLD_OPEN_APP: older, COLD_OPEN_SOURCE: "" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not have the requested command");
  } finally { rmSync(older, { recursive: true, force: true }); }
  const unknown = await run(shim, ["open.fdx"], tmpdir(), env);
  expect(unknown.code).toBe(2);
  expect(unknown.stderr).toContain('unknown command "open.fdx"');
});
