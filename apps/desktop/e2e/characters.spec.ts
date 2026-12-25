// The Characters panel: who is listed, walking through someone's speeches by click, key and menu command, tinting
// lines on the page without touching the script, and the row's actions.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

type Spec = [id: string, type: string, text: string, extra?: object];

const SCRIPT: Spec[] = [
  ["s1", "sceneHeading", "INT. KITCHEN - DAY", { sceneId: "s1" }],
  ["a1", "action", "OLD PIET (80s) sleeps in the corner."],
  ["n1", "character", "NELL"], ["n1d", "dialogue", "Well?"],
  ["b1", "character", "BOB (V.O.)"], ["b1d", "dialogue", "Coming."],
  ["n2", "character", "NELL (CONT'D)"], ["n2p", "parenthetical", "(quietly)"], ["n2d", "dialogue", "Now."],
  ["s2", "sceneHeading", "INT. HALL - DAY", { sceneId: "s2" }],
  ["a2", "action", "The clock stops."],
  ["x1", "character", "ANNA", { dual: { block: "dd", side: 1 } }], ["x1d", "dialogue", "Me first.", { dual: { block: "dd", side: 1 } }],
  ["b2", "character", "BOB", { dual: { block: "dd", side: 2 } }], ["b2d", "dialogue", "No, me.", { dual: { block: "dd", side: 2 } }],
  ["s3", "sceneHeading", "EXT. YARD - NIGHT", { sceneId: "s3" }],
  ["n3", "character", "NELL (O.S.)"], ["n3d", "dialogue", "Enough."],
  ["a3", "action", "Rain."],
];

let electronApp: ElectronApplication;
let page: Page;
let errors: string[];

async function load(list: Spec[]): Promise<void> {
  await page.evaluate((specs) => {
    const app = (window as any).__app;
    app.session.doc.load({ titlePage: [], paragraphs: specs.map(([id, type, text, extra]) => ({ id, type, runs: [{ text }], ...extra })) });
    app.session.undo.clear();
    app.togglePanel("characters", true);
  }, list);
}

test.beforeEach(async () => {
  ({ electronApp, page } = await launch());
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(SCRIPT);
  await expect(row("NELL")).toBeVisible();
});
test.afterEach(async () => {
  await close(electronApp, page);
  expect(errors).toEqual([]);
});

const grid = () => page.getByRole("grid", { name: "Characters" });
const row = (name: string) => page.locator(`.characters-row[data-character="${name}"]`);
const names = () => page.locator(".characters-name");
const caret = () => page.evaluate(() => (window as any).__app.editor.currentParagraphId());
const place = (id: string, offset = 0) => page.evaluate(([paragraphId, at]) => {
  (window as any).__app.editor.focus();
  (window as any).__app.editor.setSelection({ paragraphId, offset: at });
}, [id, offset] as const);
/** The tinted lines on the page, as "id:color". */
const tinted = () => page.locator(".editor-pm .characters-lines").evaluateAll((lines) =>
  lines.map((line) => `${(line as HTMLElement).dataset.id}:${/characters-hue-(\d)/.exec(line.className)![1]}`));

test("the left sidebar lists characters beside Scenes, sorted and filtered", async () => {
  await expect(page.getByRole("tablist", { name: "left panels" }).getByRole("tab")).toHaveText(["Scenes", "Characters"]);
  await expect(names()).toHaveText(["NELL", "BOB", "ANNA", "OLD PIET"]);
  await expect(row("NELL")).toContainText("NELL32");
  await expect(row("NELL").getByRole("gridcell", { name: "3 speeches" })).toBeVisible();
  await expect(row("NELL").getByRole("gridcell", { name: "2 scenes" })).toBeVisible();
  await expect(row("OLD PIET").getByRole("button", { name: "Highlight OLD PIET" })).toHaveCount(0);

  // The sort menu keeps its full width at every sidebar size, and the column titles stay over their numbers.
  const head = () => page.locator(".characters-head").evaluate((element) => {
    const select = element.querySelector("select")!, text = document.createElement("canvas").getContext("2d")!;
    const style = getComputedStyle(select);
    text.font = `${style.fontSize} ${style.fontFamily}`;
    const label = text.measureText(select.selectedOptions[0]!.text).width;
    const right = (selector: string) => Math.round(document.querySelector(selector)!.getBoundingClientRect().right);
    return {
      whole: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= Math.floor(label),
      inside: element.scrollWidth <= element.clientWidth,
      lined: right(".characters-head .characters-scenes") - right(".characters-row .characters-scenes"),
    };
  });
  const wide = await page.evaluate(() => [innerWidth, innerHeight]);
  for (const width of [1440, 1100, 900]) {
    await electronApp.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size, 800), width);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
    expect(await head()).toEqual({ whole: true, inside: true, lined: 0 });
  }
  await electronApp.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!), wide);

  await page.getByLabel("Sort characters").selectOption("name");
  await expect(names()).toHaveText(["ANNA", "BOB", "NELL", "OLD PIET"]);
  await page.getByLabel("Filter characters").fill("bo");
  await expect(names()).toHaveText(["BOB"]);
  await page.getByLabel("Filter characters").fill("zed");
  await expect(page.getByText("No character matches.")).toBeVisible();
  await page.getByLabel("Filter characters").press("Escape");
  await page.getByLabel("Sort characters").selectOption("speeches");

  // Someone who never speaks: the click goes to the line that introduces them.
  await row("OLD PIET").click();
  expect(await caret()).toBe("a1");

  // The list follows the script.
  await page.evaluate(() => { const { session } = (window as any).__app; session.edit(() => session.doc.insertText("x1", 4, "BELLE")); });
  await expect(names()).toHaveText(["NELL", "BOB", "ANNABELLE", "OLD PIET"]);
});

test("another script opens with the filters empty", async () => {
  for (const [tab, name] of [["Characters", "Filter characters"], ["Scenes", "Filter scenes"]] as const) {
    await page.getByRole("tab", { name: tab }).click();
    await page.getByLabel(name).fill("zzz");
    await page.evaluate(() => { const a = (window as any).__app; a.setSession(new a.session.constructor(a.session.doc.constructor.fromScript(a.session.script()))); });
    await expect(page.getByLabel(name)).toHaveValue("");
  }
});

test("clicking a character walks their speeches from the caret, and Shift-click goes back", async () => {
  await place("b1d", 3);
  await row("NELL").click();
  expect(await caret()).toBe("n2");
  await expect(row("NELL")).toContainText("2 of 3");
  await row("NELL").click();
  expect(await caret()).toBe("n3");
  await row("NELL").click();
  expect(await caret()).toBe("n1");
  await expect(row("NELL")).toContainText("1 of 3");
  await row("NELL").click({ modifiers: ["Shift"] });
  expect(await caret()).toBe("n3");
  await page.getByRole("button", { name: "Previous speech" }).click();
  expect(await caret()).toBe("n2");
  await page.getByRole("button", { name: "Next speech" }).click();
  expect(await caret()).toBe("n3");

  // The place shows only while the caret is in one of their speeches.
  await place("a3");
  await expect(row("NELL")).not.toContainText("of");
  await place("n2d", 2);
  await expect(row("NELL")).toContainText("2 of 3");

  // Dual dialogue, and one speech both ways.
  await row("BOB").click();
  expect(await caret()).toBe("b2");
  await row("ANNA").click();
  expect(await caret()).toBe("x1");
  await row("ANNA").click({ modifiers: ["Shift"] });
  expect(await caret()).toBe("x1");
  await expect(row("ANNA")).toContainText("1 of 1");

  // From another view, the jump goes on from the last one and brings the script back.
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await row("NELL").click();
  await expect(page.locator(".editor-pm")).toBeVisible();
  await expect.poll(caret).toBe("n3");
});

test("the panel works from the keyboard", async () => {
  await place("s1");
  await page.getByLabel("Filter characters").focus();
  await page.keyboard.press("ArrowDown");
  await expect(row("NELL")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(row("BOB")).toBeFocused();
  await expect(row("BOB")).toHaveAttribute("aria-selected", "true");
  expect(await caret()).toBe("s1");
  await page.keyboard.press("Enter");
  expect(await caret()).toBe("b1");
  await page.keyboard.press("Shift+Enter");
  expect(await caret()).toBe("b2");
  await expect(row("BOB")).toBeFocused();
  await expect(page.locator(".characters [role=status]")).toHaveText("BOB, speech 2 of 2");

  await page.keyboard.press("Space");
  await expect(row("BOB").getByRole("button", { name: "Highlight BOB" })).toHaveAttribute("aria-pressed", "true");
  expect(await tinted()).toEqual(["b1:0", "b1d:0", "b2:0", "b2d:0"]);

  // One tab stop for the row, then its two buttons.
  await expect(grid().locator('[role=row][tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press("Tab");
  await expect(row("BOB").getByRole("button", { name: "Highlight BOB" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(row("BOB").getByRole("button", { name: "Actions for BOB" })).toBeFocused();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Actions for BOB" });
  await expect(menu.getByRole("menuitem")).toHaveText(["Rename…", "Other names…", "Scenes…", "Edit dialogue…", "Export sides…"]);
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(row("BOB").getByRole("button", { name: "Actions for BOB" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(row("OLD PIET")).toBeFocused();
});

test("the speech commands use the row in use, or the speaker at the caret", async () => {
  // Nobody chosen: whoever speaks here.
  await place("b1d", 2);
  await runCommand(page, "characters.nextSpeech");
  expect(await caret()).toBe("b2");
  await runCommand(page, "characters.previousSpeech");
  expect(await caret()).toBe("b1");
  // Chosen in the panel, from someone else's line.
  await row("NELL").click();
  await place("b1d");
  await runCommand(page, "characters.nextSpeech");
  expect(await caret()).toBe("n2");
  // Panel out of sight: the caret decides again.
  await page.evaluate(() => (window as any).__app.togglePanel("navigator", true));
  await place("b1d");
  await runCommand(page, "characters.nextSpeech");
  expect(await caret()).toBe("b2");

  // The real key, once, through the menu.
  expect(await page.evaluate(() => (window as any).__app.commands.filter((c: any) => c.id.startsWith("characters.")).map((c: any) => [c.menu, c.label, c.accelerator]))).toEqual([
    ["Script", "Next Speech by This Character", "CmdOrCtrl+Alt+Shift+Down"], ["Script", "Previous Speech by This Character", "CmdOrCtrl+Alt+Shift+Up"],
  ]);
  await place("n1d");
  await page.evaluate(() => (window as any).__app.refreshMenu());
  await page.waitForTimeout(200);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0]!;
    for (const type of ["keyDown", "keyUp"] as const) webContents.sendInputEvent({ type, keyCode: "Down", modifiers: ["meta", "alt", "shift"] });
  });
  await expect.poll(caret).toBe("n2");

  // Nobody at the caret and nobody chosen.
  await load(SCRIPT.slice(0, 4));
  await page.evaluate(() => (window as any).__app.togglePanel("navigator", true));
  await page.evaluate(() => { const a = (window as any).__app; a.setSession(new a.session.constructor(a.session.doc.constructor.fromScript(a.session.script()))); });
  await place("a1");
  await runCommand(page, "characters.nextSpeech");
  await expect(page.getByText("Put the cursor in a speech, or choose someone in the Characters panel.")).toBeVisible();
});

test("highlights tint lines, keep up with edits and undo, and never enter the script", async () => {
  await page.evaluate(() => { (window as any).__app.session.dirty = false; });
  const before = await page.evaluate(() => {
    const { session } = (window as any).__app;
    return { version: session.version, state: Array.from(session.doc.encodeState() as Uint8Array) };
  });
  await row("NELL").getByRole("button", { name: "Highlight NELL" }).click();
  await row("BOB").getByRole("button", { name: "Highlight BOB" }).click();
  const all = ["n1:0", "n1d:0", "b1:1", "b1d:1", "n2:0", "n2p:0", "n2d:0", "b2:1", "b2d:1", "n3:0", "n3d:0"];
  expect(await tinted()).toEqual(all);
  await row("NELL").click();
  const after = await page.evaluate(() => {
    const { session } = (window as any).__app;
    return { version: session.version, state: Array.from(session.doc.encodeState() as Uint8Array), dirty: session.dirty, undo: session.undo.undoStack.length };
  });
  expect(after).toEqual({ ...before, dirty: false, undo: 0 });

  // Typing in a tinted line keeps it, a split tints both halves, and one Undo takes back only the writing.
  await place("n1d", 5);
  await page.keyboard.type(" Go on.");
  expect(await tinted()).toEqual(all);
  await page.evaluate(() => {
    const { session } = (window as any).__app;
    session.undo.stopCapturing();
    session.edit(() => session.doc.splitParagraph("n1d", 5));
  });
  await expect.poll(async () => (await tinted()).length).toBe(all.length + 1);
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect.poll(tinted).toEqual(all);
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("n1d").runs[0].text)).toBe("Well? Go on.");
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("n1d").runs[0].text)).toBe("Well?");

  // Another element in the middle ends the speech there.
  await page.evaluate(() => { const { session } = (window as any).__app; session.edit(() => session.doc.setType("n2p", "action")); });
  await expect.poll(tinted).toEqual(all.filter((line) => !/^n2[pd]/.test(line)));
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect.poll(tinted).toEqual(all);

  // Saved and exported files hold no trace of it.
  const folder = mkdtempSync(join(tmpdir(), "characters-"));
  const path = join(folder, "Out.fdx");
  await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, path);
  await runCommand(page, "file.exportFdx");
  await expect.poll(() => { try { return readFileSync(path, "utf8"); } catch { return ""; } }).toContain("Enough.");
  expect(readFileSync(path, "utf8")).not.toMatch(/characters-|Highlight|3e63dd/i);

  // Leaving the script view and coming back keeps them; Clear highlights and another document drop them.
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await page.evaluate(() => (window as any).__app.setView("script"));
  await expect.poll(tinted).toEqual(all);
  await row("NELL").getByRole("button", { name: "Highlight NELL" }).click();
  expect(await tinted()).toEqual(all.filter((line) => line.endsWith(":1")));
  await page.getByRole("button", { name: "Clear highlights" }).click();
  expect(await tinted()).toEqual([]);
  await expect(page.getByRole("button", { name: "Clear highlights" })).toHaveCount(0);
  await row("ANNA").getByRole("button", { name: "Highlight ANNA" }).click();
  await page.evaluate(() => { const a = (window as any).__app; a.setSession(new a.session.constructor(a.session.doc.constructor.fromScript(a.session.script()))); });
  await expect(row("ANNA").getByRole("button", { name: "Highlight ANNA" })).toHaveAttribute("aria-pressed", "false");
  expect(await tinted()).toEqual([]);
});

test("a row's actions open the existing dialogs on that character", async () => {
  await row("NELL").getByRole("button", { name: "Highlight NELL" }).click();
  await row("NELL").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const rename = page.getByRole("dialog", { name: "Rename Character" });
  await expect(rename.getByRole("option", { selected: true })).toContainText("NELL");
  await rename.getByLabel("New name").fill("Nora");
  await rename.getByRole("button", { name: "Rename" }).click();
  // The renamed character stays highlighted and in use.
  await expect(row("NORA")).toHaveAttribute("aria-selected", "true");
  await expect(row("NORA").getByRole("button", { name: "Highlight NORA" })).toHaveAttribute("aria-pressed", "true");
  expect((await tinted()).filter((line) => line.endsWith(":0"))).toHaveLength(7);

  await row("BOB").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit dialogue…" }).click();
  await expect(page.getByLabel("Character", { exact: true })).toHaveValue("BOB");
  await expect(page.locator(".dialogue-speech")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(row("BOB")).toBeFocused();

  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Export sides…" }).click();
  await expect(page.getByLabel("Sides character")).toHaveValue("BOB");
  await expect(page.locator(".delivery-scene-list input:checked")).toHaveCount(2);
  await page.keyboard.press("Escape");

  // Read-only: everything that only looks still works.
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  await row("ANNA").click();
  expect(await caret()).toBe("x1");
  await row("ANNA").getByRole("button", { name: "Highlight ANNA" }).click();
  expect((await tinted()).filter((line) => line.startsWith("x1"))).toHaveLength(2);
  await row("ANNA").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Other names…" })).toBeFocused();
  await page.keyboard.press("Escape");
  await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
});

test("typing in a long script with the panel open and highlights on stays fast", { tag: "@alone" }, async () => {
  const types = ["sceneHeading", "action", "character", "dialogue", "character", "parenthetical", "dialogue", "action"];
  await load(Array.from({ length: 3000 }, (_, i): Spec => {
    const type = types[i % types.length]!;
    return [`p${i}`, type, type === "sceneHeading" ? `INT. ROOM ${i} - DAY` : type === "character" ? `PERSON ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[(i >> 1) % 26]}` : `Line ${i} of the script.`];
  }));
  await expect(page.locator(".characters-row")).toHaveCount(26);
  for (const at of [0, 1, 2]) await page.locator(".characters-mark button").nth(at).click();
  await place("p2499", 4);
  await page.keyboard.type("warm");
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    const w = window as any;
    w.renders = 0; w.longTasks = []; w.keyTimes = [];
    new MutationObserver((changes) => { w.renders += changes.length; }).observe(document.querySelector(".characters .navigator-list")!, { childList: true, subtree: true, attributes: true, characterData: true });
    new PerformanceObserver((entries) => { for (const entry of entries.getEntries()) w.longTasks.push(Math.round(entry.duration)); }).observe({ type: "longtask" });
    const channel = new MessageChannel();
    let start = 0;
    channel.port1.onmessage = () => w.keyTimes.push(performance.now() - start);
    window.addEventListener("keydown", () => (start = performance.now()), true);
    window.addEventListener("input", () => channel.port2.postMessage(0), true);
  });
  await page.keyboard.type("the quick brown fox jumps over the lazy dog and back");
  await page.waitForTimeout(1200);
  const seen = await page.evaluate(() => { const w = window as any; return { renders: w.renders, longTasks: w.longTasks, times: w.keyTimes as number[] }; });
  const median = seen.times.sort((a, b) => a - b)[Math.floor(seen.times.length / 2)]!;
  console.log(`3,000 paragraphs, Characters open, 3 highlighted: median ${median.toFixed(2)} ms, long tasks ${JSON.stringify(seen.longTasks)}`);
  expect(seen.renders).toBe(0);
  expect(median).toBeLessThan(16);
  expect(seen.longTasks.filter((ms: number) => ms > 100)).toEqual([]);
});
