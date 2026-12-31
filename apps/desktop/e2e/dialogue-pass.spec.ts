// Edit Character Dialogue: reading one character's lines in order, editing one speech at a time, drafts, and the word list.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

type Spec = [id: string, type: string, text: string];
const SCRIPT: Spec[] = [
  ["s1", "sceneHeading", "INT. BOATHOUSE - DAY"],
  ["a1", "action", "Rain on the roof."],
  ["m1", "character", "MAE"], ["m1d", "dialogue", "You're late, sailor."],
  ["o1", "character", "OTTO"], ["o1d", "dialogue", "The road's out."],
  ["m2", "character", "MAE"], ["m2d", "dialogue", "Since when, sailor?"], ["m2p", "parenthetical", "(beat)"], ["m2e", "dialogue", "Never mind."],
  ["o2", "character", "OTTO"], ["o2d", "dialogue", "Tuesday."],
  ["s2", "sceneHeading", "EXT. DOCK - NIGHT"],
  ["m3", "character", "MAE"], ["m3d", "dialogue", "Otto? Sailor?"],
];

let electronApp: ElectronApplication;
let page: Page;
let errors: string[];

const load = (list: Spec[]) => page.evaluate((specs) => {
  const app = (window as any).__app;
  app.session.doc.load({ titlePage: [], paragraphs: specs.map(([id, type, text]) => ({ id, type, runs: [{ text }] })) });
  app.session.undo.clear();
}, list);
const caretAt = (paragraphId: string) => page.evaluate((id) => {
  (window as any).__app.editor.focus();
  (window as any).__app.editor.setSelection({ paragraphId: id, offset: 0 });
}, paragraphId);
const text = (id: string) => page.evaluate((p) => (window as any).__app.session.doc.paragraph(p).runs.map((r: any) => r.text).join(""), id);
const dialog = () => page.getByRole("dialog", { name: "Edit Character Dialogue" });
const speech = (id: string) => page.locator(`.dialogue-speech[data-speech="${id}"]`);
const line = (id: string) => speech(id).locator(".dialogue-text");
const field = () => dialog().getByRole("textbox", { name: /^Dialogue for MAE/ });
const button = (name: string) => dialog().getByRole("button", { name, exact: true });

test.beforeEach(async () => {
  ({ electronApp, page } = await launch());
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await load(SCRIPT);
});
test.afterEach(async () => {
  await close(electronApp, page);
  expect(errors).toEqual([]);
});

test("opens on the speaker at the caret and reads as a transcript with the lines around each speech", async () => {
  await caretAt("m2e");
  await runCommand(page, "dialogue.review");
  await expect(dialog().getByLabel("Character", { exact: true })).toHaveValue("MAE");
  await expect(line("m2")).toBeFocused();
  await expect(dialog().getByRole("heading", { level: 3 })).toHaveText(["INT. BOATHOUSE - DAY", "EXT. DOCK - NIGHT"]);
  expect(await dialog().locator(".dialogue-transcript section").first().locator("p").allInnerTexts()).toEqual([
    "Rain on the roof.", "You're late, sailor.", "OTTOThe road's out.", "Since when, sailor?", "(beat)", "Never mind.", "OTTOTuesday.",
  ]);
  await expect(field()).toHaveCount(0);
  await expect(button("Apply")).toHaveCount(0);

  await dialog().getByLabel("Character", { exact: true }).selectOption("OTTO");
  await expect(page.locator(".dialogue-speech")).toHaveCount(2);

  // The page number goes to the line and closes the window.
  await speech("o2").getByRole("button", { name: "Page 1, show in the script" }).click();
  await expect(dialog()).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__app.editor.currentParagraphId())).toBe("o2d");
});

test("the keyboard moves, opens, applies and steps back, and Undo returns the draft", async () => {
  await runCommand(page, "dialogue.review");
  await expect(line("m1")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(line("m2")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field()).toHaveCount(2);
  await expect(field().first()).toBeFocused();
  await expect(button("Apply")).toHaveCount(0);
  await page.keyboard.type(" Huh.");
  await expect(button("Apply")).toBeVisible();
  await field().nth(1).fill("Forget it.");
  expect(await text("m2d")).toBe("Since when, sailor?");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(line("m2")).toBeFocused();
  expect([await text("m2d"), await text("m2e")]).toEqual(["Since when, sailor? Huh.", "Forget it."]);
  await expect(line("m2")).toContainText("Forget it.");

  await runCommand(page, "editor.undo");
  expect([await text("m2d"), await text("m2e")]).toEqual(["Since when, sailor?", "Never mind."]);
  await expect(speech("m2")).toContainText("Not applied");

  // Escape leaves the speech first, then the window.
  await page.keyboard.press("Enter");
  await expect(field().first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(line("m2")).toBeFocused();
  await expect(dialog()).toBeVisible();
  await page.keyboard.press("End");
  await expect(line("m3")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);
});

test("only one speech is open, and a draft stays through closing the window until it is discarded", async () => {
  await runCommand(page, "dialogue.review");
  await line("m1").click();
  await field().fill("Finally.");
  await line("m3").click();
  await expect(field()).toHaveCount(1);
  await expect(field()).toHaveValue("Otto? Sailor?");
  await expect(line("m1")).toHaveText("Finally.");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(dialog()).toHaveCount(0);

  await runCommand(page, "dialogue.review");
  await expect(dialog().getByText("1 draft not applied.")).toBeVisible();
  await page.keyboard.press("End");
  await button("Go to next draft").click();
  await expect(line("m1")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field()).toHaveValue("Finally.");
  await confirmNextPrompt(electronApp);
  await button("Discard").click();
  await expect(line("m1")).toHaveText("You're late, sailor.");
  await expect(dialog().getByText("not applied")).toHaveCount(0);
  expect(await text("m1d")).toBe("You're late, sailor.");
});

test("a changed script line blocks Apply and shows the new wording, and co-writers' versions stay separate", async () => {
  await runCommand(page, "dialogue.review");
  await line("m1").click();
  await field().fill("Finally.");
  await page.evaluate(() => { const { session } = (window as any).__app; session.edit(() => session.doc.replaceText("m1d", 0, 6, "You are")); });
  await expect(dialog().getByText("It now reads: You are late, sailor.")).toBeVisible();
  await expect(button("Apply")).toBeDisabled();
  await field().focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  expect(await text("m1d")).toBe("You are late, sailor.");

  await page.evaluate(() => {
    const { session } = (window as any).__app;
    const now = new Date().toISOString();
    session.edit(() => session.doc.meta.set("workbench.record.second-version-1", {
      id: "second-version-1", revision: "r", kind: "alternative", title: "Dialogue draft", text: "At last.", created: now, updated: now,
      dialogueDraft: { paragraphId: "m1d", base: "You are late, sailor." },
    }));
  });
  await expect(field()).toHaveCount(2);
  await expect(button("Apply")).toHaveCount(2);
  await dialog().locator(".dialogue-open > div", { has: page.getByText("Draft 2 of 2") }).getByRole("button", { name: "Apply" }).click();
  expect(await text("m1d")).toBe("At last.");
  // The other version is still open to compare or discard.
  await expect(field()).toHaveCount(1);
  await expect(field()).toHaveValue("Finally.");
});

test("the Find key searches these speeches and leaves the script's own Find closed", async () => {
  await caretAt("m1d");
  await runCommand(page, "dialogue.review");
  await expect(line("m1")).toBeFocused();
  await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+f`);
  await expect(page.getByLabel("Find in these speeches")).toBeFocused();
  await runCommand(page, "editor.find");
  await expect(page.locator(".editor-find")).toHaveCount(0);
});

test("a read-only script can be read and searched but not changed", async () => {
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  await runCommand(page, "dialogue.review");
  await expect(dialog().getByText("3 speeches, read-only")).toBeVisible();
  await line("m1").click();
  await expect(field()).toHaveAttribute("readonly", "");
  await page.keyboard.type("x");
  await expect(field()).toHaveValue("You're late, sailor.");
  await expect(button("Apply")).toHaveCount(0);
  await dialog().getByLabel("Find in these speeches").fill("otto");
  await expect(speech("m3")).toHaveAttribute("aria-current", "true");
});

test("the word list counts this speaker's words, and choosing one steps through the speeches with it", async () => {
  await runCommand(page, "dialogue.review");
  await button("Word list").click();
  const words = dialog().getByRole("complementary");
  const sailor = words.getByRole("button", { name: "sailor, 3 times" });
  await sailor.click();
  await expect(sailor).toHaveAttribute("aria-pressed", "true");
  await expect(dialog().locator("mark")).toHaveText(["sailor", "sailor", "Sailor"]);
  await expect(dialog().getByRole("status")).toHaveText("1 of 3");
  await button("Next match").click();
  await expect(speech("m2")).toHaveAttribute("aria-current", "true");
  await button("Previous match").click();
  await button("Previous match").click();
  await expect(speech("m3")).toHaveAttribute("aria-current", "true");
  await expect(dialog().getByRole("status")).toHaveText("3 of 3");
  await sailor.focus();
  await page.keyboard.press("Escape");
  await expect(dialog().locator("mark")).toHaveCount(0);
  await expect(dialog()).toBeVisible();

  await dialog().getByLabel("Find in these speeches").fill("when");
  await expect(dialog().locator("mark")).toHaveText(["when"]);
  await expect(speech("m2")).toHaveAttribute("aria-current", "true");
});

test("400 speeches in a 120-page script open and type without a wait", { tag: "@alone" }, async () => {
  test.setTimeout(90_000);
  const long: Spec[] = [];
  for (let i = 0; i < 400; i++) {
    if (i % 5 === 0) long.push([`s${i}`, "sceneHeading", `INT. ROOM ${i} - DAY`]);
    long.push([`a${i}`, "action", `Someone crosses the room and looks out of window number ${i}, then sits down again beside the stove.`],
      [`m${i}`, "character", "MAE"], [`m${i}d`, "dialogue", `Speech ${i} says a little about the tide and then a little more about the harbor lights.`],
      [`o${i}`, "character", "OTTO"], [`o${i}d`, "dialogue", `Answer ${i} says nothing much about the weather, and nothing at all about the boat.`]);
  }
  await load(long);
  await expect.poll(() => page.locator(".statusbar").innerText(), { timeout: 30_000 }).toMatch(/of 1\d\d/);
  await caretAt("m200d");
  const opened = await page.evaluate(async () => {
    const start = performance.now();
    (window as any).__app.runCommand("dialogue.review");
    while (!document.querySelector(".dialogue-text:focus")) await new Promise(requestAnimationFrame);
    return performance.now() - start;
  });
  await expect(page.locator(".dialogue-speech")).toHaveCount(400);
  await expect(line("m200")).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(field()).toBeFocused();
  // Each key, to the next frame.
  const keys = await page.evaluate(async () => {
    const times: number[] = [];
    for (const letter of "abcdefghijklmnopqrst") {
      const start = performance.now();
      document.execCommand("insertText", false, letter);
      document.body.getBoundingClientRect();
      times.push(performance.now() - start);
      await new Promise(requestAnimationFrame);
    }
    return times.sort((a, b) => a - b);
  });
  await page.keyboard.press("Escape");
  const moved = await page.evaluate(() => {
    const start = performance.now();
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.body.getBoundingClientRect();
    return performance.now() - start;
  });
  console.log(`open ${opened.toFixed()} ms, key median ${keys[10]!.toFixed(1)} ms, worst ${keys.at(-1)!.toFixed(1)} ms, arrow ${moved.toFixed(1)} ms`);
  // Far above what an idle machine takes, so only a real slowdown fails.
  expect(opened).toBeLessThan(3000);
  expect(keys[10]).toBeLessThan(60);
});

test("opens on the speaker at the caret from a planning view too", async () => {
  await caretAt("o1d");
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await expect(page.locator(".cards-card")).toHaveCount(2);
  await runCommand(page, "dialogue.review");
  await expect(dialog().getByLabel("Character", { exact: true })).toHaveValue("OTTO");
  await expect(line("o1")).toBeFocused();
});

test("a script with no dialogue shows only what to do", async () => {
  await load([["h", "sceneHeading", "INT. BOATHOUSE - DAY"]]);
  await runCommand(page, "dialogue.review");
  await expect(dialog().getByText("Write some dialogue to see it here.")).toBeVisible();
  await expect(dialog().getByRole("combobox")).toHaveCount(0);
  await expect(dialog().getByRole("searchbox")).toHaveCount(0);
});
