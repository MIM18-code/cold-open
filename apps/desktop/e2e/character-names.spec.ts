// Two names for one character, and characters in a scene without a line: asked and answered in the Characters panel,
// then the same in the planning views, Reports, actor sides and the saved file.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

type Spec = [id: string, type: string, text: string, extra?: object];
const SCRIPT: Spec[] = [
  ["s1", "sceneHeading", "INT. KITCHEN - DAY", { sceneId: "s1" }],
  ["a1", "action", "DANA REYES (30s) waits by the door. THEO REYES (60s) sleeps."],
  ["c1", "character", "DANA"], ["d1", "dialogue", "Well?"],
  ["s2", "sceneHeading", "INT. HALL - DAY", { sceneId: "s2" }],
  ["a2", "action", "The clock stops."],
  ["c2", "character", "BOB"], ["d2", "dialogue", "Hello."],
  ["c3", "character", "VOICE"], ["d3", "dialogue", "Who is there?"],
  ["s3", "sceneHeading", "EXT. YARD - NIGHT", { sceneId: "s3" }],
  ["a3", "action", "Rain. The dog barks."],
  ["c4", "character", "DANA"], ["d4", "dialogue", "Enough."],
];

let electronApp: ElectronApplication;
let page: Page;
let errors: string[];

test.beforeEach(async () => {
  ({ electronApp, page } = await launch());
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await page.evaluate((specs) => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: specs.map(([id, type, text, extra]) => ({ id, type, runs: [{ text }], ...extra })) });
    app.session.undo.clear();
    app.togglePanel("characters", true);
  }, SCRIPT);
  await expect(row("DANA")).toBeVisible();
});
test.afterEach(async () => {
  await close(electronApp, page);
  expect(errors).toEqual([]);
});

const row = (name: string) => page.locator(`.characters-row[data-character="${name}"]`);
const names = () => page.locator(".characters-name");
const caret = (id: string) => page.evaluate((paragraphId) => {
  (window as any).__app.editor.focus();
  (window as any).__app.editor.setSelection({ paragraphId, offset: 0 });
}, id);
const menu = async (name: string, item: string) => {
  await row(name).click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: item, exact: true }).click();
};
const undo = () => page.evaluate(() => (window as any).__app.session.undo.undo());
const text = () => page.evaluate(() => JSON.stringify((window as any).__app.session.script().paragraphs.map((p: any) => p.runs)));

test("the panel asks whether an introduction and a cue are one person, and keeps the answer", async () => {
  const before = await text();
  await expect(names()).toHaveText(["DANA", "BOB", "VOICE", "DANA REYES", "THEO REYES"]);
  const question = page.getByRole("group", { name: "Are DANA REYES and DANA the same person?" });
  await question.getByRole("button", { name: "Same person" }).click();
  await expect(names()).toHaveText(["DANA", "BOB", "VOICE", "THEO REYES"]);
  await expect(question).toHaveCount(0);
  await expect(row("DANA")).toHaveAttribute("aria-selected", "true");
  await expect(row("DANA").locator(".characters-name")).toHaveAttribute("title", "DANA, also DANA REYES");
  // Another name finds the character too.
  await page.getByLabel("Filter characters").fill("dana rey");
  await expect(names()).toHaveText(["DANA"]);
  await page.getByLabel("Filter characters").press("Escape");
  expect(await text()).toBe(before);

  await undo();
  await expect(names()).toHaveCount(5);
  await question.getByRole("button", { name: "Different people" }).click();
  await expect(question).toHaveCount(0);
  await expect(names()).toHaveCount(5);
});

test("names are joined and separated from the character's menu, with the keyboard", async () => {
  await row("BOB").focus();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Other names…" })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Other Names" });
  await expect(dialog.getByRole("combobox", { name: "BOB is also" })).toBeFocused();
  await page.keyboard.type("voi");
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("option", { name: "VOICE" })).toHaveAttribute("aria-selected", "true");
  await expect(dialog.getByText("VOICE will count as BOB.")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(row("BOB").getByRole("gridcell", { name: "2 speeches" })).toBeVisible();
  await expect(row("VOICE")).toHaveCount(0);
  // Next speech walks both cues.
  await row("BOB").click();
  await row("BOB").click();
  expect(await page.evaluate(() => (window as any).__app.editor.currentParagraphId())).toBe("c3");

  // A name that only stands in the action, without an age, can be typed.
  await menu("BOB", "Other names…");
  await dialog.getByRole("combobox").fill("the dog");
  await expect(dialog.getByRole("option", { name: "THE DOG" })).toHaveCount(1);
  await dialog.getByRole("combobox").fill("nobody");
  await expect(dialog.getByText("No such name in the script.")).toBeVisible();
  await dialog.getByRole("button", { name: "Separate VOICE from BOB" }).click();
  await expect(dialog.getByRole("button", { name: /^Separate/ })).toHaveCount(0);
  await dialog.locator(".modal-actions").getByRole("button", { name: "Close" }).click();
  await expect(row("VOICE")).toBeVisible();
  await undo();
  await expect(row("VOICE")).toHaveCount(0);
});

test("silent appearances are added and removed, and every view counts them", async () => {
  await caret("a2");
  await menu("THEO REYES", "Add to scene 2");
  await expect(row("THEO REYES").getByRole("gridcell", { name: "2 scenes" })).toBeVisible();
  await menu("THEO REYES", "Remove from scene 2");
  await expect(row("THEO REYES").getByRole("gridcell", { name: "1 scene" })).toBeVisible();

  await menu("THEO REYES", "Scenes…");
  const dialog = page.getByRole("dialog", { name: "Scenes" });
  const box = (n: number) => dialog.getByRole("checkbox").nth(n);
  await expect(dialog.getByText("THEO REYES is in 1 of 3 scenes")).toBeVisible();
  // Opens at the caret's scene.
  await expect(box(1)).toBeFocused();
  expect(await box(0).evaluate((input: HTMLInputElement) => input.indeterminate)).toBe(true);
  await page.keyboard.press("Space");
  await expect(box(1)).toBeChecked();
  await box(0).click();
  await expect(box(0)).toBeChecked();
  await box(0).click();
  await expect(box(0)).not.toBeChecked();
  expect(await box(0).evaluate((input: HTMLInputElement) => input.indeterminate)).toBe(false);
  await dialog.getByRole("button", { name: "Done" }).click();

  // Speaking is not up for discussion.
  await menu("BOB", "Scenes…");
  await expect(box(1)).toBeDisabled();
  await dialog.getByRole("button", { name: "Done" }).click();

  // Someone with no cue and no introduction, through the filter.
  await caret("a3");
  await page.getByLabel("Filter characters").fill("Rex");
  await page.getByRole("button", { name: "Add REX to scene 3" }).click();
  await expect(row("REX")).toHaveAttribute("aria-selected", "true");

  await page.evaluate(() => (window as any).__app.setView("cards"));
  await expect(page.locator('.cards-card[data-scene-id="s2"] .cards-characters')).toHaveText("BOB, VOICE, THEO REYES");
  await expect(page.locator('.cards-card[data-scene-id="s2"] .cards-characters')).toHaveAttribute("title", "BOB, VOICE\nNo lines: THEO REYES");
  await page.evaluate(() => (window as any).__app.setView("outline"));
  await expect(page.locator('.outline-scene[data-scene-id="s1"] .outline-cast')).not.toContainText("THEO");
  await expect(page.locator('.outline-scene[data-scene-id="s3"] .outline-cast')).toContainText("REX");

  await runCommand(page, "reports.open");
  const reports = page.getByRole("dialog", { name: "Reports" });
  await reports.getByRole("tab", { name: "Scenes", exact: true }).click();
  await expect(reports.getByRole("row").filter({ hasText: "INT. HALL" })).toContainText("BOB, VOICE, THEO REYES (no lines)");
  await reports.getByRole("tab", { name: "Scene cast" }).click();
  await expect(reports.getByRole("row").filter({ hasText: "THEO REYES" })).toHaveCount(1);
});

test("a character's editable sides take their silent scenes and mark them", async () => {
  await caret("a2");
  await menu("THEO REYES", "Add to scene 2");
  await menu("THEO REYES", "Export sides…");
  const dialog = page.getByRole("dialog", { name: "Export Editable Sides" });
  await expect(dialog.getByLabel("Character")).toHaveValue("THEO REYES");
  const rows = dialog.locator(".reports-sides-row");
  await expect(rows.locator(".how")).toHaveText(["Named in action", "No lines", ""]);
  await expect(rows.locator("input:checked")).toHaveCount(1);
  await expect(dialog.getByText("1 of 3 scenes selected")).toBeVisible();
  // Speaking scenes and silent ones together.
  await dialog.getByLabel("Character").selectOption("DANA");
  await expect(rows.locator("input:checked")).toHaveCount(2);
});

test("actor sides take a speaking character's silent scenes and mark them, under every name they go by", async () => {
  await menu("BOB", "Other names…");
  await page.keyboard.type("voice");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await caret("a3");
  await menu("BOB", "Add to scene 3");
  await menu("BOB", "Export sides…");
  await expect(page.getByLabel("Sides character")).toHaveValue("BOB");
  await expect(page.getByLabel("Sides character").locator("option", { hasText: "VOICE" })).toHaveCount(0);
  await expect(page.locator(".delivery-scene-list input:checked")).toHaveCount(2);
  await expect(page.locator(".delivery-scene-list label").nth(2)).toContainText("No lines");
});

test("joined speakers share one export and one dialogue transcript, in every scene either name speaks in", async () => {
  await menu("DANA", "Other names…");
  await page.keyboard.type("voice");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(row("VOICE")).toHaveCount(0);
  await menu("DANA", "Export sides…");
  await expect(page.locator(".delivery-scene-list input:checked")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await runCommand(page, "dialogue.review");
  await page.getByLabel("Character", { exact: true }).selectOption("DANA");
  await expect(page.locator(".dialogue-count")).toHaveText("3 speeches");
  await expect(page.locator(".dialogue-transcript")).toContainText("Who is there?");
  await expect(page.getByLabel("Character", { exact: true }).locator("option", { hasText: "VOICE" })).toHaveCount(0);
});

test("the answers are saved: all of them in a .screenplay file, silent appearances in a Final Draft file", async () => {
  await page.getByRole("button", { name: "Same person" }).click();
  await caret("a2");
  await menu("DANA", "Add to scene 2");
  const dir = mkdtempSync(join(tmpdir(), "screenplay-names-"));
  const save = async (name: string, command: string) => {
    const path = join(dir, name);
    await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any; }, path);
    await runCommand(page, command);
    await expect.poll(() => existsSync(path)).toBe(true);
    return path;
  };
  const native = await save("Names.screenplay", "file.saveAs");
  // The export asks first, since the file cannot keep the joined names.
  await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => { delete (globalThis as any).e2eMessageBox; return 0; }; });
  const fdx = await save("Names.fdx", "file.exportFdx");
  expect(readFileSync(fdx, "utf8")).toMatch(/<CharacterArcBeat Name="DANA">/);

  const reopen = async (path: string) => {
    const again = await launch([path]);
    await again.page.waitForSelector(".editor-pm");
    await again.page.evaluate(() => (window as any).__app.togglePanel("characters", true));
    await expect(again.page.locator('.characters-row[data-character="DANA"]')).toContainText("DANA23");
    const listed = await again.page.locator(".characters-name").allTextContents();
    await close(again.electronApp, again.page);
    return listed;
  };
  expect(await reopen(native)).not.toContain("DANA REYES");
  expect(await reopen(fdx)).toContain("DANA REYES");
});

test("a read-only script shows the answers but takes none", async () => {
  await page.getByRole("button", { name: "Same person" }).click();
  await page.evaluate(() => { const { session } = (window as any).__app; session.setReadOnly(true); });
  await caret("a2");
  await row("DANA").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Add to scene 1" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await menu("DANA", "Other names…");
  await expect(page.getByRole("button", { name: "Separate DANA REYES from DANA" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await menu("BOB", "Scenes…");
  await expect(page.getByRole("dialog", { name: "Scenes" }).locator("input:enabled")).toHaveCount(0);
});
