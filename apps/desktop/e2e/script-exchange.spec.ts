import { expect, test, type ElectronApplication } from "@playwright/test";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js/lib/zip-native.js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { parseFdx, plainText } from "@screenplay/engine";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { titleFields } from "../src/renderer/features/title-page/titlepage.ts";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, launch, runCommand } from "./helpers.ts";
import type { App } from "../src/renderer/core/app.ts";

declare global {
  interface Window { __app: App }
}

async function openNext(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, file);
}

async function makePdf(blank = false) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Courier);
  const title = pdf.addPage([612, 792]);
  if (!blank) {
    title.drawText("LAST BOAT", { font, size: 12, x: 274, y: 540 });
    title.drawText("Written by Ana Bell", { font, size: 12, x: 240, y: 500 });
    const page = pdf.addPage([612, 792]);
    page.drawText("1.", { font, size: 12, x: 510, y: 750 });
    page.drawText("7A", { font, size: 12, x: 54, y: 712 });
    page.drawText("EXT. HARBOR - NIGHT", { font, size: 12, x: 108, y: 712 });
    page.drawText("A horn sounds.", { font, size: 12, x: 108, y: 688 });
    page.drawText("RUTH", { font, size: 12, x: 252, y: 664 });
    page.drawText("Wait for me.", { font, size: 12, x: 180, y: 652 });
  }
  return Buffer.from(await pdf.save());
}

test("import-pdf previews the same script in Terminal and writes a new FDX for scheduling", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cold open import #"));
  // On a fresh checkout the first require installs Electron before the shell launcher looks for it.
  createRequire(import.meta.url)("electron");
  const cli = join(import.meta.dirname, "../scripts/cold-open");
  const call = (...args: string[]) => new Promise<{ code: number | string; text: string; error: string }>(resolve => {
    execFile(cli, ["import-pdf", ...args, "--json"], {
      cwd, env: { ...process.env, COLD_OPEN_SOURCE: "1" }, timeout: 25_000,
    }, (error, text, stderr) => resolve({ code: error ? error.code ?? 1 : 0, text, error: stderr }));
  });
  try {
    const input = "Last boat #2.pdf", output = "Harbor.fdx", original = await makePdf();
    writeFileSync(join(cwd, input), original);
    const preview = await call(input, "--lines");
    expect(preview.code, preview.error).toBe(0);
    const report = JSON.parse(preview.text);
    expect(report).toMatchObject({
      ok: true, titlePage: true, pages: 2, scenes: 1, emptyPages: [],
      lines: [
        { type: "sceneHeading", sceneNumber: "7A", text: "EXT. HARBOR - NIGHT" }, { type: "action", text: "A horn sounds." },
        { type: "character", text: "RUTH" }, { type: "dialogue", text: "Wait for me." },
      ],
    });
    expect(existsSync(join(cwd, output))).toBe(false);
    const save = await call(input, "--expect-hash", report.sourceHash, "--out", output);
    expect(save.code, save.error).toBe(0);
    const copy = readFileSync(join(cwd, output), "utf8");
    const script = parseFdx(copy);
    expect(script.paragraphs[0]?.sceneNumber).toBe("7A");
    expect(titleFields(script).some(field => field.values.includes("LAST BOAT"))).toBe(true);
    expect(script.paragraphs.map(p => plainText(p.runs))).toEqual(report.lines.map((p: { text: string }) => p.text));
    expect((await call(input, "--out", output)).code).toBe(4);
    expect(readFileSync(join(cwd, output), "utf8")).toBe(copy);
    expect(readFileSync(join(cwd, input))).toEqual(original);
    writeFileSync(join(cwd, "Scan.pdf"), await makePdf(true));
    const scan = await call("Scan.pdf", "--out", "Scan.fdx");
    expect(scan.code).toBe(3);
    expect(JSON.parse(scan.text).error).toMatch(/OCR/);
    expect(existsSync(join(cwd, "Scan.fdx"))).toBe(false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("Import PDF previews the title and layout, then saves and reopens a new editable copy", async () => {
  const { electronApp, page, userData } = await launch();
  const pdf = join(userData, "Last boat.pdf"), native = join(userData, "Harbor.screenplay");
  const original = await makePdf();
  writeFileSync(pdf, original);
  try {
    await openNext(electronApp, pdf);
    await runCommand(page, "file.importPdf");
    const preview = page.getByRole("region", { name: "Screenplay preview" });
    await expect(preview).toContainText("Ana Bell");
    await expect(preview).not.toContainText("1.");
    // Return imports the script; it does not cancel.
    await expect(page.getByRole("button", { name: "Open editable copy" })).toBeFocused();
    await page.getByLabel(/Remove page numbers/).uncheck();
    await expect(preview).toContainText("1.");
    await page.getByLabel(/Remove page numbers/).check();
    await page.getByRole("button", { name: "Open editable copy" }).click();
    await expect(page.locator(".editor-pm")).toContainText("Wait for me.");
    expect(await page.evaluate(() => {
      const s = window.__app.session;
      const result = { path: s.path, dirty: s.dirty, types: s.script().paragraphs.map(p => p.type) };
      s.edit(() => s.doc.insertText(s.script().paragraphs[1]!.id, 0, "Outside. "));
      return result;
    })).toEqual({ path: null, dirty: true, types: ["sceneHeading", "action", "character", "dialogue"] });
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    }, native);
    await runCommand(page, "file.save");
    await expect(page.evaluate(path => window.desktop!.invoke("files:write", path, "copy"), pdf)).rejects.toThrow(/Save dialog/);
    expect(readFileSync(pdf).equals(original)).toBe(true);
    expect(await page.evaluate(() => window.__app.session.path)).toBe(native);
  } finally { await close(electronApp, page); }
  const again = await launch([native]);
  try {
    await expect(again.page.locator(".editor-pm")).toContainText("Outside. A horn sounds.");
    expect(await again.page.evaluate(() => window.__app.session.script().titlePage)).toContainEqual({ key: "Author", values: ["Ana Bell"] });
  } finally { await close(again.electronApp, again.page); }
});

test("File > Open explains scanned and damaged PDFs and Cancel leaves the draft untouched", async () => {
  const { electronApp, page, userData } = await launch();
  const path = join(userData, "Scan.pdf");
  const draft = await page.evaluate(() => window.__app.session.id);
  try {
    await openNext(electronApp, path);
    for (const [bytes, expected] of [[await makePdf(true), /OCR/], [Buffer.from("%PDF-1.7\nbroken"), /damaged/], [await makePdf(), null]] as const) {
      writeFileSync(path, bytes);
      await runCommand(page, "file.open");
      if (expected) {
        await expect(page.locator(".pdf-import")).toContainText(expected);
        await expect(page.getByRole("button", { name: "Open editable copy" })).toBeDisabled();
      } else await expect(page.getByRole("button", { name: "Open editable copy" })).toBeEnabled();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      expect(await page.evaluate(() => [window.__app.session.id, window.__app.session.pristine])).toEqual([draft, true]);
    }
  } finally { await close(electronApp, page); }
});

test("opening a PDF beside a dirty script leaves its unsaved text in the original window", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    const path = join(userData, "Harbor.pdf");
    writeFileSync(path, await makePdf());
    await page.locator(".editor-pm").focus();
    await page.keyboard.type("INT. DEPOT - NIGHT");
    await openNext(electronApp, path);
    const next = electronApp.waitForEvent("window");
    await runCommand(page, "file.open");
    const copy = await next;
    await copy.getByRole("button", { name: "Open editable copy" }).click();
    await expect(copy.locator(".editor-pm")).toContainText("Wait for me.");
    await expect(page.locator(".editor-pm")).toContainText("INT. DEPOT - NIGHT");
    expect(await page.evaluate(() => window.__app.session.dirty)).toBe(true);
    await copy.evaluate(() => { window.__app.session.dirty = false; });
  } finally { await close(electronApp, page); }
});

test("File > Open previews each Celtx script and saves the selected one without write access to the project", async () => {
  const { electronApp, page, userData } = await launch();
  const source = join(userData, "Boat.celtx"), saved = join(userData, "Second.screenplay");
  try {
    const archive = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await archive.add("script-a.html", new TextReader('<title>First</title><p class="sceneheading">INT. HALL - DAY</p>'));
    await archive.add("script-b.html", new TextReader('<title>Second</title><p class="sceneheading">EXT. RIVER - DAY</p>' +
      '<p class="action">A boat drifts.<span class="note" text="Check tide"></span></p>'));
    await archive.add("script-c.html", new TextReader('<p class="action"><br></p>'));
    const original = Buffer.from(await archive.close());
    writeFileSync(source, original);
    await openNext(electronApp, source);
    await runCommand(page, "file.open");
    const preview = page.getByRole("region", { name: "Screenplay preview" });
    await expect(preview).toContainText("INT. HALL");
    await page.getByRole("combobox", { name: "Script", exact: true }).selectOption("1");
    await expect(preview).toContainText("A boat drifts.");
    await expect(preview).toContainText("[Check tide]");
    await expect(page.locator(".pdf-import")).toContainText("1 scene · 1 note");
    await expect(page.locator(".pdf-import")).toContainText("1 of the 3 scripts");
    await page.getByRole("button", { name: "Open editable copy" }).click();
    await expect(page.locator(".editor-pm")).toContainText("EXT. RIVER");
    await expect(page.locator(".editor-pm")).not.toContainText("INT. HALL");
    expect(await page.evaluate(() => {
      const s = window.__app.session;
      return [s.path, s.dirty, s.name, s.format, s.script().paragraphs[1]?.runs.at(-1)?.note];
    })).toEqual([null, true, "Second", "screenplay", true]);
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
    }, saved);
    await runCommand(page, "file.save");
    await expect(page.evaluate(path => window.desktop!.invoke("files:write", path, "copy"), source)).rejects.toThrow(/Save dialog/);
    expect(readFileSync(source)).toEqual(original);
    expect(await page.evaluate(() => window.__app.session.path)).toBe(saved);
  } finally { await close(electronApp, page); }
});

test("a damaged import leaves the draft alone, and importing beside unsaved text opens a separate copy", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    const path = join(userData, "Night.fadein");
    writeFileSync(path, "broken");
    await openNext(electronApp, path);
    await runCommand(page, "file.importEditor");
    await expect(page.locator(".pdf-import [role=alert]")).toContainText("damaged");
    await expect(page.getByRole("button", { name: "Open editable copy" })).toBeDisabled();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await page.evaluate(() => window.__app.session.pristine)).toBe(true);
    await page.locator(".editor-pm").focus();
    await page.keyboard.type("INT. DEPOT - NIGHT");
    const archive = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
    await archive.add("document.xml", new TextReader('<document><paragraphs><para><style basestyle="Action"/>' +
      '<text revision="1">Clouds gather.</text></para></paragraphs></document>'));
    writeFileSync(path, await archive.close());
    const next = electronApp.waitForEvent("window");
    await runCommand(page, "file.importEditor");
    const copy = await next;
    await expect(copy.locator(".pdf-import")).toContainText("1 revision set");
    await expect(copy.getByRole("button", { name: "Open editable copy" })).toBeFocused();
    await copy.getByRole("button", { name: "Open editable copy" }).click();
    await expect(copy.locator(".editor-pm")).toContainText("Clouds gather.");
    await expect(page.locator(".editor-pm")).toContainText("INT. DEPOT - NIGHT");
    expect(await page.evaluate(() => window.__app.session.dirty)).toBe(true);
    await copy.evaluate(() => { window.__app.session.dirty = false; });
  } finally { await close(electronApp, page); }
});

test("an alternate imported from Final Draft swaps into the script and ordinary Save keeps both takes", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "cold-open-dialogue-")), "Gate.fdx");
  writeFileSync(path, '<FinalDraft DocumentType="Script" Version="5"><Content>' +
    '<Paragraph Type="Character"><Text>AVA</Text></Paragraph>' +
    '<Paragraph Type="Dialogue"><Text>Save a seat.</Text><Alts Current="1"><AltId>1</AltId></Alts></Paragraph>' +
    '</Content><AltCollection><Alt Id="1"><Paragraph><Text>Wait for me.</Text></Paragraph></Alt></AltCollection></FinalDraft>');
  const { electronApp, page } = await launch([path]);
  try {
    await expect(page.locator(".editor-pm")).toContainText("Save a seat.");
    await runCommand(page, "rewrite.alternatives");
    await expect(page.getByRole("button", { name: "Alternates 1" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".note-item")).toContainText("AVA");
    await expect(page.locator(".note-item")).toContainText("Wait for me.");
    await electronApp.evaluate(() => { (globalThis as { e2eMessageBox?: () => number }).e2eMessageBox = () => 0; });
    await page.getByRole("button", { name: "Swap in…" }).click();
    await expect(page.locator(".editor-pm")).toContainText("Wait for me.");
    await runCommand(page, "file.save");
    const xml = readFileSync(path, "utf8");
    expect(xml).toMatch(/Wait for me\.[\s\S]+<Alts Current="0">[\s\S]+<AltCollection>[\s\S]+Save a seat\./);
    expect(await page.evaluate(() => window.__app.session.dirty)).toBe(false);
  } finally { await close(electronApp, page); }
});
