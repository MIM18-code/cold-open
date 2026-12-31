// New Scene at Selection: the "New scene here" button beside a selection in the Script view and the Script menu
// command, driven through the built app with its window hidden.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import { close, launch, runCommand } from "./helpers.ts";

type Row = [id: string, type: string, text: string];
const SCRIPT: Row[] = [
  ["s1", "sceneHeading", "INT. KITCHEN - DAY"],
  ["a1", "action", "Mara pours coffee. The kettle screams on the stove."],
  ["c1", "character", "MARA"],
  ["d1", "dialogue", "Not now, not ever."],
  ["s2", "sceneHeading", "EXT. ROAD - NIGHT"],
  ["a2", "action", "The car stops here."],
];
// "Mara pours coffee. " is 19 characters: the second sentence starts at 19.
const SECOND = 19;

let electronApp: ElectronApplication, page: Page;
test.beforeEach(async () => {
  ({ electronApp, page } = await launch());
  await page.evaluate((rows) => {
    const app = (window as any).__app;
    const paragraphs = rows.map(([id, type, text]) => ({ id, type, runs: [{ text }], ...(type === "sceneHeading" ? { sceneId: id } : {}) }));
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    app.session.undo.clear();
  }, SCRIPT);
});
test.afterEach(async () => close(electronApp, page));

const button = () => page.getByRole("button", { name: "New scene here" });
const script = () => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")]));
const enabled = () => page.evaluate(() => { const app = (window as any).__app; return app.commands.find((c: any) => c.id === "scenes.newAtSelection").enabled(app); });
const caret = () => page.evaluate(() => (window as any).__app.editor.getSelection());
async function select(anchor: [string, number], head: [string, number]): Promise<void> {
  await page.evaluate(({ anchor, head }) => {
    const editor = (window as any).__app.editor;
    editor.focus();
    editor.setSelection({ paragraphId: anchor[0], offset: anchor[1] }, { paragraphId: head[0], offset: head[1] });
  }, { anchor, head });
}
/** Where a character of the script is drawn, for real mouse input. */
async function point(text: string, offset: number): Promise<{ x: number; y: number }> {
  return page.evaluate(({ text, offset }) => {
    const walker = document.createTreeWalker(document.querySelector(".editor-pm")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at + offset);
      range.setEnd(node, at + offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + 1, y: rect.top + rect.height / 2 };
    }
    throw new Error(`No "${text}" in the script.`);
  }, { text, offset });
}

test("the button shows for a passage in a scene, not one word, another scene or a drag, and goes away on Escape and typing", async () => {
  await select(["a1", SECOND], ["d1", 8]);
  await expect(button()).toBeVisible();
  expect(await enabled()).toBe(true);
  // It stands in the margin beside the line the selection starts on.
  const start = await point("The kettle", 0), text = await point("Mara pours", 0), box = (await button().boundingBox())!;
  expect(Math.abs(box.y + box.height / 2 - start.y)).toBeLessThan(2);
  expect(box.x + box.width).toBeLessThan(text.x);

  await select(["a1", SECOND + 4], ["a1", SECOND + 10]);
  await expect(button()).toHaveCount(0);
  expect(await enabled()).toBe(false);
  await select(["d1", 0], ["a2", 7]);
  await expect(button()).toHaveCount(0);
  expect(await enabled()).toBe(false);
  await select(["s1", 0], ["a1", 10]);
  await expect(button()).toHaveCount(0);

  await select(["a1", SECOND], ["a1", 40]);
  await expect(button()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button()).toHaveCount(0);
  expect(await caret()).toEqual({ anchor: { paragraphId: "a1", offset: SECOND }, head: { paragraphId: "a1", offset: 40 } });
  // Selecting more brings it back.
  await page.keyboard.press("Shift+ArrowRight");
  await expect(button()).toBeVisible();
  await page.keyboard.type("x");
  await expect(button()).toHaveCount(0);
  await runCommand(page, "editor.undo");

  // Dragging out a selection with the mouse: nothing until the button comes up. (A press inside the old
  // selection would drag that text instead, so the caret goes elsewhere first.)
  await select(["a2", 0], ["a2", 0]);
  const from = await point("The kettle", 0), to = await point("stove", 2);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, to.y, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await expect.poll(async () => (await caret()).head.offset).toBeGreaterThan(SECOND + 20);
  await expect(button()).toHaveCount(0);
  await page.mouse.up();
  await expect(button()).toBeVisible();
});

test("the button splits a paragraph at a mid-paragraph start, the caret takes a typed heading with SmartType, and one Undo takes it back", async () => {
  const before = await script();
  await select(["a1", SECOND], ["d1", 8]);
  await button().click();
  await expect(button()).toHaveCount(0);
  expect(await script()).toEqual([
    ["sceneHeading", "INT. KITCHEN - DAY"],
    ["action", "Mara pours coffee. "],
    ["sceneHeading", ""],
    ["action", "The kettle screams on the stove."],
    ["character", "MARA"],
    ["dialogue", "Not now, not ever."],
    ["sceneHeading", "EXT. ROAD - NIGHT"],
    ["action", "The car stops here."],
  ]);
  const heading = await page.evaluate(() => (window as any).__app.session.script().paragraphs[2].id);
  expect(await caret()).toEqual({ anchor: { paragraphId: heading, offset: 0 }, head: { paragraphId: heading, offset: 0 } });

  // Undo takes the whole change back in one step and gives the selection back.
  await runCommand(page, "editor.undo");
  expect(await script()).toEqual(before);
  expect(await caret()).toEqual({ anchor: { paragraphId: "a1", offset: SECOND }, head: { paragraphId: "d1", offset: 8 } });
  await expect(button()).toBeVisible();

  await button().click();
  await page.keyboard.type("ext");
  await expect(page.locator(".editor-smarttype")).toContainText("EXT.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("KETTLE");
  expect((await script())[2]).toEqual(["sceneHeading", "EXT. KETTLE"]);
});

test("New Scene at Selection in the Script menu puts the heading before the paragraph a selection starts at", async () => {
  await select(["c1", 0], ["d1", 7]);
  // The menu item the renderer sends to the main process: in the Script menu, enabled for this selection.
  expect(await page.evaluate(() => (window as any).__app.commands.find((c: any) => c.id === "scenes.newAtSelection")?.menu)).toBe("Script");
  expect(await enabled()).toBe(true);
  const ids = await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.id));
  await runCommand(page, "scenes.newAtSelection");
  const after = await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => [p.id, p.type]));
  expect(after.map(([id]: string[]) => id).filter((id: string) => ids.includes(id))).toEqual(ids);
  expect(after[3]).toEqual(["c1", "character"]);
  expect(after[2][1]).toBe("sceneHeading");
  expect((await caret()).head).toEqual({ paragraphId: after[2][0], offset: 0 });
});

test("a draft with locked scene numbers is refused with the scene operations message and nothing changes", async () => {
  await runCommand(page, "revisions.lockScenes");
  const before = await script();
  await select(["a1", SECOND], ["d1", 8]);
  await button().click();
  await expect(page.locator(".toast-error")).toContainText("turn off Production > Lock Scene Numbers");
  expect(await script()).toEqual(before);
});

test("the button goes away when the script loses focus and leaves Escape to the control that has it", async () => {
  await select(["a1", SECOND], ["d1", 8]);
  await expect(button()).toBeVisible();
  const filter = page.getByPlaceholder("Filter scenes");
  await filter.evaluate((input) => input.addEventListener("keydown", (event) => { if ((event as KeyboardEvent).key === "Escape") (window as any).escapes = ((window as any).escapes ?? 0) + 1; }));
  await filter.focus();
  await expect(button()).toHaveCount(0);
  await filter.press("Escape");
  expect(await page.evaluate(() => (window as any).escapes)).toBe(1);
  // Back in the script, with the same selection, it comes back.
  await page.evaluate(() => (window as any).__app.editor.focus());
  expect(await caret()).toEqual({ anchor: { paragraphId: "a1", offset: SECOND }, head: { paragraphId: "d1", offset: 8 } });
  await expect(button()).toBeVisible();
});

test("the button covers no words and stays on the page at any zoom, window width and text size", async () => {
  const long = "The kettle screams on the stove while Mara counts the cracks in the ceiling and the rain keeps coming down over the valley below. ";
  await page.evaluate((text) => {
    const app = (window as any).__app, runs = (value: string) => [{ text: value }];
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "s1", type: "sceneHeading", sceneId: "s1", sceneNumber: "101", runs: runs("INT. KITCHEN - DAY") },
      { id: "a1", type: "action", runs: runs(text.repeat(3)) },
      { id: "c1", type: "character", dual: { block: "dd", side: 1 }, runs: runs("MARA") },
      { id: "d1", type: "dialogue", dual: { block: "dd", side: 1 }, runs: runs("Not now, not ever. I said it once and I will say it again.") },
      { id: "c2", type: "character", dual: { block: "dd", side: 2 }, runs: runs("ELI") },
      { id: "d2", type: "dialogue", dual: { block: "dd", side: 2 }, runs: runs("Then say it to me and not to the wall.") },
      { id: "a2", type: "action", runs: runs(text) },
    ] }));
  }, long);
  for (const [width, size] of [[1280, "normal"], [760, "normal"], [760, "large"]] as const) {
    await electronApp.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]!.setContentSize(w, 800), width);
    for (const zoom of ["fit", 0.5, 1, 1.5]) {
      await page.evaluate(({ zoom, size }) => {
        const app = (window as any).__app;
        app.setSetting("appearance.uiSize", size);
        app.setSetting("editor.zoomMode", zoom === "fit" ? "fit" : "fixed");
        if (zoom !== "fit") app.setSetting("editor.zoom", zoom);
      }, { zoom, size });
      for (const [from, to] of [[["a1", 20], ["a1", 90]], [["d1", 4], ["a2", 9]], [["d2", 5], ["a2", 9]]] as const) {
        await select([...from], [...to]);
        await page.waitForTimeout(80);
        const where = `${from[0]} at ${width}, ${zoom}, ${size}`;
        await expect.poll(() => page.evaluate((id) => {
          const el = document.querySelector(".scene-split-float"), start = document.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect();
          const area = document.querySelector(".editor-scroll")!.getBoundingClientRect();
          // The start of a wide page can be off to the side in a narrow window.
          if (!el) return (window as any).__app.editor.selectionRectAt((window as any).__app.editor.getSelection().anchor) ? "missing" : "clear";
          const box = el.getBoundingClientRect(), sheet = document.querySelector(".editor-sheet")!.getBoundingClientRect();
          if (box.left < Math.max(sheet.left, area.left) || box.bottom < start.top) return "off the page";
          const walker = document.createTreeWalker(document.querySelector(".editor-pm")!, NodeFilter.SHOW_TEXT), range = document.createRange();
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            range.selectNodeContents(node);
            for (const r of range.getClientRects()) if (r.left < box.right && r.right > box.left && r.top < box.bottom && r.bottom > box.top) return `over "${node.textContent!.slice(0, 20)}"`;
          }
          return "clear";
        }, from[0]), where).toBe("clear");
      }
    }
  }
});
