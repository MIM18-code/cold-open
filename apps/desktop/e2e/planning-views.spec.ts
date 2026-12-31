// The planning views as the writer uses them: Beats as one board-or-list view, the outline's rows, and the character
// chart under the story map, including on a feature-length script.
import { expect, test, type Page } from "@playwright/test";

import { close, launch, runCommand } from "./helpers.ts";

interface Spec {
  id: string;
  type: string;
  text: string;
}

const NAMES = ["NELL", "VERN", "MARA", "DANA", "MILO", "VEGA", "OTTO", "IRIS", "HUGO", "WREN", "ABEL", "CORA", "DREW", "ESME", "FINN",
  "GRETA", "IVAN", "JUNE", "KNOX", "LENA", "MOSS", "NICO", "OPAL", "PIKE", "QUINN", "ROSA", "SAUL", "TESS", "UMA", "YALE"];

/** Four scenes. Nell speaks in the first and last and is seen in the second; the third is dialogue only. */
const short: Spec[] = [
  { id: "s1", type: "sceneHeading", text: "INT. OFFICE - DAY" },
  { id: "a1", type: "action", text: "A phone rings out." },
  { id: "c1", type: "character", text: "NELL" }, { id: "d1", type: "dialogue", text: "Leave it." },
  { id: "s2", type: "sceneHeading", text: "EXT. YARD - NIGHT" },
  { id: "y2", type: "synopsis", text: "Nell watches the shed." },
  { id: "a2", type: "action", text: "Nell stands by the fence." },
  { id: "s3", type: "sceneHeading", text: "INT. SHED - NIGHT" },
  { id: "c3", type: "character", text: "VERN" }, { id: "d3", type: "dialogue", text: "Who's there?" },
  { id: "c3b", type: "character", text: "VERN" }, { id: "d3b", type: "dialogue", text: "Hello?" },
  { id: "s4", type: "sceneHeading", text: "EXT. ROAD - DAWN" },
  { id: "a4", type: "action", text: "Dust." },
  { id: "c4", type: "character", text: "NELL" }, { id: "d4", type: "dialogue", text: "Drive." },
];

/** About 120 pages: 120 scenes, 30 characters, three of them speaking in each scene. */
function feature(): Spec[] {
  return Array.from({ length: 120 }, (_, n): Spec[] => [
    { id: `s${n}`, type: "sceneHeading", text: `${n % 2 ? "EXT" : "INT"}. LOCATION ${n} - ${n % 3 ? "DAY" : "NIGHT"}` },
    ...Array.from({ length: 9 }, (_, i): Spec[] => [
      { id: `a${n}-${i}`, type: "action", text: "Rain moves across the yard and rattles the loose sheet of iron over the door." },
      { id: `c${n}-${i}`, type: "character", text: NAMES[(n * 7 + (i % 3) * 11) % 30]! },
      { id: `d${n}-${i}`, type: "dialogue", text: "Nobody asked you to come out here." },
    ]).flat(),
  ]).flat();
}

async function loadScript(page: Page, specs: Spec[]): Promise<void> {
  await page.evaluate((list) => {
    const app = (window as any).__app;
    const paragraphs = list.map((p: Spec) => ({ id: p.id, type: p.type, runs: [{ text: p.text }], ...(p.type === "sceneHeading" ? { sceneId: p.id } : {}) }));
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    app.session.undo.clear();
  }, specs);
}
const setView = (page: Page, id: string) => page.evaluate((view) => (window as any).__app.setView(view), id);
const currentView = (page: Page) => page.evaluate(() => (window as any).__app.ui.view as string);
const beats = (page: Page) => page.evaluate(() => {
  const { meta } = (window as any).__app.session.doc;
  return [...meta.entries()].filter(([key, value]: [string, any]) => key.startsWith("workbench.record.") && value.kind === "beat")
    .map(([, value]: [string, any]) => ({ title: value.title, text: value.text, ...meta.get(`workbench.canvas.${value.id}`), revision: undefined }));
});

async function withApp(run: (page: Page) => Promise<void>): Promise<void> {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await run(page);
    expect(errors).toEqual([]);
  } finally {
    await close(electronApp, page);
  }
}

test("Fit Width keeps the entire page beside Plan and remembers the writer's width when there is room", async () => {
  const { electronApp, page } = await launch();
  try {
    const size = async (width: number) => {
      await electronApp.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]!.setContentSize(w, 700), width);
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
    };
    await loadScript(page, [...short, { id: "finish", type: "transition", text: "SMASH CUT TO:" }]);
    await size(1280);
    await runCommand(page, "editor.zoomFit");
    await runCommand(page, "plan.cards");
    const plan = page.getByRole("region", { name: "Plan beside script" });
    const resize = page.getByRole("separator", { name: "Resize right sidebar" });
    await expect(plan).toBeVisible();
    await resize.press("ArrowLeft");
    await expect(resize).toHaveAttribute("aria-valuenow", "432");
    const scroller = page.locator(".editor-scroll");
    const overflow = () => scroller.evaluate(el => el.scrollWidth - el.clientWidth);
    await size(900);
    await expect(resize).not.toHaveAttribute("aria-valuenow", "432");
    await expect.poll(overflow).toBe(0);
    const narrow = await resize.getAttribute("aria-valuenow");
    expect(Number(narrow)).toBeGreaterThanOrEqual(280);
    expect(Number(narrow)).toBeLessThan(400);
    await expect(resize).toHaveAttribute("aria-valuemax", String(narrow));
    await resize.press("End"); // Already at the window limit. Keep the wider preference.
    await expect(plan.getByRole("button", { name: "Storyboard", exact: true })).toBeInViewport();
    await expect.poll(() => plan.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await size(1280);
    await expect(resize).toHaveAttribute("aria-valuenow", "432");
    await expect.poll(overflow).toBe(0);
  } finally { await close(electronApp, page); }
});

test("Cards, Outline and Beats work beside the same open page, including keyboard navigation and Undo", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    await setView(page, "cards");
    await page.getByRole("button", { name: "Show beside script" }).click();
    const plan = page.getByRole("region", { name: "Plan beside script" });
    await expect(plan).toBeVisible();
    await expect(page.locator(".editor-pm")).toHaveCount(1);
    await expect(plan.locator(".cards-card")).toHaveCount(4);
    await plan.locator('[data-scene-id="s3"]').press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor?.getSelection()?.head.paragraphId)).toBe("s3");
    await expect(plan.locator('[data-scene-id="s3"]')).toHaveAttribute("aria-current", "true");

    const synopsis = plan.locator('[data-scene-id="s3"] textarea');
    await synopsis.fill("An unexpected visitor");
    await plan.getByRole("button", { name: "Outline", exact: true }).click();
    const outlineText = plan.locator('.outline-scene[data-scene-id="s3"] textarea');
    await expect(outlineText).toHaveValue("An unexpected visitor");
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect(outlineText).toHaveValue("");

    const resize = page.getByRole("separator", { name: "Resize right sidebar" });
    await resize.press("Home");
    await expect(resize).toHaveAttribute("aria-valuenow", "280");
    await plan.getByRole("button", { name: "Beats", exact: true }).click();
    await plan.getByRole("button", { name: "New beat", exact: true }).click();
    await page.keyboard.type("Arrival");
    await plan.getByRole("button", { name: "Expand Beats" }).click();
    await expect(plan).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toHaveCount(0);
    expect(await currentView(page)).toBe("beats");
    await expect.poll(async () => (await beats(page))[0]?.title).toBe("Arrival");
    await runCommand(page, "plan.cards");
    await expect(plan.locator(".cards-card")).toHaveCount(4);
    await page.getByRole("button", { name: "Close Plan", exact: true }).click();
    await expect(plan).toHaveCount(0);
    await expect(page.locator(".editor-pm")).toBeVisible();
  });
});

test("Beats is one view with a remembered Board and List, and the old canvas view opens its board", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    const board = page.getByRole("button", { name: "Board", exact: true }), list = page.getByRole("button", { name: "List", exact: true });
    await runCommand(page, "view.beats");
    expect(await currentView(page)).toBe("beats");
    await expect(board).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".beats-empty")).toContainText("Double-click the board to add a beat.");
    await expect(page.getByRole("button", { name: "New beat", exact: true })).toHaveCount(1);

    await list.click();
    await setView(page, "script");
    await runCommand(page, "view.beats");
    await expect(list).toHaveAttribute("aria-pressed", "true");

    // The old view's command, and code or settings that still name it, open the board.
    await runCommand(page, "view.beatCanvas");
    expect(await currentView(page)).toBe("beats");
    await expect(board).toHaveAttribute("aria-pressed", "true");
    await list.click();
    await setView(page, "script");
    await setView(page, "beatCanvas");
    expect(await currentView(page)).toBe("beats");
    await expect(board).toHaveAttribute("aria-pressed", "true");
    // Both commands exist for saved shortcuts; only one is in the menus.
    expect(await page.evaluate(() => (window as any).__app.commands.filter((c: any) => /^view\.beat/.test(c.id)).map((c: any) => [c.id, !!c.menu])))
      .toEqual([["view.beats", true], ["view.beatCanvas", false]]);
  });
});

test("beats are added, edited, linked and removed on the board and in the list, each with its own Undo", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    const before = await page.evaluate(() => (window as any).__app.session.doc.toScript());
    await setView(page, "beats");
    await page.locator(".beats-surface").dblclick({ position: { x: 340, y: 216 } });
    await expect(page.getByLabel("Title of Untitled")).toBeFocused();
    await page.keyboard.type("The shed is open");
    await page.keyboard.press("Enter");
    expect(await beats(page)).toEqual([expect.objectContaining({ title: "The shed is open", x: 300, y: 200 })]);
    // The new card does not land on the first.
    await page.getByRole("button", { name: "New beat", exact: true }).click();
    await page.keyboard.type("Vern lies");
    await page.keyboard.press("Enter");
    await expect(page.locator(".beats-card")).toHaveCount(2);
    const boxes = await page.locator(".beats-card").evaluateAll((cards) => cards.map((card) => { const r = card.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }));
    const [a, b] = boxes as [number[], number[]];
    expect(a[2]! <= b[0]! || b[2]! <= a[0]! || a[3]! <= b[1]! || b[3]! <= a[1]!).toBe(true);

    // Dragging moves one card; one Undo puts it back.
    const handle = page.getByRole("button", { name: "Move beat The shed is open" });
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 65, box.y + 45, { steps: 5 });
    await page.mouse.up();
    expect(await beats(page)).toContainEqual(expect.objectContaining({ title: "The shed is open", x: 360, y: 240 }));
    await runCommand(page, "editor.undo");
    await expect.poll(() => beats(page)).toContainEqual(expect.objectContaining({ title: "The shed is open", x: 300, y: 200 }));

    // The list edits the same beats, and the board keeps what was typed there.
    await page.getByRole("button", { name: "List", exact: true }).click();
    await page.getByLabel("Text of Vern lies").fill("He says he slept.");
    await page.getByLabel("Lane for Vern lies").fill("B story");
    await page.getByLabel("Scene for Vern lies").selectOption("s3");
    await page.getByLabel("Filter beats").fill("b story");
    await expect(page.locator(".beats-row")).toHaveCount(1);
    await expect(page.locator(".plan-count")).toHaveText("1 of 2 beats");
    await page.getByLabel("Filter beats").fill("");
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await expect(page.getByLabel("Text of Vern lies")).toHaveValue("He says he slept.");
    expect(await beats(page)).toContainEqual(expect.objectContaining({ title: "Vern lies", text: "He says he slept.", lane: "B story", sceneId: "s3" }));

    // Removing takes the card and its place; Undo brings back both.
    await page.locator(".beats-card", { has: page.getByLabel("Text of Vern lies") }).hover();
    await page.getByRole("button", { name: "Remove Vern lies" }).click();
    await expect(page.locator(".beats-card")).toHaveCount(1);
    await runCommand(page, "editor.undo");
    await expect.poll(() => beats(page)).toContainEqual(expect.objectContaining({ title: "Vern lies", lane: "B story", sceneId: "s3" }));

    expect(await page.evaluate(() => (window as any).__app.session.doc.toScript())).toEqual(before);
    await page.getByRole("button", { name: "Go to linked scene" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor?.getSelection()?.head.paragraphId)).toBe("s3");

    // Read-only: the beats can be read, not changed.
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
    await setView(page, "beats");
    await expect(page.locator(".structure-readonly")).toBeVisible();
    await expect(page.getByRole("button", { name: "New beat", exact: true })).toBeDisabled();
    await page.locator(".beats-surface").dblclick({ position: { x: 700, y: 400 } });
    await expect(page.locator(".beats-card")).toHaveCount(2);
  });
});

test("Tab from a beat's title or a structure point's name goes on to the next field, so typing on removes nothing", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    await setView(page, "beats");
    await page.getByRole("button", { name: "New beat", exact: true }).click();
    await page.keyboard.type("Stowaway");
    await page.keyboard.press("Tab");
    await page.keyboard.type("Someone is hiding in the engine room");
    // Escape right after typing keeps the text, and one Undo takes back only that.
    await page.keyboard.press("Escape");
    expect(await beats(page)).toEqual([expect.objectContaining({ title: "Stowaway", text: "Someone is hiding in the engine room" })]);
    await runCommand(page, "editor.undo");
    await expect.poll(() => beats(page)).toEqual([expect.objectContaining({ title: "Stowaway", text: "" })]);

    await setView(page, "storyMap");
    await page.getByRole("button", { name: "Add point" }).click();
    await page.keyboard.type("Turn");
    await page.keyboard.press("Tab");
    await page.keyboard.type("25%");
    await page.keyboard.press("Enter");
    await expect(page.locator(".story-map-point")).toHaveCount(1);
    await expect(page.locator(".story-map-share")).toHaveText("25%");
  });
});

test("the first act added to a new script takes in its empty first scene, and later acts follow it", async () => {
  await withApp(async (page) => {
    const script = () => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => `${p.type}:${p.runs.map((r: any) => r.text).join("")}`));
    await setView(page, "outline");
    for (const act of ["Act One", "Act Two"]) {
      await page.getByRole("button", { name: "Add section" }).click();
      await expect(page.getByLabel("Section title").last()).toBeFocused();
      await page.keyboard.type(act);
      await page.keyboard.press("Enter");
    }
    expect(await script()).toEqual(["section:Act One", "sceneHeading:", "section:Act Two"]);
    await setView(page, "script");
    await page.locator(".editor-pm").click();
    await page.keyboard.type("INT. PIER - DAY");
    await expect.poll(script).toEqual(["section:Act One", "sceneHeading:INT. PIER - DAY", "section:Act Two"]);
  });
});

test("an outline row reads as one line: heading, synopsis or opening words, who is in it, and its length", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    await setView(page, "outline");
    const row = (id: string) => page.locator(`.outline-scene[data-scene-id="${id}"]`);
    await expect(row("s1")).toContainText("A phone rings out.");
    await expect(row("s1").locator(".outline-cast")).toHaveText("NELL");
    await expect(row("s2").locator("textarea")).toHaveValue("Nell watches the shed.");
    await expect(row("s2").locator(".outline-cast")).toHaveText("NELL");
    await expect(row("s3")).toContainText("VERN: Who's there?");
    expect((await row("s1").boundingBox())!.height).toBeLessThanOrEqual(30);

    // The color control waits for the pointer or the keyboard, and stays once a color is set.
    // The view opens with the keyboard on the first scene.
    const color = row("s1").getByRole("button", { name: /^Color of scene/ });
    await expect(row("s1").locator(".outline-heading")).toBeFocused();
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.mouse.move(2, 2);
    await expect(color).toHaveCSS("opacity", "0");
    await row("s1").hover();
    await expect(color).toHaveCSS("opacity", "1");
    await page.mouse.move(2, 2);
    await color.focus();
    await expect(color).toHaveCSS("opacity", "1");
    await color.press("Enter");
    await page.getByRole("menuitemradio", { name: "Blue" }).click();
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.mouse.move(2, 2);
    await expect(color).toHaveCSS("opacity", "1");

    // The synopsis is written in place.
    await row("s1").locator("textarea").fill("Nell will not pick up.");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.doc.toScript().paragraphs[1].type)).toBe("synopsis");
  });
});

test("the character chart shows where each character speaks, by pointer and by keyboard, and goes to the scene", async () => {
  await withApp(async (page) => {
    await loadScript(page, short);
    await setView(page, "storyMap");
    const row = (name: string) => page.locator(`.presence-row[data-character="${name}"]`);
    await expect(page.locator(".presence-row[data-character]")).toHaveCount(2);
    await expect(row("NELL").locator(".presence-mark")).toHaveCount(3);
    await expect(row("NELL").locator(".presence-mark.speaks")).toHaveCount(2);
    await expect(row("VERN").locator(".presence-mark")).toHaveCount(1);
    // A mark sits under its scene's block.
    const block = (await page.locator('.story-map-block[data-scene-id="s3"]').boundingBox())!, mark = (await row("VERN").locator(".presence-mark").boundingBox())!;
    expect(Math.abs(block.x - mark.x)).toBeLessThan(1);
    expect(Math.abs(block.width - mark.width)).toBeLessThan(1);

    await row("VERN").locator(".presence-mark").hover();
    await expect(page.locator(".presence-tip")).toHaveText("3. INT. SHED - NIGHTVERN: 2 speeches");
    await row("NELL").locator(".presence-mark").first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".presence-tip")).toHaveText("2. EXT. YARD - NIGHTNELL: no lines");
    await page.keyboard.press("End");
    await expect(page.getByRole("button", { name: "NELL, scene 4, EXT. ROAD - DAWN, 1 speech" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("button", { name: /^VERN, scene 3/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor?.getSelection()?.head.paragraphId)).toBe("s3");
  });
});

test("adding a point as soon as the map opens uses the new script's pages", async () => {
  await withApp(async (page) => {
    // Visit the map once so loading its code can't give the page worker a head start.
    await setView(page, "storyMap");
    await expect(page.getByRole("button", { name: "Add point" })).toBeVisible();
    await setView(page, "script");
    await expect(page.locator(".editor-pm")).toBeVisible();
    await loadScript(page, feature());
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.editor.setSelection({ paragraphId: "a90-3", offset: 1 });
      app.setView("storyMap");
    });
    await page.getByRole("button", { name: "Add point" }).click();
    await expect(page.locator(".story-map-block.on")).toHaveAttribute("data-scene-id", "s90");
    // Once the pages are in, the new point must still line up with the scene that was at the caret.
    await expect.poll(async () => Number(await page.locator(".story-map").getAttribute("data-pages"))).toBeGreaterThan(100);
    await page.locator(".story-map-scene").selectOption("s90");
    await expect(page.locator(".story-map-actual")).toContainText("On target");
  });
});

test("the planning views stay quick on a feature with thirty characters", { tag: "@alone" }, async () => {
  await withApp(async (page) => {
    await loadScript(page, feature());
    await setView(page, "storyMap");
    const rows = page.locator(".presence-row[data-character]");
    await expect.poll(() => rows.count()).toBeGreaterThan(5);
    expect(Number(await page.locator(".story-map").getAttribute("data-pages"))).toBeGreaterThan(100);
    // Fit means no sideways scroll.
    expect(await page.locator(".story-map-scroll").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    const time = (action: string) => page.evaluate(async (name) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>(".story-map button")].find((b) => b.textContent!.startsWith(name) || b.getAttribute("aria-label") === name)!;
      const start = performance.now();
      button.click();
      await new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
      return performance.now() - start;
    }, action);
    const all = await time("Show all 30");
    await expect(rows).toHaveCount(30);
    const zoom = await time("Zoom in");
    // Moving the pointer over the marks redraws the tip, not the chart.
    const redrawn = await page.evaluate(async () => {
      let nodes = 0;
      const observer = new MutationObserver((records) => { nodes += records.filter((record) => !(record.target as HTMLElement).closest?.(".presence-tip") && (record.target as HTMLElement).className !== "presence-rows").length; });
      observer.observe(document.querySelector(".presence")!, { subtree: true, childList: true, attributes: true, characterData: false });
      for (const mark of [...document.querySelectorAll(".presence-mark")].slice(0, 40)) {
        mark.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        await new Promise(requestAnimationFrame);
      }
      observer.disconnect();
      return nodes;
    });
    expect(redrawn).toBe(0);
    console.log(`story map, 120 pages and 30 characters: show all ${Math.round(all)} ms, zoom ${Math.round(zoom)} ms`);
    // Loose on purpose: other work may share the machine.
    expect(all).toBeLessThan(1500);
    expect(zoom).toBeLessThan(1500);
    for (const view of ["outline", "cards"]) {
      await setView(page, view);
      await expect(page.locator(".plan-header")).toBeVisible();
      expect((await page.locator(".plan-header").boundingBox())!.height).toBeLessThanOrEqual(40);
    }
  });
});
