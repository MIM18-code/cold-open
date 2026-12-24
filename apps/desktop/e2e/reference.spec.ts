// Reference script: a second script open read-only in the right panel, to read and copy from. Screenshots, when
// SCREENPLAY_REFERENCE_SHOTS names a folder, show the panel beside the Night Ferry sample in light and dark.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { close, launch, runCommand } from "./helpers.ts";

const SAMPLE = fileURLToPath(new URL("../../../docs/guide/sample/", import.meta.url));
const SHOTS = process.env.SCREENPLAY_REFERENCE_SHOTS;

function copySamples(): { main: string; reference: string } {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-reference-"));
  const main = join(dir, "Night-Ferry.fountain"), reference = join(dir, "Night-Ferry-tagged.fdx");
  copyFileSync(join(SAMPLE, "Night-Ferry.fountain"), main);
  copyFileSync(join(SAMPLE, "Night-Ferry-tagged.fdx"), reference);
  return { main, reference };
}

async function chooseNext(electronApp: ElectronApplication, path: string): Promise<void> {
  await electronApp.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as unknown as typeof dialog.showOpenDialog;
  }, path);
}

const rows = (page: Page) => page.evaluate(() =>
  (window as any).__app.session.script().paragraphs.map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")]));

const invoke = (page: Page, channel: string, ...args: unknown[]) =>
  page.evaluate(([c, a]) => (window as any).desktop.invoke(c, ...(a as unknown[])).then(() => "ok", (error: Error) => String(error.message ?? error)), [channel, args] as const);

test("a reference FDX opens read-only beside the script, jumps to a scene, and copies a speech that pastes with its element types", async () => {
  const { main, reference } = copySamples();
  const before = readFileSync(reference), modified = statSync(reference).mtimeMs;
  const { electronApp, page } = await launch();
  try {
    await chooseNext(electronApp, main);
    await runCommand(page, "file.open");
    await expect(page.locator(".titlebar-name")).toHaveText("Night-Ferry");

    await chooseNext(electronApp, reference);
    await runCommand(page, "reference.open");
    const panel = page.locator(".reference");
    await expect(panel.locator(".reference-file strong")).toHaveText("Night-Ferry-tagged.fdx");
    await expect(panel.locator(".reference-badge")).toHaveText("Read-only");
    // The main script is still the open document; the reference is not a session and joins nothing.
    expect(await page.evaluate(() => (window as any).__app.session.path)).toBe(main);
    // The dialog read the file without granting the page any access to it.
    expect(await invoke(page, "files:read", reference)).toMatch(/not opened through the app/);
    expect(await invoke(page, "files:write", reference, new Uint8Array([1]))).toMatch(/Save dialog/);

    // Formatted like a page: Courier, and dialogue indented past action.
    const indents = await page.evaluate(() => {
      const left = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().left;
      return { action: left(".reference-t-action"), character: left(".reference-t-character"), dialogue: left(".reference-t-dialogue"),
        font: getComputedStyle(document.querySelector(".reference-text")!).fontFamily };
    });
    expect(indents.dialogue).toBeGreaterThan(indents.action + 20);
    expect(indents.character).toBeGreaterThan(indents.dialogue + 20);
    expect(indents.font).toMatch(/Courier/);

    // Jump to scene 4, where Captain Vega talks on the radio.
    const jump = panel.getByLabel("Jump to scene");
    await expect(jump.locator("option")).toHaveCount(6);
    await jump.selectOption({ label: "4. INT. FERRY - PASSENGER CABIN - NIGHT" });
    const heading = panel.locator(".reference-t-sceneHeading", { hasText: "PASSENGER CABIN" });
    await expect.poll(() => page.evaluate(() => {
      const scroll = document.querySelector(".reference-scroll")!.getBoundingClientRect();
      const h = [...document.querySelectorAll(".reference-t-sceneHeading")].find((e) => e.textContent!.includes("PASSENGER CABIN"))!.getBoundingClientRect();
      return Math.round(h.top - scroll.top);
    })).toBeLessThan(12);
    await expect(heading).toBeInViewport();

    // Select the speech from the cue to the end of the line, as a drag would, and copy it.
    const copied = await page.evaluate(() => {
      const paragraphs = [...document.querySelectorAll<HTMLElement>(".reference-p")];
      const cue = paragraphs.find((p) => p.textContent === "CAPTAIN VEGA")!;
      const line = paragraphs.find((p) => p.textContent === "Engine room, talk to me.")!;
      const range = document.createRange();
      range.setStart(cue.firstChild!.firstChild ?? cue.firstChild!, 0);
      range.setEnd(line, line.childNodes.length);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data });
      document.querySelector(".reference-page")!.dispatchEvent(event);
      (window as any).__referenceClipboard = data;
      return { cancelled: event.defaultPrevented, text: data.getData("text/plain"), json: data.getData("application/x-screenplay+json") };
    });
    expect(copied.cancelled).toBe(true);
    expect(copied.text).toBe("CAPTAIN VEGA\n(into radio)\nEngine room, talk to me.\n");
    expect(JSON.parse(copied.json).paragraphs.map((p: any) => p.type)).toEqual(["character", "parenthetical", "dialogue"]);

    // Paste at the end of the main script.
    const count = (await rows(page)).length;
    await page.evaluate(() => {
      const app = (window as any).__app;
      const last = app.session.script().paragraphs.at(-1);
      const end = { paragraphId: last.id, offset: last.runs.map((r: any) => r.text).join("").length };
      app.editor.focus();
      app.editor.setSelection(end, end);
      document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("paste", {
        bubbles: true, cancelable: true, clipboardData: (window as any).__referenceClipboard,
      }));
    });
    await expect.poll(async () => (await rows(page)).slice(count)).toEqual([
      ["character", "CAPTAIN VEGA"],
      ["parenthetical", "(into radio)"],
      ["dialogue", "Engine room, talk to me."],
    ]);

    // Saving the main script and closing the panel leave the reference file exactly as it was.
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await panel.getByRole("button", { name: "Close" }).click();
    await expect(page.locator(".reference")).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__app.ui.rightPanel)).toBeNull();
    expect(readFileSync(reference).equals(before)).toBe(true);
    expect(statSync(reference).mtimeMs).toBe(modified);
    expect(readFileSync(main, "utf8")).toContain("Engine room, talk to me.");
  } finally {
    await close(electronApp, page);
  }
});

test("a script dropped on the panel opens there; other files are refused and the main script stays open", async () => {
  const { main } = copySamples();
  const { electronApp, page } = await launch();
  try {
    await chooseNext(electronApp, main);
    await runCommand(page, "file.open");
    await expect(page.locator(".titlebar-name")).toHaveText("Night-Ferry");
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));
    await expect(page.getByRole("button", { name: "Open reference script…" })).toBeVisible();

    const drop = (name: string, text: string) => page.evaluate(([n, t]) => {
      const data = new DataTransfer();
      data.items.add(new File([t!], n!, { type: "text/plain" }));
      const target = document.querySelector(".reference")!;
      target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data }));
      const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    }, [name, text]);

    expect(await drop("poster.pdf", "%PDF-1.4")).toBe(true);
    await expect(page.locator(".reference-error")).toHaveText(/poster\.pdf isn't a script/);

    expect(await drop("Pier.fountain", "EXT. PIER - DAY\n\nWaves.\n\nNELL\nCold.\n")).toBe(true);
    await expect(page.locator(".reference-file strong")).toHaveText("Pier.fountain");
    await expect(page.locator(".reference-t-dialogue")).toHaveText("Cold.");
    expect(await page.evaluate(() => (window as any).__app.session.path)).toBe(main);

    // Choose another replaces it; File > Close Reference Script releases it.
    await chooseNext(electronApp, join(SAMPLE, "Night-Ferry-tagged.fdx"));
    await page.getByRole("button", { name: "Choose another…" }).click();
    await expect(page.locator(".reference-file strong")).toHaveText("Night-Ferry-tagged.fdx");
    await runCommand(page, "reference.close");
    expect(await page.evaluate(() => (window as any).__app.ui.rightPanel)).toBeNull();
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));
    await expect(page.getByRole("button", { name: "Open reference script…" })).toBeVisible();
  } finally {
    await close(electronApp, page);
  }
});

/** Select from one reference paragraph's start to another point, as a drag or triple click would. */
const selectReference = (page: Page, fromText: string, to: "next-start" | "end", toText = fromText) => page.evaluate(([a, mode, b]) => {
  const paragraphs = [...document.querySelectorAll<HTMLElement>(".reference-p")];
  const first = paragraphs.find((p) => p.textContent === a)!;
  const last = paragraphs.find((p) => p.textContent === b)!;
  const range = document.createRange();
  range.setStart(first, 0);
  if (mode === "next-start") range.setEnd(paragraphs[paragraphs.indexOf(last) + 1]!, 0);
  else range.setEnd(last, last.childNodes.length);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}, [fromText, to, toText] as const);

/** Fire a copy at `selector`; what the clipboard got and whether a handler took the event. */
const copyAt = (page: Page, selector: string) => page.evaluate((target) => {
  const data = new DataTransfer();
  const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data });
  document.querySelector(target)!.dispatchEvent(event);
  (window as any).__referenceClipboard = data;
  return { taken: event.defaultPrevented, json: data.getData("application/x-screenplay+json") };
}, selector);

test("copies the panel doesn't own are left alone, a whole heading pastes as a heading, and Close beats a slow load", async () => {
  const { main, reference } = copySamples();
  const { electronApp, page } = await launch();
  try {
    await chooseNext(electronApp, main);
    await runCommand(page, "file.open");
    await expect(page.locator(".titlebar-name")).toHaveText("Night-Ferry");

    // Open Reference Script leaves Focus Mode, which hides the panels, as other panel commands do.
    await page.evaluate(() => (window as any).__app.setFocusMode(true));
    await chooseNext(electronApp, reference);
    await runCommand(page, "reference.open");
    await expect(page.locator(".reference-file strong")).toHaveText("Night-Ferry-tagged.fdx");
    expect(await page.evaluate(() => !!(window as any).__app.ui.focusMode)).toBe(false);
    await expect(page.locator(".reference-page")).toBeVisible();

    // A triple-clicked heading pastes as a scene heading in an empty paragraph.
    await selectReference(page, "EXT. ISLAND DOCK - DAWN", "next-start");
    const whole = await copyAt(page, ".reference-page");
    expect(whole.taken).toBe(true);
    expect(JSON.parse(whole.json)).toMatchObject({ whole: true, paragraphs: [{ type: "sceneHeading" }] });
    const count = (await rows(page)).length;
    await page.evaluate(() => {
      const app = (window as any).__app;
      const last = app.session.script().paragraphs.at(-1);
      app.session.edit(() => app.session.doc.insertParagraphsAt({ paragraphId: last.id, offset: last.runs.map((r: any) => r.text).join("").length }, [{ id: "", type: "action", runs: [] }]));
      const empty = app.session.script().paragraphs.at(-1);
      app.editor.focus();
      app.editor.setSelection({ paragraphId: empty.id, offset: 0 }, { paragraphId: empty.id, offset: 0 });
      document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: (window as any).__referenceClipboard }));
    });
    await expect.poll(async () => (await rows(page)).slice(count)).toEqual([["sceneHeading", "EXT. ISLAND DOCK - DAWN"]]);

    // A selection running from the reference into the script is not the panel's to copy.
    await page.evaluate(() => {
      const start = document.querySelector(".reference-p")!;
      const end = document.querySelector(".editor-pm .editor-p")!;
      const range = document.createRange();
      range.setStart(start, 0);
      range.setEnd(end, end.childNodes.length);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    expect((await copyAt(page, ".reference-page")).taken).toBe(false);
    // A copy in a text field while a reference selection is still there is the field's.
    await selectReference(page, "DANA", "end", "Twelve minutes. Plenty of time.");
    const field = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(".sidepanel-left input")!;
      input.value = "harbor";
      const data = new DataTransfer();
      const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data });
      input.dispatchEvent(event);
      return { taken: event.defaultPrevented, types: [...data.types] };
    });
    expect(field).toEqual({ taken: false, types: [] });

    // Jumping to the short last scene keeps it in the menu, though the text can't scroll its heading to the top.
    const jump = page.getByLabel("Jump to scene");
    await jump.selectOption({ label: "6. EXT. ISLAND DOCK - DAWN" });
    await page.waitForTimeout(300);
    await expect(jump.locator("option:checked")).toHaveText("6. EXT. ISLAND DOCK - DAWN");
    // Scrolling by hand follows the scroll again.
    await page.evaluate(() => { const s = document.querySelector(".reference-scroll")!; s.scrollTop = 0; });
    await expect(jump.locator("option:checked")).toHaveText("1. EXT. HARBOR PARKING LOT - NIGHT");
    await page.evaluate(() => { const s = document.querySelector(".reference-scroll")!; s.scrollTop = s.scrollHeight; });
    await expect(jump.locator("option:checked")).toHaveText("6. EXT. ISLAND DOCK - DAWN");

    // A dropped file still being read when Close is chosen never comes back.
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function (this: Blob) {
        Blob.prototype.arrayBuffer = read;
        return new Promise((resolve) => setTimeout(() => resolve(read.call(this)), 400));
      };
      const data = new DataTransfer();
      data.items.add(new File(["EXT. PIER - DAY\n\nWaves.\n"], "Slow.fountain"));
      document.querySelector(".reference")!.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    await runCommand(page, "reference.close");
    await page.waitForTimeout(700);
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));
    await expect(page.getByRole("button", { name: "Open reference script…" })).toBeVisible();
    await expect(page.locator(".reference-file")).toHaveCount(0);
  } finally {
    await close(electronApp, page);
  }
});

test("a jumped-to scene survives switching panels, and a first open can be cancelled while it reads", async () => {
  const { main, reference } = copySamples();
  const { electronApp, page } = await launch();
  try {
    await chooseNext(electronApp, main);
    await runCommand(page, "file.open");
    await expect(page.locator(".titlebar-name")).toHaveText("Night-Ferry");
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));

    // A drop still being read shows that it is opening, with Cancel; Close Reference Script works meanwhile.
    const slowDrop = () => page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function (this: Blob) {
        Blob.prototype.arrayBuffer = read;
        return new Promise((resolve) => setTimeout(() => resolve(read.call(this)), 600));
      };
      const data = new DataTransfer();
      data.items.add(new File(["EXT. PIER - DAY\n\nWaves.\n"], "Slow.fountain"));
      document.querySelector(".reference")!.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    const closeEnabled = () => page.evaluate(() => {
      const a = (window as any).__app;
      const command = a.commands.find((c: any) => c.id === "reference.close");
      return command.enabled(a);
    });
    expect(await closeEnabled()).toBe(false);
    await slowDrop();
    await expect(page.locator(".reference-loading")).toContainText("Opening Slow.fountain…");
    expect(await closeEnabled()).toBe(true);
    await page.locator(".reference-loading").getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Open reference script…" })).toBeVisible();
    await page.waitForTimeout(900);
    await expect(page.locator(".reference-file")).toHaveCount(0);
    expect(await closeEnabled()).toBe(false);

    // Jump to the short last scene, show another panel, make the window shorter, come back: the menu still shows
    // it. The text is no longer scrolled to the bottom then, so only the kept jump says which scene it is.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 900));
    await chooseNext(electronApp, reference);
    await page.getByRole("button", { name: "Open reference script…" }).click();
    await expect(page.locator(".reference-file strong")).toHaveText("Night-Ferry-tagged.fdx");
    const jump = page.getByLabel("Jump to scene");
    await jump.selectOption({ label: "6. EXT. ISLAND DOCK - DAWN" });
    await page.waitForTimeout(200);
    await page.evaluate(() => (window as any).__app.togglePanel("proofread", true));
    await expect(page.locator(".reference")).toHaveCount(0);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 620));
    await page.waitForTimeout(200);
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => {
      const s = document.querySelector(".reference-scroll")!;
      return s.scrollTop + s.clientHeight < s.scrollHeight - 2;
    })).toBe(true);
    await expect(page.getByLabel("Jump to scene").locator("option:checked")).toHaveText("6. EXT. ISLAND DOCK - DAWN");
  } finally {
    await close(electronApp, page);
  }
});

test("the open dialog refuses a reference file over 50 MB before reading it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-reference-"));
  const huge = join(dir, "Huge.fountain");
  writeFileSync(huge, "");
  truncateSync(huge, 50 * 1024 * 1024 + 1);
  const { electronApp, page } = await launch();
  try {
    await chooseNext(electronApp, huge);
    await runCommand(page, "reference.open");
    await expect(page.locator(".reference-error")).toHaveText("Huge.fountain is larger than 50 MB, too large to be a script.");
    await expect(page.locator(".reference-file")).toHaveCount(0);
  } finally {
    await close(electronApp, page);
  }
});

test("screenshots of the reference panel beside the script", async () => {
  test.skip(!SHOTS, "set SCREENPLAY_REFERENCE_SHOTS to a folder");
  mkdirSync(SHOTS!, { recursive: true });
  const { main, reference } = copySamples();
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900));
    await chooseNext(electronApp, main);
    await runCommand(page, "file.open");
    await expect(page.locator(".titlebar-name")).toHaveText("Night-Ferry");
    await page.evaluate(() => (window as any).__app.togglePanel("reference", true));
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS!, `${theme}-empty.png`) });
    }
    await chooseNext(electronApp, reference);
    await runCommand(page, "reference.open");
    await expect(page.locator(".reference-file strong")).toHaveText("Night-Ferry-tagged.fdx");
    await page.getByLabel("Jump to scene").selectOption({ label: "2. INT. FERRY - ENGINE ROOM - NIGHT" });
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS!, `${theme}-reference.png`) });
    }
    // The panel at its widest.
    await page.evaluate(() => (window as any).__app.setSetting("workspace.rightWidth", 460));
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(SHOTS!, `${theme}-reference-wide.png`) });
    }
  } finally {
    await close(electronApp, page);
  }
});
