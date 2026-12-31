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

test("Space on Accept goes through the changes and never reaches the tracking checkbox", async () => {
  const panel = page.locator(".track-review");
  await select("action", 0, 0);
  await page.keyboard.type("A");
  await select("speech", 0, 0);
  await page.keyboard.type("B");
  await expect(panel).toContainText("of 2");
  await panel.getByRole("button", { name: "Accept", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(panel).toContainText("1 of 1");
  await page.keyboard.press("Space");
  await expect(panel.getByText("No changes to review")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(panel.getByRole("checkbox", { name: "Track changes", exact: true })).toBeChecked();
});

test("compare tracked edits by writer and edit date between saved versions or against the open script", async () => {
  const history = page.getByRole("dialog", { name: "Draft History" });
  const compare = page.getByRole("dialog", { name: "Compare Drafts" });
  const save = async (name: string) => {
    await runCommand(page, "history.open");
    await history.getByLabel("Version name").fill(name);
    await history.getByRole("button", { name: "Save version" }).click();
    await expect(history.locator(".history-title")).toContainText(name);
    await history.getByRole("button", { name: "Close" }).click();
  };
  await select("action", 0, 3);
  await page.keyboard.type("Blue");
  await save("First pass");
  await page.getByLabel("Your name for co-writing and changes").fill("Ana");
  await select("speech", 0, 0);
  await page.keyboard.type("Wait. ");
  await save("Table read");
  await page.getByLabel("Your name for co-writing and changes").fill("Bo");
  await select("action", 5, 5);
  await page.keyboard.type("harbor ");

  await runCommand(page, "compare.open");
  await compare.getByRole("button", { name: "Draft History…" }).click();
  await history.locator(".history-row", { hasText: "First pass" }).click();
  const saved = history.getByRole("button", { name: "Compare saved versions…" });
  await saved.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: /Table read/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(compare.locator(".compare-files")).toContainText("Table read");
  await expect(compare.locator(".compare-row.side ins")).toHaveText("Wait. ");
  await expect(compare.getByRole("button", { name: "Highlight in script" })).toHaveCount(0);
  await expect(compare.locator('.compare-row[role="button"]')).toHaveCount(0);
  const tracked = compare.getByRole("button", { name: "Tracked edits", exact: true });
  await tracked.click();
  const edits = compare.getByRole("list", { name: "Tracked edits" });
  await expect(edits.locator("strong")).toHaveText(["Ana"]);
  await expect(edits.locator("ins")).toHaveText("Wait. ");
  await expect(edits.getByRole("button", { name: "Go to edit" })).toHaveCount(0);
  await compare.getByRole("checkbox", { name: /Include edits in both drafts/ }).check();
  await expect(edits.locator("strong")).toHaveCount(2);
  const writer = compare.getByRole("combobox", { name: "Writer" });
  await writer.selectOption({ label: "Mira" });
  await expect(edits.locator("ins")).toHaveText("Blue");
  await expect(edits.locator("del")).toHaveText("Red");
  await compare.getByLabel("From", { exact: true }).fill("2999-01-01");
  await expect(compare.getByRole("status")).toHaveText("No matching edits");
  await compare.getByLabel("Through", { exact: true }).fill("2026-01-01");
  await expect(compare.getByRole("status")).toContainText("end date");
  await compare.getByRole("button", { name: "Clear filters" }).click();
  await expect(edits.locator("strong")).toHaveText(["Ana"]);

  await compare.getByRole("button", { name: "Draft History…" }).click();
  await history.locator(".history-row", { hasText: "First pass" }).click();
  await expect(history.locator(".history-title")).toContainText("First pass");
  await history.getByRole("button", { name: "Compare with current" }).click();
  await tracked.click();
  await writer.selectOption({ label: "Bo" });
  await expect(edits.locator("ins")).toHaveText("harbor ");
  await compare.getByRole("button", { name: "Side by side" }).click();
  await expect(compare.locator(".compare-row.side ins")).toHaveCount(2);
  await tracked.click();
  await expect(edits.locator("strong")).toHaveText(["Bo"]);
  await edits.getByRole("button", { name: "Go to edit" }).click();
  await expect(compare).toBeHidden();
  await expect(page.locator(".track-entry strong")).toHaveText("Bo");
  await expect(page.locator(".track-entry ins")).toHaveText("harbor ");
  expect(await page.evaluate(() => window.__app.editor!.currentParagraphId())).toBe("action");
  await expect(page.locator(".editor-pm")).toContainText("Blue harbor lights blink.");
});

test("a replacement inside a proofreading underline follows the open panel", async () => {
  await select("action", 0, 3);
  await page.keyboard.type("Blue");
  await select("speech", 4, 11);
  await page.keyboard.type("are");

  const panel = page.locator(".track-review");
  const overlap = page.locator(".editor-pm .proofread-mark.tracked-add");
  await expect(overlap).toHaveText(["a", "re"]);
  for (const mark of [overlap.first(), overlap.last()]) {
    await expect(panel.locator("ins")).toHaveText("Blue");
    await mark.click();
    await expect(panel.locator("ins")).toHaveText("are");
    await expect(panel.locator("del")).toHaveText("we late");
    await panel.getByRole("button", { name: "Previous" }).click();
  }

  await page.getByTitle("Show proofreading suggestions").click();
  await overlap.first().click();
  await expect(page.locator(".proofread-item.on")).toContainText("appears twice");
});

test("Go to change finds the live position before the panel refreshes", async () => {
  await select("speech", 4, 4);
  await page.keyboard.type("now ");
  await expect(page.locator(".track-entry ins")).toContainText("now");
  const target = await page.evaluate(() => {
    const { session, editor } = window.__app;
    editor!.focus();
    session.edit(() => session.doc.insertText("action", 0, "Someone runs down the pier. "));
    document.querySelector<HTMLButtonElement>(".track-jump")!.click();
    return editor!.getSelection()?.head;
  });
  expect(target).toEqual({ paragraphId: "speech", offset: 4 });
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

test("accepting a long list clears the underlines in batches and Undo brings them back", async () => {
  const panel = page.locator(".track-review"), marks = page.locator(".editor-pm .tracked-add");
  const tracking = panel.getByRole("checkbox", { name: "Track changes", exact: true });
  await tracking.uncheck();
  const count = 500;
  await page.evaluate(count => {
    const s = window.__app.session;
    s.edit(() => s.doc.load({ titlePage: [], paragraphs: Array.from({ length: count }, (_, i) => ({
      id: "p" + i, type: "action", runs: [{ text: "The ferry leaves." }],
    })) }));
  }, count);
  await tracking.check();
  await page.evaluate(count => {
    const s = window.__app.session;
    s.edit(() => {
      for (let i = 0; i < count; i++) s.doc.insertText("p" + i, 4, "last ");
    });
  }, count);
  await expect(marks).toHaveCount(count);
  const progress = await page.evaluateHandle(count => {
    const editor = document.querySelector(".editor-pm")!;
    const result = { remaining: count };
    const watch = new MutationObserver(() => {
      const left = editor.querySelectorAll(".tracked-add").length;
      if (left < count) {
        result.remaining = left;
        watch.disconnect();
      }
    });
    watch.observe(editor, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    return result;
  }, count);
  await confirmNextPrompt(electronApp);
  await panel.getByRole("button", { name: "Accept all…" }).click();
  await expect(panel).toContainText("No changes to review");
  await expect(marks).toHaveCount(0);
  const { remaining } = await progress.jsonValue();
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThan(count);
  await runCommand(page, "editor.undo");
  await expect(marks).toHaveCount(count);
  await expect(marks.last()).toHaveText("last ");
});

test("a reopened long script checks rejection off the writing thread even with tracking off", async () => {
  const tracking = page.getByRole("checkbox", { name: "Track changes", exact: true });
  await tracking.uncheck();
  await page.evaluate(() => {
    const s = window.__app.session;
    const lines = Array.from({ length: 800 }, (_, i) => ({
      id: "line" + i, type: "action" as const,
      runs: [{ text: "At the end of the pier, someone in a yellow jacket waves to the ferry." }],
    }));
    s.edit(() => s.doc.load({ titlePage: [], paragraphs: [...s.doc.paragraphs(), ...lines] }));
  });
  await tracking.check();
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
    // A saved base and a newer edit must both reach the worker. A failed
    // worker would try to serialize the entire live document for a local check.
    await again.page.evaluate(() => {
      const s = window.__app.session;
      s.edit(() => s.doc.insertText("line799", 0, "Offshore. "));
      s.doc.encodeState = () => { throw new Error("Unexpected full snapshot"); };
    });
    const started = again.page.waitForEvent("worker", w => w.url().includes("review.worker"));
    await again.page.getByRole("button", { name: "Reject", exact: true }).click();
    await started;
    await expect(again.page.locator('.editor-p[data-id="line799"]')).toContainText("Offshore.");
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

test("Reject puts back a word taken with Option+Delete and whole paragraphs deleted up to the next one", async () => {
  const panel = page.locator(".track-review");
  const script = () => page.evaluate(() => window.__app.session.doc.paragraphs().map((p) => [p.id, p.type, p.runs.map((run) => run.text).join("")]));
  const before = await script();
  await select("action", 10, 10);
  await page.keyboard.press("Alt+Backspace");
  expect((await script())[1]).toEqual(["action", "action", "Red  blink."]);
  await expect(panel.locator("del").first()).toHaveText("lights");
  await page.evaluate(() => {
    const { editor } = window.__app;
    editor!.setSelection({ paragraphId: "slug", offset: 0 }, { paragraphId: "speech", offset: 0 });
  });
  await page.keyboard.press("Backspace");
  expect(await script()).toEqual([before[3]]);
  await expect(panel.locator("del").first()).toContainText("EXT. CITY PIER - NIGHT");
  await panel.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(panel).toContainText("No changes to review");
  expect((await script()).map(([, ...rest]) => rest)).toEqual(before.map(([, ...rest]) => rest));
});
