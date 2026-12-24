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

test("the changes are still marked after a look at the outline and the cards", async () => {
  await select("action", 0, 3);
  await page.keyboard.type("Blue");
  const marks = page.locator(".editor-pm .tracked-add"), status = page.getByRole("button", { name: "Tracking on · 1 change" });
  await expect(marks.first()).toBeVisible();
  for (const view of ["outline", "cards"] as const) {
    await page.evaluate(v => window.__app.setView(v), view);
    await expect(page.locator(".editor-pm")).toHaveCount(0);
    await expect(status).toBeVisible();
    await page.evaluate(() => window.__app.setView("script"));
    await expect(marks.first()).toBeVisible();
    await expect(status).toBeVisible();
  }
});

test("Reject All needs confirmation, Undo restores both proposals, and Accept All keeps the edits", async () => {
  const panel = page.locator(".track-review"), editor = page.locator(".editor-pm");
  await select("action", 0, 0);
  await page.keyboard.type("Two ");
  await select("speech", 0, 0);
  await page.keyboard.type("Hey! ");
  const rejectAll = panel.getByRole("button", { name: "Reject all…" });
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
  await panel.getByRole("button", { name: "Accept all…" }).click();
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

test("restoring a whole draft from Draft History brings its proposal back to be rejected, and Undo leaves the later draft", async () => {
  const panel = page.locator(".track-review"), editor = page.locator(".editor-pm");
  const history = page.getByRole("dialog", { name: "Draft history" });
  await select("action", 4, 4);
  await page.keyboard.type("harbor ");
  await runCommand(page, "history.open");
  await page.getByRole("textbox", { name: "Version name" }).fill("With a proposal");
  await page.getByRole("button", { name: "Save version" }).click();
  await expect(page.locator(".history-row")).toHaveCount(1);
  await history.getByRole("button", { name: "Close" }).click();
  await panel.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(panel).toContainText("No changes to review");
  await runCommand(page, "history.open");
  await electronApp.evaluate(() => { (globalThis as { e2eMessageBox?: () => number }).e2eMessageBox = () => 0; });
  await page.getByRole("button", { name: "Restore…" }).click();
  await expect(page.getByText("Draft restored.")).toBeVisible();
  await history.getByRole("button", { name: "Close" }).click();
  await expect(panel).toContainText("1 of 1");
  await expect(panel.locator("ins")).toHaveText("harbor ");
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(panel).toContainText("No changes to review");
  await expect(editor).toContainText("Red lights blink.");
  await runCommand(page, "editor.undo");
  await expect(panel).toContainText("1 of 1");
  await runCommand(page, "editor.undo");
  await expect(panel).toContainText("No changes to review");
  await expect(editor).toContainText("Red harbor lights blink.");
});

test("a scene moved in the outline is one change, and rejecting it moves the scene back with its later edits", async () => {
  const track = page.getByRole("checkbox", { name: "Track changes", exact: true }), panel = page.locator(".track-review");
  await track.uncheck();
  await page.evaluate(() => {
    const s = window.__app.session;
    s.edit(() => s.doc.load({ titlePage: [], paragraphs: ["PIER", "FERRY", "MARKET"].flatMap((place, i) => [
      { id: "h" + i, type: "sceneHeading" as const, sceneId: "s" + i, runs: [{ text: `EXT. ${place} - NIGHT` }] },
      { id: "a" + i, type: "action" as const, runs: [{ text: "Red lights blink." }] },
    ]) }));
    s.undo.clear();
    window.__app.setView("outline");
  });
  await track.check();
  const order = () => page.evaluate(() => window.__app.session.doc.paragraphs().map(p => p.id).join(" "));
  await page.locator('.outline-scene[data-scene-id="s2"] .outline-heading').focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(order).toBe("h0 a0 h2 a2 h1 a1");
  await expect(panel).toContainText("1 of 1");
  await expect(panel.locator(".track-moved")).toHaveText("EXT. MARKET - NIGHT");
  await expect(panel).toContainText("Was after EXT. FERRY - NIGHT");
  await page.evaluate(() => window.__app.setView("script"));
  await expect(page.locator(".editor-pm .tracked-move")).toHaveText("EXT. MARKET - NIGHT");
  await select("a2", 0, 3);
  await page.keyboard.type("Blue");
  await expect(panel).toContainText("1 of 2");
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect.poll(order).toBe("h0 a0 h1 a1 h2 a2");
  await expect(page.locator(".editor-pm")).toContainText("Blue lights blink.");
  await expect(panel.locator("del")).toHaveText("Red");
  await runCommand(page, "editor.undo");
  await expect(panel).toContainText("2 of 2");
  await expect.poll(order).toBe("h0 a0 h2 a2 h1 a1");
});

test("restoring one scene from Draft History tracks only the words that differ", async () => {
  const panel = page.locator(".track-review"), editor = page.locator(".editor-pm");
  const history = page.getByRole("dialog", { name: "Draft history" });
  await runCommand(page, "history.open");
  await page.getByRole("textbox", { name: "Version name" }).fill("Red lights");
  await page.getByRole("button", { name: "Save version" }).click();
  await expect(page.locator(".history-row")).toHaveCount(1);
  await history.getByRole("button", { name: "Close" }).click();
  await select("action", 0, 3);
  await page.keyboard.type("Amber");
  await panel.getByRole("button", { name: "Accept", exact: true }).click();
  await runCommand(page, "history.open");
  await electronApp.evaluate(() => { (globalThis as { e2eMessageBox?: () => number }).e2eMessageBox = () => 0; });
  await page.getByLabel("Version restore scope").selectOption({ label: "EXT. CITY PIER - NIGHT" });
  await page.getByRole("button", { name: "Restore…" }).click();
  await expect(page.getByText("Scene restored.")).toBeVisible();
  await history.getByRole("button", { name: "Close" }).click();
  await expect(editor).toContainText("Red lights blink.");
  await expect(panel).toContainText("1 of 1");
  await expect(panel.locator("del")).toHaveText("Amber");
  await expect(panel.locator("ins")).toHaveText("Red");
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(editor).toContainText("Amber lights blink.");
});
