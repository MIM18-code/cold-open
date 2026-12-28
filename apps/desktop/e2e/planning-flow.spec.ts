// Getting from a plan to the page and back: jumps from the planning views, Fit in the Story Map, where Cards and
// Outline open, and one idea carried from a Brainstorm note to a beat to a scene's synopsis.
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

const COUNT = 90;
/** Ninety one-page scenes, as a file: a script with a path has a remembered place, which must not win over a jump. */
function longScript(): string {
  const scenes = Array.from({ length: COUNT }, (_, n) => [
    `INT. LOCKER ROOM ${n + 1} - ${n % 2 ? "NIGHT" : "DAY"}`,
    ...Array.from({ length: 6 }, () => ["Steam climbs the tiles and the far shower runs with nobody under it.", "KIT\nYou left it on again."]).flat(),
  ].join("\n\n"));
  const path = join(mkdtempSync(join(tmpdir(), "cold-open-plan-")), "Lockers.fountain");
  writeFileSync(path, scenes.join("\n\n"));
  return path;
}

type App = Awaited<ReturnType<typeof launch>>;
async function withScript(run: (page: Page, app: App) => Promise<void>): Promise<void> {
  const app = await launch(), { electronApp, page } = app;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await electronApp.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as never; }, longScript());
    await runCommand(page, "file.open");
    await expect(page.locator(".editor-t-sceneHeading")).toHaveCount(COUNT);
    await run(page, app);
    expect(errors).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
}
const setView = (page: Page, id: string) => page.evaluate((view) => (window as any).__app.setView(view), id);
/** Put the caret in a scene and wait until the place is saved, as it is when a writer has clicked there. */
const caretTo = (page: Page, scene: number) => page.evaluate((n) => {
  const a = (window as any).__app, headings = a.session.script().paragraphs.filter((p: any) => p.type === "sceneHeading");
  a.editor.revealParagraph(headings[n - 1].id, { select: true });
}, scene);
const place = (page: Page) => page.evaluate(() => {
  const a = (window as any).__app, id = a.editor?.currentParagraphId();
  if (!id) return null;
  const text = a.session.doc.paragraph(id).runs.map((r: any) => r.text).join("");
  const scroll = document.querySelector(".editor-scroll")!.getBoundingClientRect();
  const at = a.editor.view.nodeDOM(a.editor.view.state.selection.$head.before()).getBoundingClientRect();
  return { text, shown: at.top >= scroll.top && at.bottom <= scroll.bottom, listed: document.querySelector(".navigator-row.on")?.textContent ?? "" };
});

test("every planning view opens the script on the scene it was asked for", async () => {
  await withScript(async (page) => {
    await caretTo(page, 2);
    await expect.poll(() => page.evaluate(() => Object.keys((window as any).__app.settings).some((key) => key.startsWith("workspace.position.")))).toBe(true);
    // Frames come late on a busy Mac. Anything that puts the old place back on one must not win over the jump.
    await page.evaluate(() => {
      const frame = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (run) => +setTimeout(() => frame(run), 350) as number;
    });
    const settled = async (text: string) => {
      await page.waitForSelector(".editor-pm");
      await page.waitForTimeout(900);
      expect(await place(page)).toEqual({ text, shown: true, listed: expect.stringContaining(text.replace(/^INT\. | - .*$/g, "")) });
    };

    await setView(page, "beats");
    await page.getByRole("button", { name: "New beat", exact: true }).first().click();
    await page.keyboard.type("Keys");
    await page.keyboard.press("Enter");
    await page.getByLabel("Scene for Keys").selectOption({ index: 60 });
    await page.getByRole("button", { name: "Go to linked scene" }).click();
    await settled("INT. LOCKER ROOM 60 - NIGHT");

    await setView(page, "outline");
    await page.getByRole("button", { name: "INT. LOCKER ROOM 12 - NIGHT" }).click();
    await settled("INT. LOCKER ROOM 12 - NIGHT");

    await setView(page, "cards");
    await page.getByRole("article", { name: "INT. LOCKER ROOM 81 - DAY" }).focus();
    await page.keyboard.press("Enter");
    await settled("INT. LOCKER ROOM 81 - DAY");

    await setView(page, "storyMap");
    await page.getByRole("button", { name: /^Scene 33 / }).click();
    await settled("INT. LOCKER ROOM 33 - DAY");

    await setView(page, "storyMap");
    await page.getByRole("button", { name: /^KIT, scene 70,/ }).click();
    await settled("INT. LOCKER ROOM 70 - NIGHT");

    // Leaving without a jump still comes back to the same place.
    await setView(page, "cards");
    await setView(page, "script");
    await settled("INT. LOCKER ROOM 70 - NIGHT");
  });
});

test("Fit shows both ends of the script whatever scene is selected", async () => {
  await withScript(async (page, { electronApp }) => {
    for (const [width, scene] of [[1280, 80], [900, 90]] as const) {
      await electronApp.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]!.setContentSize(w, 760), width);
      await setView(page, "script");
      await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
      await caretTo(page, scene);
      await setView(page, "storyMap");
      const area = page.locator(".story-map-scroll");
      await expect(page.locator(".story-map-block.on")).toHaveAttribute("aria-label", new RegExp(`^Scene ${scene} `));
      for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Zoom in" }).click();
      expect(await area.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await expect.poll(() => area.evaluate((el) => {
        const box = el.getBoundingClientRect(), blocks = [...el.querySelectorAll(".story-map-block")].map((b) => b.getBoundingClientRect());
        const gutter = el.querySelector(".story-map-gutter")!.getBoundingClientRect().right;
        return { left: el.scrollLeft, overflow: el.scrollWidth - el.clientWidth, first: blocks[0]!.left >= gutter - 1, last: blocks.at(-1)!.right <= box.right };
      })).toEqual({ left: 0, overflow: 0, first: true, last: true });
    }
  });
});

test("Cards and Outline open on the caret's scene and then keep their own scrolling", async () => {
  await withScript(async (page) => {
    for (const [view, scroller] of [["cards", ".cards-scroll"], ["outline", ".outline-scroll"]] as const) {
      await setView(page, "script");
      await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
      await caretTo(page, 60);
      await setView(page, view);
      const area = page.locator(scroller), current = area.locator('[aria-current="true"]');
      await expect(current).toHaveCount(1);
      await expect(current).toContainText("LOCKER ROOM 60 ");
      await expect(current).toBeInViewport({ ratio: 1 });
      // The scene just before the row it is in shows too.
      const offset = await current.evaluate((row, selector) => row.getBoundingClientRect().top - document.querySelector(selector)!.getBoundingClientRect().top, scroller);
      expect(offset).toBeGreaterThan(60);

      // The writer can switch views before Chromium delivers the last scroll event.
      await area.evaluate((el) => {
        el.scrollTop = 40;
        (window as any).__app.setView("script");
      });
      await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
      await setView(page, view);
      await expect(area).toBeVisible();
      const restored = await area.evaluate(el => new Promise<number>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.scrollTop)));
      }));
      expect(restored).toBe(40);

      await setView(page, "script");
      await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
      await caretTo(page, 61);
      await setView(page, view);
      await expect(current).toContainText("LOCKER ROOM 61 ");
      await expect(current).toBeInViewport({ ratio: 1 });
    }
  });
});

test("a Brainstorm note becomes a beat, and the beat a scene's synopsis, one undo at a time", async () => {
  await withScript(async (page) => {
    const undo = () => page.evaluate(() => { (window as any).__app.session.undo.undo(); });
    const synopses = () => page.evaluate(() => (window as any).__app.session.script().paragraphs.filter((p: any) => p.type === "synopsis").map((p: any) => p.runs[0].text));
    await setView(page, "brainstorm");
    await expect(page.getByRole("textbox", { name: "New note" })).toBeFocused();
    await page.keyboard.type("The girl keeps the keys");
    await page.keyboard.press("ControlOrMeta+Enter");
    const note = page.locator(".brainstorm-list .note-item");
    await expect(note).toHaveCount(1);
    // The sentence comes first. One writer needs no name, and no time shows seconds.
    expect(await note.evaluate((el) => el.firstElementChild!.textContent)).toBe("The girl keeps the keys");
    await expect(note.locator(".note-meta")).toHaveText("just now");
    expect(await note.locator("time").getAttribute("title")).not.toMatch(/:\d\d:\d\d/);
    const actions = note.locator(".note-actions");
    await expect(actions).toHaveCSS("opacity", "0");
    await note.focus();
    await expect(actions).toHaveCSS("opacity", "1");

    await note.getByRole("button", { name: "Make beat" }).click();
    await expect(note.getByRole("button", { name: "Make beat" })).toHaveCount(0);
    await undo();
    await expect(note.getByRole("button", { name: "Make beat" })).toHaveCount(1);
    await expect(note).toHaveCount(1);
    await note.getByRole("button", { name: "Make beat" }).click();
    await note.getByRole("button", { name: "Beat", exact: true }).click();

    const beat = page.getByRole("article", { name: "The girl keeps the keys" });
    await expect(beat).toBeFocused();
    await expect(beat.getByLabel("Text of The girl keeps the keys")).toHaveValue("The girl keeps the keys");
    await expect(beat.getByRole("button", { name: "Use as synopsis" })).toHaveCount(0);
    await beat.getByLabel("Scene for The girl keeps the keys").selectOption({ index: 3 });
    await beat.getByRole("button", { name: "Use as synopsis" }).click();
    await expect(beat.getByRole("button", { name: "Use as synopsis" })).toHaveCount(0);
    expect(await synopses()).toEqual(["The girl keeps the keys"]);
    await undo();
    expect(await synopses()).toEqual([]);
    await expect(beat.getByRole("button", { name: "Use as synopsis" })).toHaveCount(1);

    await beat.getByRole("button", { name: /^Note behind/ }).click();
    await expect(note).toBeFocused();

    // Two people in the notes: now each one is named.
    await page.evaluate(() => {
      const a = (window as any).__app, [key, value] = [...a.session.doc.meta.entries()].find(([k, v]: [string, any]) => k.startsWith("workbench.record.") && v.kind === "note") as [string, any];
      a.session.edit(() => a.session.doc.meta.set(`${key}x`, { ...value, id: `${value.id}x`, text: "What if she drives?", author: "Dana" }));
    });
    await expect(note.filter({ hasText: "What if she drives?" }).locator(".note-meta")).toContainText("Dana");
    await expect(note.filter({ hasText: "The girl keeps" }).locator(".note-meta")).toContainText("Writer");
  });
});
