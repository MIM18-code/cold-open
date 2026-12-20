import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { join } from "node:path";
import type { App } from "../src/renderer/core/app.ts";
import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

declare global {
  interface Window { __app: App }
}

let electronApp: ElectronApplication, page: Page, userData: string;

test.beforeEach(async () => {
  ({ electronApp, page, userData } = await launch());
  await page.evaluate(() => {
    const s = window.__app.session;
    s.edit(() => s.doc.load({ titlePage: [], paragraphs: [
      { id: "slug", type: "sceneHeading", runs: [{ text: "EXT. CITY PIER - NIGHT" }] },
      { id: "action", type: "action", runs: [{ text: "Red lights blink." }] },
      { id: "cue", type: "character", runs: [{ text: "NORA" }] },
      { id: "speech", type: "dialogue", runs: [{ text: "Are we late?" }] },
    ] }));
    s.undo.clear();
  });
  await runCommand(page, "trackChanges.open");
  await page.getByLabel("Your name for co-writing and changes").fill("Mira");
  await page.getByRole("checkbox", { name: "Track changes", exact: true }).check();
});

test.afterEach(async () => { await close(electronApp, page); });

async function select(id: string, start: number, end: number) {
  await page.evaluate(({ id, start, end }) => {
    const editor = window.__app.editor!;
    editor.focus();
    editor.setSelection({ paragraphId: id, offset: start }, { paragraphId: id, offset: end });
  }, { id, start, end });
}

test("typing, navigation, individual decisions and Undo preserve the writer and the original wording", async () => {
  const panel = page.locator(".track-review");
  const editor = page.locator(".editor-pm");
  await select("action", 0, 3);
  await page.keyboard.type("Blue");
  await expect(panel.locator("strong")).toHaveText("Mira");
  await expect(panel.locator("del")).toHaveText("Red");
  await expect(panel.locator("ins")).toHaveText("Blue");
  await expect(editor).not.toContainText("Red");
  await expect(editor.locator(".tracked-add")).toHaveText(["B", "lue"]);
  await page.getByLabel("Show changes on page").uncheck();
  await expect(editor.locator(".tracked-add")).toHaveCount(0);
  await page.getByLabel("Show changes on page").check();
  await page.getByLabel("Your name for co-writing and changes").fill("Ana");
  await select("speech", 6, 11);
  await page.keyboard.press("Backspace");
  await expect(panel).toContainText("1 of 2");
  await panel.getByRole("button", { name: "Next" }).click();
  await expect(panel.locator("strong")).toHaveText("Ana");
  await expect(panel.locator("del")).toContainText("late");
  expect(await page.evaluate(() => window.__app.editor!.currentParagraphId())).toBe("speech");
  await panel.getByRole("button", { name: "Previous" }).click();
  await panel.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(panel).toContainText("1 of 1");
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(panel).toContainText("No changes to review");
  await expect(editor).toContainText("Are we late?");
  await expect(editor).toContainText("Blue lights blink.");
  await runCommand(page, "editor.undo");
  await expect(panel.locator("strong")).toHaveText("Ana");
  await expect(editor).toContainText("Are we?");
  await runCommand(page, "editor.redo");
  await expect(editor).toContainText("Are we late?");
});

test("Reject All needs confirmation, Undo restores both proposals, and Accept All keeps the edits", async () => {
  const panel = page.locator(".track-review"), editor = page.locator(".editor-pm");
  await select("action", 0, 0);
  await page.keyboard.type("Two ");
  await select("speech", 0, 0);
  await page.keyboard.type("Hey! ");
  const rejectAll = panel.getByRole("button", { name: "Reject All…" });
  await rejectAll.click();
  await expect(panel).toContainText("1 of 2");
  await confirmNextPrompt(electronApp);
  await rejectAll.click();
  await expect(panel).toContainText("No changes to review");
  await expect(editor).not.toContainText("Two ");
  await expect(editor).not.toContainText("Hey!");
  await runCommand(page, "editor.undo");
  await expect(panel).toContainText("1 of 2");
  await confirmNextPrompt(electronApp);
  await panel.getByRole("button", { name: "Accept All…" }).click();
  await expect(panel).toContainText("No changes to review");
  await expect(editor).toContainText("Two Red lights blink.");
  await expect(editor).toContainText("Hey! Are we late?");
});

test("a reopened script can still reject a tracked edit after tracking was turned off", async () => {
  await select("action", 0, 3);
  await page.keyboard.type("Amber");
  await page.getByRole("checkbox", { name: "Track changes", exact: true }).uncheck();
  const native = join(userData, "Pier.screenplay");
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path });
  }, native);
  await runCommand(page, "file.saveAs");
  const again = await launch([native]);
  try {
    await again.page.getByTitle("Review tracked changes").click();
    await expect(again.page.locator(".track-entry")).toContainText("Mira");
    await expect(again.page.getByRole("checkbox", { name: "Track changes", exact: true })).not.toBeChecked();
    await again.page.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(again.page.locator(".editor-pm")).toContainText("Red lights blink.");
    await expect(again.page.getByTitle("Review tracked changes")).toHaveCount(0);
  } finally { await close(again.electronApp, again.page); }
});
