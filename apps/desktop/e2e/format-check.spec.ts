import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { close, launch, openSettings, runCommand } from "./helpers.ts";
import type { App } from "../src/renderer/core/app.ts";

declare global {
  interface Window { __app: App }
}

async function draft(page: Page) {
  await page.evaluate(() => {
    const s = window.__app.session;
    s.edit(() => s.doc.load({ titlePage: [], paragraphs: [
      { id: "h", type: "sceneHeading", sceneId: "one", runs: [{ text: "INT. HALL - DAY" }] },
      { id: "a", type: "action", runs: [{ text: "She opens the the door." }] },
      { id: "h2", type: "sceneHeading", sceneId: "two", startsNewPage: true, runs: [{ text: "EXT PIER - DAY" }] },
      { id: "c", type: "character", runs: [{ text: "MARA" }] },
    ] }));
    s.undo.clear();
  });
}

interface Prompt { message: string; buttons: string[]; detail: string }
type Questions = { prompts: Prompt[]; e2eMessageBox: (q: Prompt) => number };
async function answer(app: ElectronApplication, response: number, filePath: string) {
  await app.evaluate(({ dialog }, options) => {
    const g = globalThis as unknown as Questions;
    g.prompts = [];
    g.e2eMessageBox = (q) => { g.prompts.push(q); return options.response; };
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: options.filePath });
  }, { response, filePath });
}
const questions = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as Questions).prompts);

test("Review in Script opens the first format issue and respects accepted fixes and ignored cues on the next PDF", async () => {
  const { electronApp, page, userData } = await launch();
  const pdf = join(userData, "Pier.pdf");
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(900, 700));
    await draft(page);
    await answer(electronApp, 1, pdf);
    await runCommand(page, "print.print");
    await page.getByRole("button", { name: "Export PDF…" }).click();
    await expect(page.locator(".proofread-item")).toHaveCount(2);
    await expect(page.locator(".proofread-item.on")).toContainText("EXT.");
    await expect(page.locator(".print-preview")).toHaveCount(0);
    expect(await page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe("h2");
    expect(existsSync(pdf)).toBe(false);
    const [question] = await questions(electronApp);
    expect(question?.message).toContain("2 formatting issues");
    expect(question?.detail).toContain("“MARA”: This character cue has no dialogue");
    expect(await page.evaluate(() => window.__app.session.undo.canUndo())).toBe(false);
    await page.getByRole("button", { name: "Accept: EXT." }).click();
    await expect(page.locator('.editor-p[data-id="h2"]')).toContainText("EXT. PIER");
    await page.getByRole("button", { name: "Ignore", exact: true }).click();
    await expect(page.locator(".proofread-list")).toContainText("No formatting issues");
    await runCommand(page, "print.exportPdf");
    expect(readFileSync(pdf).subarray(0, 4).toString()).toBe("%PDF");
    expect(await questions(electronApp)).toHaveLength(1);
    await page.getByRole("button", { name: "All suggestions" }).click();
    await expect(page.locator(".proofread-list")).toContainText("Repeated words");
  } finally { await close(electronApp, page); }
});

test("Cancel leaves the preview open, Print Anyway prints and Save skips format checks", async () => {
  const { electronApp, page, userData } = await launch();
  const native = join(userData, "Pier.screenplay");
  try {
    await draft(page);
    await answer(electronApp, 2, native);
    await runCommand(page, "file.save");
    expect(existsSync(native)).toBe(true);
    expect(await questions(electronApp)).toHaveLength(0);
    await runCommand(page, "print.print");
    const print = page.getByRole("button", { name: "Print…" });
    await print.click();
    await expect(print).toBeEnabled();
    expect((await questions(electronApp))[0]?.buttons).toEqual(["Print Anyway", "Review in Script", "Cancel"]);
    await answer(electronApp, 0, native);
    await print.click();
    await expect(page.locator(".toast").last()).toContainText("Rendered 2 pages");
    // Asked once: the same lines print again without the question.
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 15000 });
    await print.click();
    await expect(page.locator(".toast").last()).toContainText("Rendered 2 pages");
    expect(await questions(electronApp)).toHaveLength(1);
    await page.keyboard.press("Escape");
    await openSettings(page, "printing");
    await page.getByLabel("Check script format before printing or exporting").uncheck();
    await page.keyboard.press("Escape");
    const fdx = join(userData, "Pier.fdx");
    await answer(electronApp, 2, fdx);
    await runCommand(page, "file.exportFdx");
    expect(readFileSync(fdx, "utf8")).toContain("EXT PIER");
    expect(await questions(electronApp)).toHaveLength(0);
    await page.evaluate(() => window.__app.setView("cards"));
    await runCommand(page, "proofread.format");
    await expect(page.locator(".proofread-item")).toHaveCount(2);
    await expect.poll(() => page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe("h2");
  } finally { await close(electronApp, page); }
});

test("sides and revised pages check only the included text, with the rest of each speech as context", async () => {
  const { electronApp, page, userData } = await launch();
  const fdx = join(userData, "Hall.fdx");
  try {
    await draft(page);
    await answer(electronApp, 2, fdx);
    await runCommand(page, "reports.sides");
    await page.getByRole("checkbox", { name: /^Scene 1,/ }).check();
    await page.getByRole("button", { name: "Export…", exact: true }).click();
    await expect.poll(() => existsSync(fdx)).toBe(true);
    expect(readFileSync(fdx, "utf8")).not.toContain("PIER");
    // The file can exist while the sides dialog still has focus and the editor is inert.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toBeFocused();
    await runCommand(page, "revisions.mode");
    await page.evaluate(() => window.__app.editor!.setSelection({ paragraphId: "a", offset: 0 }));
    await page.keyboard.type("Inside. ");
    await expect(page.locator('.editor-p[data-id="a"]')).toContainText("Inside. She opens");
    await runCommand(page, "print.print");
    await page.getByLabel("Revised pages only").check();
    await page.getByRole("button", { name: "Print…" }).click();
    await expect(page.locator(".toast").last()).toContainText("Rendered 1 page");
    expect(await questions(electronApp)).toHaveLength(0);
    await page.keyboard.press("Escape");
    await runCommand(page, "delivery.sides");
    await page.locator(".delivery-scene-list input").last().check();
    await page.getByRole("button", { name: "Export PDF…" }).click();
    await expect.poll(() => questions(electronApp)).toHaveLength(1);
    expect((await questions(electronApp))[0]?.message).toContain("2 formatting issues");
    await expect(page.locator(".delivery-scene-list input").last()).toBeChecked();
  } finally { await close(electronApp, page); }
});

test("exchange exports ask before writing and a change during the question invalidates the answer", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    await draft(page);
    for (const [command, extension, count] of [["file.exportFdx", "fdx", 2], ["file.exportFountain", "fountain", 2], ["file.exportSex", "sex", 1]] as const) {
      const path = join(userData, "Pier." + extension);
      await answer(electronApp, 2, path);
      await runCommand(page, command);
      const [question] = await questions(electronApp);
      expect(question?.message).toContain(count === 1 ? "one formatting issue" : "2 formatting issues");
      expect(existsSync(path)).toBe(false);
    }
    const path = join(userData, "Changed.fdx");
    await answer(electronApp, 0, path);
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("shell:message-box");
      ipcMain.handle("shell:message-box", async event => {
        await event.sender.executeJavaScript('window.__app.session.doc.insertText("h2", 3, ".")');
        return { response: 0 };
      });
    });
    await runCommand(page, "file.exportFdx");
    await expect(page.locator(".toast").last()).toContainText("draft changed");
    expect(existsSync(path)).toBe(false);
  } finally { await close(electronApp, page); }
});
