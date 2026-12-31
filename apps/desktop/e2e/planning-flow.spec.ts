// Getting from a plan to the page and back: jumps from the planning views, Fit in the Story Map, where Cards and
// Outline open, and one idea carried from a Brainstorm note to a beat to a scene's synopsis.
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SYNC } from "../src/shared/channels/sync.ts";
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
    await expect(note.filter({ hasText: "The girl keeps" }).locator(".note-meta")).toContainText(
      await page.evaluate((channel) => (window as any).desktop.invoke(channel), SYNC.userName));
  });
});

const editorBack = (page: Page) => expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
/** Two frames, for a view that puts its scrolling back on arrival. */
const frames = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

test("a beat keeps a lane left by the keyboard, drags straight after one is typed, and follows a board that scrolls", async () => {
  await withScript(async (page) => {
    const canvas = () => page.evaluate(() => {
      const { meta } = (window as any).__app.session.doc;
      const { x, y, lane } = meta.get([...meta.keys()].find((key: string) => key.startsWith("workbench.canvas.")));
      return { x, y, lane };
    });
    const lane = page.getByLabel("Lane for Keys"), grip = page.getByRole("button", { name: "Move beat Keys" }), area = page.locator(".beats-scroll");
    const toasts = () => page.evaluate(() => (window as any).__app.ui.toasts.map((toast: any) => toast.message));
    await setView(page, "beats");
    await page.getByRole("button", { name: "New beat", exact: true }).first().click();
    await page.keyboard.type("Keys");
    await page.keyboard.press("Enter");
    await lane.click();
    await page.keyboard.type("Love");
    await setView(page, "cards");
    await expect(page.locator(".cards-card").first()).toBeVisible();
    expect((await canvas()).lane).toBe("Love");
    await setView(page, "beats");
    await expect(lane).toHaveValue("Love");

    // The drag starts from the lane still being typed, so nobody else seems to have moved the beat.
    const start = await canvas();
    await lane.click();
    await page.keyboard.press("Meta+ArrowRight");
    await page.keyboard.type(" story");
    let box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 105, box.y + 45, { steps: 5 });
    await page.mouse.up();
    expect(await canvas()).toEqual({ x: start.x + 100, y: start.y + 40, lane: "Love story" });
    expect(await toasts()).toEqual([]);

    // The wheel turns under a held card: it stays under the pointer.
    box = (await grip.boundingBox())!;
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 65, box.y + 105, { steps: 5 });
    await page.mouse.wheel(0, 300);
    await expect.poll(() => area.evaluate((el) => el.scrollTop)).toBe(300);
    await expect.poll(async () => Math.round((await grip.boundingBox())!.y)).toBe(Math.round(box.y + 100));
    // Held at the right edge, the board comes along.
    const right = await area.evaluate((el) => el.getBoundingClientRect().right);
    await page.mouse.move(right - 5, box.y + 105, { steps: 5 });
    await expect.poll(() => area.evaluate((el) => el.scrollLeft)).toBeGreaterThan(400);
    await page.mouse.up();
    const placed = await canvas(), scrolled = await area.evaluate((el) => el.scrollLeft);
    expect(placed.y).toBe(start.y + 40 + 100 + 300);
    expect(placed.x).toBeGreaterThan(start.x + 400);
    await page.waitForTimeout(200);
    expect(await area.evaluate((el) => el.scrollLeft)).toBe(scrolled);
    expect(await toasts()).toEqual([]);

    // The board comes back where it was, at the same zoom, unless a note's link asks for one beat.
    await page.getByLabel("Board zoom").selectOption("0.75");
    await area.evaluate((el) => { el.scrollTo(1200, 800); });
    await setView(page, "script");
    await editorBack(page);
    await setView(page, "beats");
    await expect(page.getByLabel("Board zoom")).toHaveValue("0.75");
    expect(await area.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([1200, 800]);
    // The list has its own scrolling.
    await page.getByRole("button", { name: "List", exact: true }).click();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    expect(await area.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([1200, 800]);
  });
});

test("the board stops scrolling when a co-writer removes the beat being held at its edge", async () => {
  await withScript(async (page) => {
    const area = page.locator(".beats-scroll"), left = () => area.evaluate((el) => el.scrollLeft);
    await setView(page, "beats");
    await page.getByRole("button", { name: "New beat", exact: true }).first().click();
    await page.keyboard.type("Keys");
    await page.keyboard.press("Enter");
    const box = (await page.getByRole("button", { name: "Move beat Keys" }).boundingBox())!;
    // Just inside the edge, the board moves slowly and has a long way left to go.
    const right = await area.evaluate((el) => el.getBoundingClientRect().right);
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(right - 32, box.y + 105, { steps: 5 });
    await expect.poll(left).toBeGreaterThan(20);
    await page.evaluate(() => {
      const { doc } = (window as any).__app.session;
      doc.ydoc.transact(() => {
        for (const key of [...doc.meta.keys()]) if (/^workbench\.(record|canvas)\./.test(key)) doc.meta.delete(key);
      }, "co-writer");
    });
    await expect(page.locator(".beats-card")).toHaveCount(0);
    await frames(page);
    const stopped = await left();
    await page.waitForTimeout(200);
    expect(await left()).toBe(stopped);
    await page.mouse.up();
  });
});

test("a new outline section takes typing at once, and collapsed sections stay collapsed", async () => {
  await withScript(async (page) => {
    const scenes = page.locator(".outline-scene"), sections = page.locator(".outline-section");
    const collapse = page.getByRole("button", { name: "Collapse all" }), expand = page.getByRole("button", { name: "Expand all" });
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => [[0, "one", "ACT ONE"], [631, "two", "ACT TWO"]].forEach(([at, id, text]) => session.doc.insertParagraph(at, { id, type: "section", depth: 1, runs: [{ text }] })));
    });
    await setView(page, "outline");
    await expect(sections).toHaveCount(2);
    const waited = await page.evaluate(() => new Promise<number>((resolve) => {
      const add = [...document.querySelectorAll<HTMLElement>(".plan-controls button")].find((button) => button.textContent === "Add section")!;
      const from = performance.now();
      document.addEventListener("focusin", () => resolve(performance.now() - from), { once: true });
      add.click();
    }));
    expect(waited).toBeLessThan(130);
    await page.keyboard.type("ACT THREE");
    await page.keyboard.press("Enter");
    await expect(sections.last().getByLabel("Section title")).toHaveValue("ACT THREE");
    await expect(sections).toHaveCount(3);

    await collapse.click();
    await expect(scenes).toHaveCount(0);
    await expect(collapse).toBeDisabled();
    await setView(page, "script");
    await editorBack(page);
    await runCommand(page, "plan.outline");
    await expect(sections).toHaveCount(3);
    await expect(scenes).toHaveCount(0);
    await setView(page, "outline");
    await expect(expand).toBeEnabled();
    await expect(scenes).toHaveCount(0);

    // A collapsed section that is removed leaves nothing collapsed.
    await expand.click();
    await sections.first().getByLabel("Collapse section").click();
    await sections.first().getByLabel("Remove section").click();
    await expect(sections).toHaveCount(2);
    await expect(scenes).toHaveCount(COUNT);
    await expect(collapse).toBeEnabled();
    await expect(expand).toBeDisabled();
  });
});

test("the outline opens the collapsed sections around the caret's scene once the caret has moved there", async () => {
  await withScript(async (page) => {
    const current = page.locator('.outline-scene[aria-current="true"]'), scenes = page.locator(".outline-scene");
    await page.evaluate(() => {
      const { session } = (window as any).__app;
      const headings = session.script().paragraphs.flatMap((p: any, at: number) => p.type === "sceneHeading" ? [at] : []);
      session.edit(() => ([[60, "three", "SEQUENCE", 2], [40, "two", "ACT TWO", 1], [0, "one", "ACT ONE", 1]] as const).forEach(([scene, id, text, depth]) =>
        session.doc.insertParagraph(headings[scene], { id, type: "section", depth, runs: [{ text }] })));
    });
    await caretTo(page, 2);
    await setView(page, "outline");
    await page.getByRole("button", { name: "Collapse all" }).click();
    await expect(scenes).toHaveCount(0);

    await setView(page, "script");
    await editorBack(page);
    await caretTo(page, 80);
    await setView(page, "outline");
    await expect(current).toContainText("LOCKER ROOM 80 ");
    await expect(current).toBeInViewport({ ratio: 1 });
    // Both sections around it are open. The first act stays collapsed.
    await expect(scenes).toHaveCount(50);

    // Collapsed over the caret's own scene, a section stays collapsed until the caret moves.
    await page.locator('[data-section-id="two"]').getByLabel("Collapse section").click();
    await expect(scenes).toHaveCount(0);
    await setView(page, "script");
    await editorBack(page);
    await setView(page, "outline");
    await expect(page.locator(".outline-section")).toHaveCount(2);
    await expect(scenes).toHaveCount(0);
  });
});

test("Cards keeps the scenes in view beside the script, expanded, and at another card size", async () => {
  await withScript(async (page) => {
    const area = page.locator(".cards-scroll");
    /** The first card shown whole. */
    const first = () => area.evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      return [...el.querySelectorAll<HTMLElement>(".cards-card")].findIndex((card) => card.getBoundingClientRect().top >= top) + 1;
    });
    const near = async (scene: number) => { const now = await first(); expect(now).toBeGreaterThan(scene - 8); expect(now).toBeLessThanOrEqual(scene); };
    await caretTo(page, 1);
    await setView(page, "cards");
    await expect(page.locator(".cards-card")).toHaveCount(COUNT);
    await page.locator(".cards-card").nth(59).evaluate((card) => card.scrollIntoView({ block: "start" }));
    await frames(page);
    const scene = await first();
    expect(scene).toBeGreaterThan(50);
    await page.getByRole("button", { name: "Show beside script" }).click();
    await expect(page.locator(".plan-beside .cards-card")).toHaveCount(COUNT);
    await frames(page);
    await near(scene);
    await page.getByRole("button", { name: "Expand Cards" }).click();
    await expect(page.locator(".plan-beside")).toHaveCount(0);
    await frames(page);
    await near(scene);
    for (const size of ["Large", "Small", "Medium"]) {
      const before = await first();
      await page.getByRole("button", { name: size, exact: true }).click();
      await near(before);
    }
  });
});

test("the Story Map comes back at its zoom and place, and goes to the caret's scene once that has changed", async () => {
  await withScript(async (page) => {
    const area = page.locator(".story-map-scroll"), left = () => area.evaluate((el) => el.scrollLeft);
    const back = async () => { await setView(page, "storyMap"); await expect(page.locator(".story-map-block.on")).toHaveCount(1); await frames(page); };
    await caretTo(page, 5);
    await back();
    for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Zoom in" }).click();
    await area.evaluate((el) => { el.scrollLeft = 900; });
    const width = await area.evaluate((el) => el.scrollWidth);
    await setView(page, "script");
    await editorBack(page);
    await back();
    expect(await area.evaluate((el) => el.scrollWidth)).toBe(width);
    expect(await left()).toBe(900);

    await setView(page, "script");
    await editorBack(page);
    await caretTo(page, 80);
    await back();
    expect(await left()).toBeGreaterThan(1200);

    // Fit and the same zoom again still finds the caret's scene.
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    expect(await left()).toBe(0);
    for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Zoom in" }).click();
    expect(await left()).toBeGreaterThan(1200);
  });
});

test("the Story Map comes back with its whole cast showing, scrolled where it was", async () => {
  await withScript(async (page) => {
    await page.evaluate(() => {
      const { session } = (window as any).__app, last = session.script().paragraphs.length;
      session.edit(() => Array.from({ length: 60 }, (_, n) => [["character", `EXTRA ${String.fromCharCode(65 + n % 26, 65 + Math.floor(n / 26))}`], ["dialogue", "Here."]]).flat()
        .forEach(([type, text], n) => session.doc.insertParagraph(last + n, { id: `x${n}`, type, runs: [{ text }] })));
    });
    const area = page.locator(".story-map-scroll"), rows = page.locator(".presence-row[data-character]");
    await setView(page, "storyMap");
    await page.getByRole("button", { name: "Show all 61 characters" }).click();
    await expect(rows).toHaveCount(61);
    await area.evaluate((el) => { el.scrollTop = 700; });
    expect(await area.evaluate((el) => el.scrollTop)).toBe(700);
    await setView(page, "script");
    await editorBack(page);
    await setView(page, "storyMap");
    await expect(rows).toHaveCount(61);
    await frames(page);
    expect(await area.evaluate((el) => el.scrollTop)).toBe(700);
  });
});
