// Navigator, index cards and outline, driven through window.__app and the real UI in a hidden window.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { ScreenplayDoc, moveScene, moveSection } from "@screenplay/engine";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decodeNative } from "../src/renderer/core/fileformat.ts";
import { close, launch, runCommand } from "./helpers.ts";

/**
 * Launch the app, run the test body, and always close it. The document counts as saved first: a changed
 * document would make the window ask whether to save, and that native dialog would block the close.
 */
async function withApp(run: (page: Page) => Promise<void>): Promise<void> {
  const { electronApp, page } = await launch();
  try {
    await run(page);
  } finally {
    await page.evaluate(() => { (window as any).__app.session.dirty = false; }).catch(() => undefined);
    await electronApp.close().catch(() => undefined);
  }
}

interface Spec {
  id: string;
  type: string;
  text: string;
  depth?: number;
}

/** A small script: a cold open, Act One (with a sequence) and Act Two. */
function smallScript(): Spec[] {
  return [
    { id: "s1", type: "sceneHeading", text: "INT. COLD OPEN - NIGHT" },
    { id: "a1", type: "action", text: "Wind." },
    { id: "act1", type: "section", text: "ACT ONE", depth: 1 },
    { id: "s2", type: "sceneHeading", text: "INT. OFFICE - DAY" },
    { id: "c2", type: "character", text: "NELL" },
    { id: "d2", type: "dialogue", text: "Well?" },
    { id: "s3", type: "sceneHeading", text: "EXT. YARD - NIGHT" },
    { id: "a3", type: "action", text: "Rain on the sedans." },
    { id: "act2", type: "section", text: "ACT TWO", depth: 1 },
    { id: "s4", type: "sceneHeading", text: "INT. DINER - DAY" },
    { id: "a4", type: "action", text: "Coffee." },
    { id: "s5", type: "sceneHeading", text: "EXT. ROAD - CONTINUOUS" },
    { id: "a5", type: "action", text: "Dust." },
  ];
}

async function loadScript(page: Page, specs: Spec[]): Promise<void> {
  await page.evaluate((list) => {
    const app = (window as any).__app;
    const paragraphs = list.map((p: Spec) => ({
      id: p.id, type: p.type, runs: p.text ? [{ text: p.text }] : [],
      ...(p.type === "sceneHeading" ? { sceneId: p.id } : {}),
      ...(p.depth ? { depth: p.depth } : {}),
    }));
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    app.session.undo.clear();
  }, specs);
}

/** The script as rows of "type:text", read from the page's document. */
const rows = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as any).__app.session.doc.toScript().paragraphs.map((p: any) => `${p.type}:${p.runs.map((r: any) => r.text).join("")}`));

const headings = async (page: Page) => (await rows(page)).filter((r) => r.startsWith("sceneHeading:")).map((r) => r.slice("sceneHeading:".length));

/** A peer applies the engine's moveScene to its replica; the page receives the result as a remote update. */
async function peerEdit(page: Page, edit: (doc: ScreenplayDoc) => void): Promise<void> {
  const state: number[] = await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()));
  const peer = ScreenplayDoc.fromUpdate(new Uint8Array(state));
  edit(peer);
  await page.evaluate((update) => (window as any).__app.session.doc.applyUpdate(new Uint8Array(update), "remote"), Array.from(peer.encodeState()));
}

const OPEN = "INT. COLD OPEN - NIGHT", OFFICE = "INT. OFFICE - DAY", YARD = "EXT. YARD - NIGHT", DINER = "INT. DINER - DAY", ROAD = "EXT. ROAD - CONTINUOUS";

test("the navigator lists scenes, follows engine moves, numbers scenes and reorders by drag", async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loadScript(page, smallScript());

    const list = page.locator(".navigator-row .navigator-heading");
    // The place leads each row and INT./EXT. with the time of day sits under it; hovering shows the whole heading.
    const place = (heading: string) => heading.replace(/^(INT|EXT)\. /, "").replace(/ - .*$/, "");
    const places = (...headings: string[]) => headings.map(place);
    await expect(list).toHaveText(places(OPEN, OFFICE, YARD, DINER, ROAD));
    await expect(page.locator('.navigator-row[data-scene-id="s2"]')).toHaveAttribute("title", "INT. OFFICE - DAY");
    await expect(page.locator('.navigator-row[data-scene-id="s2"]')).toContainText("INT · DAY");
    await expect(page.locator(".navigator-section")).toHaveText(["ACT ONE", "ACT TWO"]);

    // Number Scenes and Remove Scene Numbers, from the Script menu commands.
    await runCommand(page, "structure.numberScenes");
    expect(await page.evaluate(() => (window as any).__app.session.doc.scenes().map((s: any) => s.number))).toEqual(["1", "2", "3", "4", "5"]);
    await runCommand(page, "structure.removeSceneNumbers");
    expect(await page.evaluate(() => (window as any).__app.session.doc.scenes().map((s: any) => s.number))).toEqual([undefined, undefined, undefined, undefined, undefined]);

    // A peer moves a scene with the engine; the panel updates live and the IDs survive.
    await peerEdit(page, (doc) => moveScene(doc, "s2", "s5"));
    await expect(list).toHaveText(places(OPEN, YARD, DINER, OFFICE, ROAD));
    expect(await page.evaluate(() => (window as any).__app.session.doc.validate())).toEqual([]);
    expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("d2").runs[0].text)).toBe("Well?");

    // The filter narrows the list by heading, number, character or synopsis; dragging is off while it is on.
    await page.getByLabel("Filter scenes").fill("diner");
    await expect(list).toHaveText(places(DINER));
    await page.getByLabel("Filter scenes").fill("nell");
    await expect(list).toHaveText(places(OFFICE));
    await page.getByLabel("Filter scenes").fill("");

    // Drag the last scene above the first.
    await page.locator(`.navigator-row[data-scene-id="s5"]`).dragTo(page.locator(`.navigator-row[data-scene-id="s1"]`), { targetPosition: { x: 40, y: 3 } });
    await expect.poll(() => headings(page)).toEqual([ROAD, OPEN, YARD, DINER, OFFICE]);
    await expect(list).toHaveText(places(ROAD, OPEN, YARD, DINER, OFFICE));

    // Undo takes the drag back in one step.
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(() => headings(page)).toEqual([OPEN, YARD, DINER, OFFICE, ROAD]);

    // No-op edges draw no indicator; moving edges draw one and reorder; dropping below the last row moves to the end.
    const hoverDrag = async (fromId: string, toSelector: string, yMode: "top" | "bottom" | "below", finish: boolean) => {
      return await page.evaluate(({ fromId, toSelector, yMode, finish }) => {
        const src = document.querySelector<HTMLElement>(`.navigator-row[data-scene-id="${fromId}"]`)!;
        const dst = document.querySelector<HTMLElement>(toSelector)!;
        const rect = dst.getBoundingClientRect();
        const x = rect.left + Math.min(40, rect.width / 2);
        const y = yMode === "top" ? rect.top + 3 : yMode === "bottom" ? rect.bottom - 3 : rect.bottom - 4;
        const dt = new DataTransfer();
        src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
        dst.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
        dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
        return new Promise<{ before: boolean; after: boolean; end: boolean }>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const state = {
              before: dst.classList.contains("structure-drop-before"),
              after: dst.classList.contains("structure-drop-after"),
              end: !!document.querySelector(".navigator-drop-end"),
            };
            if (finish) dst.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
            src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
            resolve(state);
          }));
        });
      }, { fromId, toSelector, yMode, finish });
    };

    // Order is [s1(OPEN), s3(YARD), s4(DINER), s2(OFFICE), s5(ROAD)], with ACT ONE before s3 and ACT TWO before s4.
    // Dragging s2 over the top half of s5 (immediately below it) cannot move it, so no indicator is drawn.
    expect(await hoverDrag("s2", `.navigator-row[data-scene-id="s5"]`, "top", false)).toEqual({ before: false, after: false, end: false });
    // Dragging s5 over the bottom half of s2 (immediately above it) cannot move it either.
    expect(await hoverDrag("s5", `.navigator-row[data-scene-id="s2"]`, "bottom", false)).toEqual({ before: false, after: false, end: false });
    // Dragging the already-last scene (s5) below the last row draws no end indicator.
    expect(await hoverDrag("s5", ".navigator-list", "below", false)).toEqual({ before: false, after: false, end: false });
    // Dragging s2 over the bottom half of s5 draws the bottom indicator and moves s2 after s5.
    expect(await hoverDrag("s2", `.navigator-row[data-scene-id="s5"]`, "bottom", true)).toEqual({ before: false, after: true, end: false });
    await expect.poll(() => headings(page)).toEqual([OPEN, YARD, DINER, ROAD, OFFICE]);
    // Dragging s1 below the last row draws the end indicator and moves s1 to the end.
    expect(await hoverDrag("s1", ".navigator-list", "below", true)).toEqual({ before: false, after: false, end: true });
    await expect.poll(() => headings(page)).toEqual([YARD, DINER, ROAD, OFFICE, OPEN]);

    // Hovering a row and then releasing below the last row without an intermediate dragover must still use the drop's own coordinates.
    const hoverThenDropBelow = async (fromId: string, hoverId: string, hoverHalf: "top" | "bottom") => {
      await page.evaluate(({ fromId, hoverId, hoverHalf }) => {
        const src = document.querySelector<HTMLElement>(`.navigator-row[data-scene-id="${fromId}"]`)!;
        const hovered = document.querySelector<HTMLElement>(`.navigator-row[data-scene-id="${hoverId}"]`)!;
        const list = document.querySelector<HTMLElement>(".navigator-list")!;
        const hRect = hovered.getBoundingClientRect();
        const lRect = list.getBoundingClientRect();
        const hx = hRect.left + Math.min(40, hRect.width / 2);
        const hy = hoverHalf === "top" ? hRect.top + 3 : hRect.bottom - 3;
        const dx = lRect.left + Math.min(40, lRect.width / 2);
        const dy = lRect.bottom - 4;
        const dt = new DataTransfer();
        src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hx, clientY: hy }));
        hovered.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hx, clientY: hy }));
        hovered.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hx, clientY: hy }));
        list.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }));
        src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: dx, clientY: dy }));
      }, { fromId, hoverId, hoverHalf });
    };
    // Current order: [s3(YARD), s4(DINER), s5(ROAD), s2(OFFICE), s1(OPEN)].
    // Hover s3 over lower half of s5, then drop below s1 without another dragover -> must land at the end (after OPEN), not after ROAD.
    await hoverThenDropBelow("s3", "s5", "bottom");
    await expect.poll(() => headings(page)).toEqual([DINER, ROAD, OFFICE, OPEN, YARD]);
    // Hover s4 over top half of s5 (cached no-op), then drop below s3 without another dragover -> must still move DINER to the end.
    await hoverThenDropBelow("s4", "s5", "top");
    await expect.poll(() => headings(page)).toEqual([ROAD, OFFICE, OPEN, YARD, DINER]);

    // Releasing over an overlay (such as a toast) covering another row must not reorder through the overlay.
    await page.evaluate(() => {
      const src = document.querySelector<HTMLElement>('.navigator-row[data-scene-id="s4"]')!;
      const hovered = document.querySelector<HTMLElement>('.navigator-row[data-scene-id="s2"]')!;
      const covered = document.querySelector<HTMLElement>('.navigator-row[data-scene-id="s5"]')!;
      const hRect = hovered.getBoundingClientRect();
      const cRect = covered.getBoundingClientRect();
      const overlay = document.createElement("div");
      overlay.className = "toast";
      overlay.style.cssText = `position:fixed;left:${cRect.left}px;top:${cRect.top}px;width:${cRect.width}px;height:${cRect.height}px;z-index:9999;pointer-events:auto;animation:none;`;
      document.body.appendChild(overlay);
      const dt = new DataTransfer();
      try {
        src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hRect.left + 20, clientY: hRect.top + 3 }));
        hovered.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hRect.left + 20, clientY: hRect.top + 3 }));
        hovered.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: hRect.left + 20, clientY: hRect.top + 3 }));
        overlay.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: cRect.left + 20, clientY: cRect.top + 3 }));
        src.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt, clientX: cRect.left + 20, clientY: cRect.top + 3 }));
      } finally {
        overlay.remove();
      }
    });
    expect(await headings(page)).toEqual([ROAD, OFFICE, OPEN, YARD, DINER]);

    // The Go to Scene dialog lists scenes and filters them.
    await runCommand(page, "structure.goToScene");
    await expect(page.getByRole("dialog", { name: "Go to Scene" })).toBeVisible();
    await page.getByLabel("Scene", { exact: true }).fill("yard");
    await expect(page.locator(".navigator-goto li")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Go to Scene" })).toHaveCount(0);

    expect(errors).toEqual([]);
  });
});

test("the index cards edit synopses and colors, resize, and reorder by drag", async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));

    const cards = page.locator(".cards-card");
    await expect(cards).toHaveCount(5);
    await expect(page.locator(".cards-divider input")).toHaveCount(2);
    await expect(page.locator(".cards-divider input").first()).toHaveValue("ACT ONE");

    // Edit a synopsis on the card: it becomes the synopsis paragraph right after the heading.
    const synopsis = page.locator(`.cards-card[data-scene-id="s2"] textarea`);
    await synopsis.fill("Nell waits for the call.");
    await synopsis.blur();
    await expect.poll(() => rows(page)).toContain("synopsis:Nell waits for the call.");
    const after = await rows(page);
    expect(after[after.indexOf(`sceneHeading:${OFFICE}`) + 1]).toBe("synopsis:Nell waits for the call.");
    // The card reads it back from the document, and a second edit changes the same paragraph.
    await expect(synopsis).toHaveValue("Nell waits for the call.");
    await synopsis.fill("Nell waits.");
    await synopsis.blur();
    await expect.poll(() => rows(page)).toContain("synopsis:Nell waits.");
    expect((await rows(page)).filter((r) => r.startsWith("synopsis:"))).toHaveLength(1);
    // Clearing it removes the paragraph.
    await synopsis.fill("");
    await synopsis.blur();
    await expect.poll(async () => (await rows(page)).filter((r) => r.startsWith("synopsis:")).length).toBe(0);

    // Pick a color. It is stored the way Final Draft keeps it, in the heading's SceneProperties.
    await page.getByLabel("Color of scene 3").click();
    await page.getByRole("menuitemradio", { name: "Blue" }).click();
    await expect.poll(() => page.evaluate(() => {
      const heading = (window as any).__app.session.doc.paragraph("s3");
      return heading.fdx?.before?.[0]?.attrs?.find(([name]: string[]) => name === "Color")?.[1];
    })).toBe("#3E3E6363DDDD");
    await expect(page.locator(`.cards-card[data-scene-id="s3"] .cards-stripe`)).toHaveCSS("background-color", "rgb(62, 99, 221)");

    // Card size.
    await page.getByRole("button", { name: "Large" }).click();
    await expect(page.locator(".cards")).toHaveAttribute("data-size", "large");
    await page.getByRole("button", { name: "Small" }).click();
    await expect(page.locator(".cards")).toHaveAttribute("data-size", "small");

    // Drag the Diner card to the left half of the Yard card: it lands before it, inside Act One.
    const box = (await page.locator(`.cards-card[data-scene-id="s3"]`).boundingBox())!;
    await page.locator(`.cards-card[data-scene-id="s4"]`).dragTo(page.locator(`.cards-card[data-scene-id="s3"]`), { targetPosition: { x: 8, y: box.height / 2 } });
    await expect.poll(() => headings(page)).toEqual([OPEN, OFFICE, DINER, YARD, ROAD]);
    const order = await rows(page);
    expect(order.indexOf(`sceneHeading:${DINER}`)).toBeLessThan(order.indexOf("section:ACT TWO"));

    // A peer drags the whole of Act Two above Act One; the cards follow.
    await peerEdit(page, (doc) => moveSection(doc, "act2", "act1"));
    await expect(page.locator(".cards-divider input").first()).toHaveValue("ACT TWO");

    // A section title edits in place.
    const title = page.locator(".cards-divider input").first();
    await title.fill("ACT TWO: THE BARGAIN");
    await title.blur();
    await expect.poll(() => rows(page)).toContain("section:ACT TWO: THE BARGAIN");

    // Double-click on a card asks the editor to reveal the scene. Here there is no editor, so it only must not fail.
    await page.locator(`.cards-card[data-scene-id="s1"] h3`).dblclick();
    expect(errors).toEqual([]);
  });
});

test("the outline edits section titles and synopses, adds sections, collapses and reorders", async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("outline"));

    const sceneRows = page.locator(".outline-scene .outline-heading");
    await expect(sceneRows).toHaveText([OPEN, OFFICE, YARD, DINER, ROAD]);
    await expect(page.locator(".outline-section")).toHaveCount(2);

    const title = page.locator(`.outline-section[data-section-id="act1"] input`);
    await title.fill("ACT I");
    await title.press("Enter");
    await expect.poll(() => rows(page)).toContain("section:ACT I");

    // Scene synopses inline.
    const synopsis = page.locator(`.outline-scene[data-scene-id="s4"] textarea`);
    await synopsis.fill("Nell makes her offer.");
    await synopsis.blur();
    await expect.poll(() => rows(page)).toContain("synopsis:Nell makes her offer.");

    // Collapse Act II: its scenes leave the tree.
    await page.locator(`.outline-section[data-section-id="act2"]`).getByLabel("Collapse section").click();
    await expect(sceneRows).toHaveText([OPEN, OFFICE, YARD]);
    await page.getByRole("button", { name: "Expand all" }).click();
    await expect(sceneRows).toHaveText([OPEN, OFFICE, YARD, DINER, ROAD]);

    // Writing in the last scene: a new section goes at the end. Then a subsection inside Act II.
    await page.evaluate(() => { const app = (window as any).__app; app.setView("script"); });
    await page.locator('.navigator-row[data-scene-id="s5"]').click();
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await page.getByRole("button", { name: "Add section" }).click();
    const added = page.locator(".outline-section input").last();
    await expect(added).toBeFocused();
    await added.fill("ACT THREE");
    await added.press("Enter");
    await expect(page.locator(".outline-section").last()).toBeFocused();
    await expect.poll(async () => (await rows(page)).at(-1)).toBe("section:ACT THREE");
    await page.locator(`.outline-section[data-section-id="act2"]`).hover();
    await page.locator(`.outline-section[data-section-id="act2"]`).getByLabel("Add subsection").click();
    const sub = page.locator(".outline-section input").nth(2);
    await expect(sub).toBeFocused();
    await sub.fill("THE ROAD");
    await sub.press("Enter");
    await expect.poll(async () => (await rows(page)).includes("section:THE ROAD")).toBe(true);
    const all = await rows(page);
    expect(all.indexOf("section:ACT TWO")).toBeLessThan(all.indexOf("section:THE ROAD"));
    expect(all.indexOf("section:THE ROAD")).toBeLessThan(all.indexOf("section:ACT THREE"));
    expect(await page.evaluate(() => (window as any).__app.session.doc.paragraph("act2").depth)).toBe(1);

    // Drag the Road scene up above the Office scene.
    await page.locator(`.outline-scene[data-scene-id="s5"]`).dragTo(page.locator(`.outline-scene[data-scene-id="s2"]`), { targetPosition: { x: 60, y: 3 } });
    await expect.poll(() => headings(page)).toEqual([OPEN, ROAD, OFFICE, YARD, DINER]);

    // Removing a section keeps its scenes.
    await page.locator(`.outline-section[data-section-id="act2"]`).hover();
    await page.locator(`.outline-section[data-section-id="act2"]`).getByLabel("Remove section").click();
    await expect.poll(async () => (await rows(page)).includes("section:ACT TWO")).toBe(false);
    expect(await headings(page)).toEqual([OPEN, ROAD, OFFICE, YARD, DINER]);

    expect(errors).toEqual([]);
  });
});

test("Outline moves a TV sequence between printed act breaks and undoes it in one step", async () => {
  await withApp(async page => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const tv = smallScript().map(p => p.type === "section" ? { id: p.id, type: "newAct", text: p.text } : p);
    tv.splice(tv.findIndex(p => p.id === "act2"), 0, { id: "end1", type: "endOfAct", text: "END OF ACT ONE" });
    tv.push({ id: "end2", type: "endOfAct", text: "END OF ACT TWO" });
    await loadScript(page, tv);
    const original = await rows(page);
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await page.getByRole("button", { name: "Plan scenes" }).click();
    const plan = page.getByRole("region", { name: "Plan scene moves" });
    const first = page.locator('.outline-section[data-section-id="act1"]');
    await expect(first).toContainText("ACT ONE");
    await expect(first.locator("input, textarea")).toHaveCount(0);
    await expect(first.getByLabel("Remove section")).toHaveCount(0);
    await page.locator('.outline-scene[data-scene-id="s2"] .outline-pick').check();
    await page.locator('.outline-scene[data-scene-id="s3"] .outline-pick').check();
    await plan.getByLabel("Destination section").selectOption({ label: "ACT TWO" });
    const move = plan.getByRole("button", { name: "Move scenes" });
    await expect(move).toBeEnabled();
    const counts = plan.locator(".outline-act", { hasText: "ACT TWO" }).locator(".outline-pages");
    const projected = await counts.locator("strong").innerText();
    await first.getByLabel("Collapse section").click();
    await expect(plan).toContainText("2 selected (2 hidden)");
    expect(await rows(page)).toEqual(original);
    await move.click();
    const from = original.indexOf("newAct:ACT ONE") + 1;
    const end = original.indexOf("endOfAct:END OF ACT ONE");
    await expect.poll(() => rows(page)).toEqual([...original.slice(0, from), ...original.slice(end, -1),
      ...original.slice(from, end), original.at(-1)]);
    await expect(counts).toHaveText(`Current ${projected} pp.`);
    await expect(first).toContainText("0 scenes");
    await page.evaluate(() => (window as any).__app.setView("script"));
    await runCommand(page, "editor.undo");
    await expect.poll(() => rows(page)).toEqual(original);
    expect(errors).toEqual([]);
  });
});

test("Outline previews act lengths, moves selected scenes together and keeps the script selection", async () => {
  await withApp(async page => {
    await loadScript(page, smallScript());
    const selection = { anchor: { paragraphId: "a3", offset: 2 }, head: { paragraphId: "a3", offset: 8 } };
    await page.evaluate(({ anchor, head }) => (window as any).__app.editor.setSelection(anchor, head), selection);
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await page.getByRole("button", { name: "Plan scenes" }).click();
    const plan = page.getByRole("region", { name: "Plan scene moves" });
    const pick = (id: string) => page.locator(`.outline-scene[data-scene-id="${id}"] .outline-pick`);
    const move = plan.getByRole("button", { name: "Move scenes" });
    const first = plan.locator(".outline-act", { hasText: "ACT ONE" });
    const second = plan.locator(".outline-act", { hasText: "ACT TWO" });
    await plan.getByLabel("Page target for ACT ONE").fill("1");
    const target = plan.getByLabel("Page target for ACT TWO");
    await target.fill("1/3");
    await expect(target).toHaveAttribute("aria-invalid", "true");
    await target.fill("1 1/8");
    await target.press("ArrowDown");
    await expect(target).toHaveValue("1");
    await target.fill("1/8");
    await expect(target).not.toHaveAttribute("aria-invalid", "true");
    await pick("s1").check();
    await pick("s3").press("Shift+Space");
    await expect(pick("s2")).toBeChecked();
    await pick("s2").uncheck();
    await page.locator('.outline-section[data-section-id="act2"]').getByLabel("Collapse section").click();
    await plan.getByLabel("Destination section").selectOption({ label: "ACT TWO" });
    await plan.getByLabel("Position in section").selectOption("s5");
    await expect(move).toBeEnabled();
    await expect(first).toContainText("under");
    await expect(second).toContainText("over");
    const expected = await second.locator(".outline-pages strong").innerText();
    expect(await headings(page)).toEqual([OPEN, OFFICE, YARD, DINER, ROAD]);
    await move.click();
    await expect.poll(() => headings(page)).toEqual([OFFICE, DINER, OPEN, YARD, ROAD]);
    await expect(pick("s1")).toBeFocused();
    await expect(pick("s1")).toBeChecked();
    await expect(pick("s3")).toBeChecked();
    await expect(plan.getByRole("status")).toContainText("already there");
    await expect(second.locator(".outline-pages")).toHaveText(`Current ${expected} pp.`);
    await expect(move).toBeDisabled();
    await page.evaluate(() => (window as any).__app.setView("script"));
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor?.getSelection())).toEqual(selection);
    await runCommand(page, "editor.undo");
    await expect.poll(() => headings(page)).toEqual([OPEN, OFFICE, YARD, DINER, ROAD]);
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await expect(plan.getByLabel("Page target for ACT ONE")).toHaveValue("1");
    await expect(pick("s3")).toBeChecked();
    await expect(move).toBeEnabled();
    // A co-writer turns a selected scene into action. Never move only the surviving part of the selection.
    await peerEdit(page, doc => doc.setType("s3", "action"));
    await expect(plan.getByRole("status")).toContainText("selection changed");
    await expect(move).toBeDisabled();
    await plan.getByRole("button", { name: "Clear selection" }).click();
    await expect(pick("s1")).not.toBeChecked();
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
    await pick("s1").check();
    await expect(plan.getByRole("status")).toContainText("read-only");
    await expect(move).toBeDisabled();
  });
});

test("a range moved to the last act of a long script stays in view and undoes as one edit", async () => {
  await withApp(async page => {
    const script: Spec[] = [];
    for (let n = 1; n <= 150; n++) {
      if (n % 50 === 1) {
        const act = Math.ceil(n / 50);
        script.push({ id: "act" + act, type: "section", depth: 1, text: "ACT " + act });
      }
      script.push({ id: "s" + n, type: "sceneHeading", text: `INT. ROOM ${n} - DAY` });
      for (let line = 1; line <= 8; line++) script.push({
        id: `p${n}-${line}`, type: "action",
        text: `At the far end of the hall, a radio crackles. Nell checks the lock on door ${n}. The signal cuts out again.`,
      });
    }
    await loadScript(page, script);
    const original = await rows(page);
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await page.getByRole("button", { name: "Plan scenes" }).click();
    const plan = page.getByRole("region", { name: "Plan scene moves" });
    const move = plan.getByRole("button", { name: "Move scenes" });
    const pick = (id: number) => page.locator(`.outline-scene[data-scene-id="s${id}"] .outline-pick`);
    await pick(11).check();
    await pick(30).click({ modifiers: ["Shift"] });
    await expect(plan).toContainText("20 selected");
    await page.getByRole("button", { name: "Collapse all" }).click();
    await expect(plan).toContainText("20 selected (20 hidden)");
    await plan.getByLabel("Destination section").selectOption({ label: "ACT 3" });
    await expect(move).toBeEnabled();
    expect(await rows(page)).toEqual(original);
    await move.click();
    await expect(pick(11)).toBeFocused();
    await expect(pick(11)).toBeInViewport({ ratio: 0.9 });
    await expect(pick(30)).toBeChecked();
    const expected = [...original];
    expected.push(...expected.splice(1 + 10 * 9, 20 * 9));
    expect(await rows(page)).toEqual(expected);
    await page.evaluate(() => (window as any).__app.setView("script"));
    await runCommand(page, "editor.undo");
    await expect.poll(() => rows(page)).toEqual(original);
  });
});

test("scene navigation keeps the focused row in view across group boundaries", async () => {
  await withApp(async (page) => {
    await loadScript(page, Array.from({ length: 320 }, (_, n) => ({
      id: `s${n}`, type: "sceneHeading", text: `INT. OFFICE ${n} - DAY`,
    })));
    const rows = page.locator(".navigator-row");
    await expect(rows).toHaveCount(320);
    const at = (i: number) => page.locator(`.navigator-row[data-scene-id="s${i}"]`);
    await at(31).focus();
    await page.keyboard.press("ArrowDown");
    await expect(at(32)).toBeFocused();
    await page.keyboard.press("Alt+ArrowUp");
    await expect(rows.nth(31)).toHaveAttribute("data-scene-id", "s32");
    await expect(at(32)).toBeFocused();
    await page.keyboard.press("End");
    await expect(at(319)).toBeFocused();
    await expect(at(319)).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("Home");
    await expect(at(0)).toBeInViewport({ ratio: 0.9 });
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(at(319)).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".editor-p").last()).toBeInViewport();
  });
});

const longScript = (): Spec[] => Array.from({ length: 40 }, (_, n) => [
  { id: `s${n}`, type: "sceneHeading", text: `INT. OFFICE ${n} - DAY` },
  ...Array.from({ length: 12 }, (_, line) => ({ id: `s${n}-${line}`, type: "action", text: `Line ${line} of scene ${n}.` })),
]).flat();

test("moving a scene from the list keeps the page on it, and the keyboard on its row", async () => {
  await withApp(async (page) => {
    await loadScript(page, longScript());
    const row = page.locator('.navigator-row[data-scene-id="s20"]'), heading = page.locator(".editor-p", { hasText: "INT. OFFICE 20 - DAY" });
    await row.click();
    for (const key of ["ArrowDown", "ArrowDown", "ArrowUp"]) {
      await page.keyboard.press(`Alt+${key}`);
      await expect(heading).toBeInViewport();
      await expect(row).toBeFocused();
    }
    await expect(page.locator(".navigator-row").nth(21)).toHaveAttribute("data-scene-id", "s20");
    await page.getByRole("button", { name: "Scene actions" }).click();
    await page.getByRole("menuitem", { name: "Move Scene Later" }).click();
    await expect(page.locator(".navigator-row").nth(22)).toHaveAttribute("data-scene-id", "s20");
    await expect(heading).toBeInViewport();
  });
});

test("typing after choosing a scene in the list goes to the end of its heading, never to another scene", async () => {
  await withApp(async (page) => {
    await loadScript(page, longScript());
    const row = (n: number) => page.locator(`.navigator-row[data-scene-id="s${n}"]`), text = (id: string) => page.evaluate((p) => (window as any).__app.session.doc.paragraph(p).runs.map((r: any) => r.text).join(""), id);
    await row(20).click();
    await page.keyboard.type(" two");
    await expect(page.locator(".editor-pm")).toBeFocused();
    expect(await text("s20")).toBe("INT. OFFICE 20 - DAY TWO");
    // The arrows only walk the list. The caret is still in scene 20, which is not the one highlighted.
    await row(2).focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.type("x");
    await expect(row(3)).toBeFocused();
    expect([await text("s20"), await text("s3")]).toEqual(["INT. OFFICE 20 - DAY TWO", "INT. OFFICE 3 - DAY"]);
    // Return goes to the row's scene, and adds nothing to it.
    await row(5).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type("s");
    expect(await text("s5")).toBe("INT. OFFICE 5 - DAYS");
    expect((await rows(page)).length).toBe(longScript().length);
    // Return again starts the scene's first line.
    await page.keyboard.press("Enter");
    await page.keyboard.type("Rain.");
    expect(await page.evaluate(() => {
      const list = (window as any).__app.session.doc.paragraphs(), at = list.findIndex((p: any) => p.id === "s5");
      return [list[at + 1].type, list[at + 1].runs[0].text];
    })).toEqual(["action", "Rain."]);
  });
});

test("right-clicking a scene in the list acts on that scene, not the one at the caret", async () => {
  await withApp(async (page) => {
    await loadScript(page, longScript());
    const row = (n: number) => page.locator(`.navigator-row[data-scene-id="s${n}"]`), menu = page.getByRole("menu", { name: "Scene actions" });
    await row(3).click();
    await row(8).click({ button: "right" });
    await expect(menu.getByRole("group", { name: "Scene 9" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(row(8)).toBeFocused();

    await row(8).click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Omit Scene" }).click();
    await expect.poll(async () => (await headings(page)).indexOf("OMITTED")).toBe(8);
    await row(3).click();
    await row(8).click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Restore Omitted Scene" }).click();
    await expect.poll(() => headings(page)).toEqual(longScript().filter((p) => p.type === "sceneHeading").map((p) => p.text));

    await row(3).click();
    await row(8).click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Move Scene Earlier" }).click();
    await expect(page.locator(".navigator-row").nth(7)).toHaveAttribute("data-scene-id", "s8");
    await expect(row(8)).toBeFocused();

    // From a planning view, the page opens on the scene first.
    await page.evaluate(() => (window as any).__app.setView("beats"));
    await row(12).click({ button: "right" });
    await menu.getByRole("menuitem", { name: "Omit Scene" }).click();
    await expect.poll(async () => (await headings(page)).indexOf("OMITTED")).toBe(12);
  });
});

test("a new outline section goes before the scene being written", async () => {
  await withApp(async (page) => {
    await loadScript(page, longScript());
    await page.locator('.navigator-row[data-scene-id="s30"]').click();
    await page.evaluate(() => (window as any).__app.setView("outline"));
    for (const title of ["ACT TWO", "ACT THREE"]) {
      await page.getByRole("button", { name: "Add section" }).click();
      const field = page.locator(".outline-section input:focus");
      await expect(field).toBeInViewport();
      await page.keyboard.type(title);
      await page.keyboard.press("Enter");
    }
    const all = await rows(page);
    expect(all.indexOf("section:ACT TWO")).toBe(all.indexOf("sceneHeading:INT. OFFICE 30 - DAY") - 1);
    expect(all.at(-1)).toBe("section:ACT THREE");
  });
});

test("the views stay responsive on a 3,000-paragraph script", { tag: "@alone" }, async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    const specs: Spec[] = [];
    for (let scene = 1; scene <= 300; scene++) {
      if (scene % 50 === 1) specs.push({ id: `act${scene}`, type: "section", text: `ACT ${Math.ceil(scene / 50)}`, depth: 1 });
      specs.push({ id: `sc${scene}`, type: "sceneHeading", text: `INT. LOCATION ${scene} - DAY` });
      specs.push({ id: `sy${scene}`, type: "synopsis", text: `Synopsis of scene ${scene}.` });
      for (let k = 0; k < 3; k++) {
        specs.push({ id: `a${scene}-${k}`, type: "action", text: `Action line ${k} in scene ${scene} with several words so that it wraps onto a second line.` });
        specs.push({ id: `c${scene}-${k}`, type: "character", text: `CHAR${k}` });
        specs.push({ id: `d${scene}-${k}`, type: "dialogue", text: `Line ${k} of dialogue.` });
      }
    }
    expect(specs.length).toBeGreaterThanOrEqual(3000);
    await loadScript(page, specs);

    const timed = async (label: string, action: () => Promise<unknown>, ready: () => Promise<unknown>) => {
      const start = Date.now();
      await action();
      await ready();
      const ms = Date.now() - start;
      console.log(`  ${label}: ${ms} ms`);
      return ms;
    };

    const navigator = await timed("navigator, 300 scenes", async () => undefined, () => expect(page.locator(".navigator-row")).toHaveCount(300));
    const cards = await timed("cards, 300 cards", () => page.evaluate(() => (window as any).__app.setView("cards")), () => expect(page.locator(".cards-card")).toHaveCount(300));
    const outline = await timed("outline, 300 scenes", () => page.evaluate(() => (window as any).__app.setView("outline")), () => expect(page.locator(".outline-scene")).toHaveCount(300));
    const storyMap = await timed("story map, 300 scenes", () => page.evaluate(() => (window as any).__app.setView("storyMap")), () => expect(page.locator(".story-map-block")).toHaveCount(300));

    // A move through the UI path on a big script, then the views catch up.
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".cards-card")).toHaveCount(300);
    await page.locator(`.cards-card[data-scene-id="sc300"]`).scrollIntoViewIfNeeded();
    const move = await timed("drag a card up four places", () =>
      page.locator(`.cards-card[data-scene-id="sc300"]`).dragTo(page.locator(`.cards-card[data-scene-id="sc296"]`), { targetPosition: { x: 8, y: 20 } }),
    () => expect.poll(() => headings(page).then((h) => h.indexOf("INT. LOCATION 300 - DAY"))).toBe(295));

    // Editing one synopsis on a big script reaches the document quickly.
    const edit = await timed("synopsis edit committed", async () => {
      const field = page.locator(`.cards-card[data-scene-id="sc7"] textarea`);
      await field.fill("A new synopsis.");
      await field.blur();
    }, () => expect.poll(() => rows(page).then((r) => r.includes("synopsis:A new synopsis."))).toBe(true));

    expect(Math.max(navigator, cards, outline, storyMap, move, edit)).toBeLessThan(5000);
    expect(errors).toEqual([]);
  });
});

test("the scene color menu works from the keyboard, and a move by keyboard is announced", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [0, 1, 2].flatMap((i) => [
        { id: `h${i}`, sceneId: `s${i}`, type: "sceneHeading", runs: [{ text: `INT. ROOM ${i} - DAY` }] },
        { id: `a${i}`, type: "action", runs: [{ text: "Rain." }] },
      ]) }));
    });
    for (const view of ["cards", "outline"]) {
      await page.evaluate((id) => (window as any).__app.setView(id), view);
      const trigger = page.locator("#main-view").getByRole("button", { name: "Color of scene 2" });
      const item = (name: string) => page.getByRole("menu").locator(`[aria-label="${name}"]`);
      await trigger.focus();
      await page.keyboard.press("Enter");
      if (view === "cards") await expect(page.getByRole("menuitemradio").first()).toBeFocused();
      else await expect(item("Blue")).toBeFocused();
      await page.keyboard.press("End");
      await expect(page.getByRole("menuitem", { name: "None" })).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("menuitemradio").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Enter");
      if (view === "cards") await page.keyboard.press("b");
      await expect(item("Blue")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Tab");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
    const said = page.locator("#announcer");
    await page.locator('.outline-scene[data-scene-id="s0"] .outline-heading').focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect(said).toHaveText("Scene moved to position 2 of 3.");
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await page.locator('.cards-card[data-scene-id="s0"]').focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(said).toHaveText("Scene moved to position 3 of 3.");
    await page.evaluate(() => (window as any).__app.setView("script"));
    await page.locator('.navigator-list [data-scene-id="s0"]').focus();
    await page.keyboard.press("Alt+ArrowUp");
    await expect(said).toHaveText("Scene moved to position 2 of 3.");
  } finally { await close(electronApp, page); }
});

test("cards show the characters and length of each scene", async () => {
  await withApp(async (page) => {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));
    const office = page.locator(`.cards-card[data-scene-id="s2"]`);
    await expect(office.locator(".cards-characters")).toHaveText("NELL");
    await expect(office.locator(".structure-length")).toContainText(/\d/);
  });
});

test("opening another document with a draft pending does not blank the window", async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));
    // A synopsis being typed, then the window swaps in another document before the draft is written.
    await page.locator(`.cards-card[data-scene-id="s2"] textarea`).fill("typed just before the swap");
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.setSession(app.session.constructor.untitled());
    });
    await page.waitForTimeout(900);
    expect(errors).toEqual([]);
    await expect(page.locator(".shell")).toHaveCount(1);
    // The new script has only its empty first heading, so there are no cards yet.
    await expect(page.locator(".cards .empty-note")).toBeVisible();
    await expect(page.locator(".cards-card")).toHaveCount(0);
    expect((await rows(page)).filter((r) => r.startsWith("synopsis:"))).toEqual([]);
  });
});

test("a field that commits after its scene is gone reports it instead of throwing", async () => {
  await withApp(async (page) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));
    const field = page.locator(`.cards-card[data-scene-id="s4"] textarea`);
    await field.fill("typing");
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.deleteParagraph("s4"));
    });
    await field.blur().catch(() => undefined);
    await expect(page.getByText("no longer in the script")).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test("dragging inside a focused title field selects text; an unfocused one still drags its row", async () => {
  await withApp(async (page) => {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("outline"));
    const before = await rows(page);
    const input = page.locator(`.outline-section[data-section-id="act1"] input`);
    const box = (await input.boundingBox())!;
    await input.click();
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + box.height / 2 + 1, { steps: 10 });
    await page.mouse.up();
    const selection = await page.evaluate(() => {
      const field = document.activeElement as HTMLInputElement;
      return [field.tagName, field.selectionEnd! - field.selectionStart!];
    });
    expect(selection[0]).toBe("INPUT");
    expect(selection[1]).toBeGreaterThan(0);
    expect(await rows(page)).toEqual(before);
    // The row is draggable again afterwards.
    await expect(page.locator(`.outline-section[data-section-id="act1"]`)).toHaveAttribute("draggable", "true");
  });
});

test("scenes reveal in the editor through the script view, with the editor already registered or mounting late", async () => {
  await withApp(async (page) => {
    await loadScript(page, smallScript());
    const caret = () => page.evaluate(() => {
      const app = (window as any).__app;
      return [app.ui.view, app.editor?.getSelection()?.head.paragraphId ?? null];
    });
    // The real editor is mounted in the script view. The caret scene is highlighted in the navigator and follows the selection.
    await expect.poll(() => page.evaluate(() => !!(window as any).__app.editor)).toBe(true);
    await page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "c2", offset: 0 }));
    await expect(page.locator(".navigator-row.on")).toHaveAttribute("data-scene-id", "s2");
    await page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "a3", offset: 2 }));
    await expect(page.locator(".navigator-row.on")).toHaveAttribute("data-scene-id", "s3");

    // From the cards view: the view switches back to the script and the caret lands on the heading.
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await page.locator(`.cards-card[data-scene-id="s1"] h3`).dblclick();
    await expect.poll(caret).toEqual(["script", "s1"]);
    await expect(page.locator(".navigator-row.on")).toHaveAttribute("data-scene-id", "s1");

    // From the outline: the script view mounts a new editor after the switch, and the reveal waits for it.
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await expect.poll(() => page.evaluate(() => (window as any).__app.editor)).toBe(null);
    await page.locator(`.outline-scene[data-scene-id="s4"] .outline-heading`).click();
    await expect.poll(caret).toEqual(["script", "s4"]);
    await expect(page.locator('.editor-p[data-id="s4"]')).toBeInViewport();
  });
});

test("a Final Draft file says what it leaves out only while the script holds some of it, until dismissed", async () => {
  await withApp(async (page) => {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".structure-notice")).toHaveCount(0);
    await page.evaluate(() => { (window as any).__app.session.format = "fdx"; (window as any).__app.emit(); (window as any).__app.session.markDirty(); });
    const notice = page.locator(".structure-notice");
    await expect(notice).toHaveText(/^Final Draft files leave out sections\./);
    await page.evaluate(() => (window as any).__app.setView("outline"));
    await expect(notice).toHaveCount(1);
    await expect(notice.getByRole("button", { name: "Save as…" })).toBeVisible();
    // Beats are left out too, and the notice says so while they are there.
    await page.evaluate(() => (window as any).__app.setView("beats"));
    await page.getByRole("button", { name: "New beat", exact: true }).click();
    await expect(notice).toContainText("leave out sections and beats.");
    // Nothing to lose, no notice: its scene synopses stay in a Final Draft file.
    const load = (specs: Spec[]) => loadScript(page, specs);
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    await load(smallScript().filter((p) => p.type !== "section"));
    await expect(notice).toHaveCount(0);
    await load(smallScript());
    await expect(notice).toHaveCount(1);
    // Closing it lasts for this document, in every planning view.
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);
    for (const view of ["cards", "outline", "storyMap"]) {
      await page.evaluate((id) => (window as any).__app.setView(id), view);
      await expect(page.locator(".plan-header")).toBeVisible();
      await expect(notice).toHaveCount(0);
    }
  });
});

/** Answer the save dialog with this path. */
async function saveTo(electronApp: ElectronApplication, path: string): Promise<void> {
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
  }, path);
}

/** The paragraphs of a saved .screenplay file, as "type:text" rows. */
function savedRows(path: string): string[] {
  if (!existsSync(path)) return [];
  return decodeNative(new Uint8Array(readFileSync(path))).doc.toScript().paragraphs.map((p) => `${p.type}:${p.runs.map((r) => r.text).join("")}`);
}

test("Save, Export and closing write a section title or synopsis that is still being typed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-structure-"));
  const { electronApp, page } = await launch();
  try {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("outline"));
    const native = join(dir, "Draft.screenplay");
    await saveTo(electronApp, native);
    await runCommand(page, "file.saveAs");
    await expect.poll(() => savedRows(native)).toContain("section:ACT ONE");

    // A section title typed with the field still focused: Save writes it and leaves the window clean.
    const title = page.locator(`.outline-section[data-section-id="act1"] input`);
    await title.fill("ACT I");
    await expect(title).toBeFocused();
    await runCommand(page, "file.save");
    await expect.poll(() => savedRows(native)).toContain("section:ACT I");
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);

    // A synopsis inside its pause: Export writes it.
    const fountain = join(dir, "Draft.fountain");
    await saveTo(electronApp, fountain);
    await page.locator(`.outline-scene[data-scene-id="s4"] textarea`).fill("Nell makes her offer.");
    await runCommand(page, "file.exportFountain");
    await expect.poll(() => existsSync(fountain) && readFileSync(fountain, "utf8")).toContain("= Nell makes her offer.");

    // Closing with a title being typed asks to save instead of dropping it. Cancel keeps the window.
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await title.fill("THE FIRST ACT");
    await electronApp.evaluate(() => {
      (globalThis as any).asked = 0;
      (globalThis as any).e2eMessageBox = () => ((globalThis as any).asked++, 2);
    });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked)).toBe(1);
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    expect(await rows(page)).toContain("section:THE FIRST ACT");
  } finally {
    await close(electronApp, page);
  }
});

test("cards and outline fields keep writing to the script after Revert to Saved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-structure-"));
  const { electronApp, page } = await launch();
  try {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await saveTo(electronApp, join(dir, "Draft.screenplay"));
    await runCommand(page, "file.saveAs");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    // Change something, then revert: the reopened document has the same scene IDs, so the cards stay mounted.
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.insertText("a1", 0, "Cold. "));
    });
    const before = await page.evaluate(() => (window as any).__app.session.id);
    await electronApp.evaluate(() => {
      (globalThis as any).e2eMessageBox = () => 0;
    });
    await runCommand(page, "file.revert");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.id)).not.toBe(before);
    expect(await rows(page)).toContain("action:Wind.");

    const synopsis = page.locator(`.cards-card[data-scene-id="s2"] textarea`);
    await synopsis.fill("After the revert.");
    await synopsis.blur();
    await expect.poll(() => rows(page)).toContain("synopsis:After the revert.");
    const title = page.locator(".cards-divider input").first();
    await title.fill("ACT I");
    await title.press("Enter");
    await expect.poll(() => rows(page)).toContain("section:ACT I");
  } finally {
    await close(electronApp, page);
  }
});

test("a read-only script shows the cards, outline and title page disabled", async () => {
  await withApp(async (page) => {
    await loadScript(page, smallScript());
    await page.evaluate(() => (window as any).__app.session.setReadOnly(true));

    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".structure-readonly")).toBeVisible();
    const card = page.locator(`.cards-card[data-scene-id="s2"]`);
    await expect(card.locator("textarea")).toBeDisabled();
    await expect(card.locator(".structure-swatch")).toBeDisabled();
    await expect(card).not.toHaveAttribute("draggable", "true");
    await expect(page.locator(".cards-divider input").first()).toBeDisabled();
    await expect(page.locator(`.navigator-row[data-scene-id="s2"]`)).not.toHaveAttribute("draggable", "true");

    await page.evaluate(() => (window as any).__app.setView("outline"));
    await expect(page.locator(`.outline-section[data-section-id="act1"] input`)).toBeDisabled();
    await expect(page.locator(`.outline-scene[data-scene-id="s4"] textarea`)).toBeDisabled();
    await expect(page.getByRole("button", { name: "Add section" })).toBeDisabled();
    await expect(page.locator(`.outline-section[data-section-id="act1"]`).getByLabel("Remove section")).toBeDisabled();

    await runCommand(page, "title-page.edit");
    await expect(page.locator('.title-page-form input[name="Title"]')).toBeDisabled();
    await expect(page.locator(".title-page-form button[type=submit]")).toBeDisabled();
    await expect(page.locator(".title-page-note")).toHaveText("This script is read-only, so the title page can't be changed.");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => (window as any).__app.commands.find((c: any) => c.id === "structure.numberScenes").enabled((window as any).__app))).toBe(false);

    // Leaving read-only turns them back on.
    await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
    await expect(page.locator(`.outline-scene[data-scene-id="s4"] textarea`)).toBeEnabled();
    await expect(page.locator(".structure-readonly")).toHaveCount(0);
  });
});

const receive = (page: Page, peer: ScreenplayDoc) =>
  page.evaluate(update => (window as any).__app.session.doc.applyUpdate(new Uint8Array(update), "remote"), Array.from(peer.encodeState()));

/** Type in a scene while a co-writer moves it and deletes the letter the typing comes after, which leaves no place for it. */
async function leaveBehind(page: Page, peer: ScreenplayDoc): Promise<void> {
  moveScene(peer, "s2", null);
  peer.deleteText("d2", 3, 1);
  await page.evaluate(() => {
    const session = (window as any).__app.session;
    session.edit(() => session.doc.insertText("d2", 4, "LEFT BEHIND "));
  });
  await receive(page, peer);
}

test("typing in a scene that a co-writer moves goes along, and the writer types on at the same letters", async () => {
  await withApp(async page => {
    await loadScript(page, smallScript());
    const state = await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()) as number[]);
    const peer = ScreenplayDoc.fromUpdate(new Uint8Array(state));
    const line = () => page.evaluate(() => (window as any).__app.session.doc.paragraph("d2").runs.map((run: any) => run.text).join(""));
    const select = (from: number, to = from) => page.evaluate(([from, to]) => (window as any).__app.editor.setSelection({ paragraphId: "d2", offset: from }, { paragraphId: "d2", offset: to }), [from, to]);
    try {
      await page.locator(".ProseMirror").first().click();
      await select(4);
      await page.keyboard.type(", th");
      moveScene(peer, "s2", null);
      await receive(page, peer);
      expect(await line()).toBe("Well, th?");
      await expect(page.locator('.editor-p[data-id="a5"] ~ .editor-p[data-id="d2"]')).toHaveText("Well, th?");
      await page.keyboard.type("en");
      expect(await line()).toBe("Well, then?");

      // A selection from before the typing to its end stays on its letters too.
      peer.applyUpdate(new Uint8Array(await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()) as number[])));
      await select(10);
      await page.keyboard.type(" now");
      await select(2, 14);
      moveScene(peer, "s2", "s4");
      await receive(page, peer);
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("ll, then now");
      await expect(page.getByRole("button", { name: /left behind by a co-writer/ })).toHaveCount(0);

      await page.evaluate(() => { const { undo } = (window as any).__app.session; while (undo.undoStack.length) undo.undo(); });
      expect(await line()).toBe("Well?");
      expect(await page.evaluate(() => (window as any).__app.session.doc.body.toString())).not.toMatch(/then|now/);
    } finally { peer.ydoc.destroy(); }
  });
});

test("a composition and the view follow a scene that a co-writer moves far away", async () => {
  await withApp(async page => {
    const script = smallScript();
    script.push(...Array.from({ length: 200 }, (_, i) => ({ id: `long${i}`, type: "action" as const, text: `Line ${i} of a long scene.` })));
    await loadScript(page, script);
    const peer = ScreenplayDoc.fromUpdate(new Uint8Array(await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()) as number[])));
    try {
      await page.locator(".ProseMirror").first().click();
      await page.evaluate(() => (window as any).__app.editor.setSelection({ paragraphId: "d2", offset: 0 }, { paragraphId: "d2", offset: 4 }));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
      moveScene(peer, "s2", null);
      await receive(page, peer);
      await cdp.send("Input.insertText", { text: "é" });
      const line = page.locator('.editor-p[data-id="long199"] ~ .editor-p[data-id="d2"]');
      await expect(line).toHaveText("é?");
      await expect(line).toBeInViewport();

      // The page breaks between the two places are drawn again a moment later.
      moveScene(peer, "s2", "s4");
      await receive(page, peer);
      await expect(page.locator('.editor-p[data-id="d2"] ~ .editor-p[data-id="long0"]')).toHaveCount(1);
      await page.waitForTimeout(700);
      await expect(page.locator('.editor-p[data-id="d2"]')).toBeInViewport();
    } finally { peer.ydoc.destroy(); }
  });
});

test("typing that a co-writer's move leaves without a place has a session notice and keeps the typist's Undo", async () => {
  await withApp(async page => {
    await loadScript(page, smallScript());
    const state = await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()) as number[]);
    const peer = ScreenplayDoc.fromUpdate(new Uint8Array(state));
    try {
      await leaveBehind(page, peer);
      const notice = page.getByRole("button", { name: "Your typing was left behind by a co-writer's change · Review" });
      await expect(notice).toBeVisible();
      await notice.click();
      await expect(page.getByRole("textbox", { name: `Text left behind from ${OFFICE}` })).toHaveValue("LEFT BEHIND ");
      await page.getByRole("button", { name: "Show the scene" }).click();
      await expect(page.locator('.editor-p[data-id="s2"]')).toBeVisible();
      await expect(notice).toBeVisible();
      await page.evaluate(() => (window as any).__app.session.undo.undo());
      await expect(notice).toHaveCount(0);
      await page.evaluate(() => (window as any).__app.session.undo.redo());
      await expect(notice).toHaveCount(0);
      expect(await page.evaluate(() => (window as any).__app.session.doc.body.toString())).toContain("LEFT BEHIND ");
    } finally { peer.ydoc.destroy(); }
  });
});

test("scene move review selects stranded text for manual cutting and dismisses only the notice", async () => {
  await withApp(async page => {
    await loadScript(page, smallScript());
    const state = await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()) as number[]);
    const peer = ScreenplayDoc.fromUpdate(new Uint8Array(state));
    try {
      await leaveBehind(page, peer);
      const notice = page.getByRole("button", { name: "Your typing was left behind by a co-writer's change · Review" });
      await notice.click();
      await expect(page.getByRole("button", { name: /^Move it into/ })).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: `Text left behind from ${OFFICE}` })).toHaveAttribute("readonly", "");
      const before = await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()));
      await page.getByRole("button", { name: "Show where it is now" }).click();
      await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("LEFT BEHIND ");
      expect(await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()))).toEqual(before);
      await notice.click();
      await page.getByRole("button", { name: "Leave it here", exact: true }).press("Enter");
      await expect(page.getByRole("dialog", { name: "Scene Move Conflicts" }).getByRole("button", { name: "Done", exact: true })).toBeFocused();
      await expect(page.getByRole("dialog", { name: "Scene Move Conflicts" }).getByRole("status")).toHaveText("No moves to review.");
      await expect(notice).toHaveCount(0);
      expect(await page.evaluate(() => Array.from((window as any).__app.session.doc.encodeState()))).toEqual(before);
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await page.evaluate(() => (window as any).__app.session.undo.undo());
      await page.evaluate(() => (window as any).__app.session.undo.redo());
      await expect(notice).toHaveCount(0);
    } finally { peer.ydoc.destroy(); }
  });
});

test("the empty heading of a new script is no scene to number, omit, move, report or break down", async () => {
  await withApp(async page => {
    const enabled = () => page.evaluate(() => {
      const app = (window as any).__app;
      return ["structure.goToScene", "structure.numberScenes", "revisions.omitScene", "scenes.operations"].filter((id) => app.commands.find((c: any) => c.id === id).enabled(app));
    });
    expect(await enabled()).toEqual([]);
    await runCommand(page, "reports.open");
    await expect(page.locator(".reports-toolbar").first()).toContainText("0 scenes");
    await page.keyboard.press("Escape");
    await runCommand(page, "reports.sides");
    await expect(page.locator(".reports-sides-list")).toHaveText("This script has no scenes.");
    await page.keyboard.press("Escape");
    await runCommand(page, "delivery.sides");
    await expect(page.locator(".delivery-scene-list")).toHaveText("No scenes yet.");
    await page.keyboard.press("Escape");
    await runCommand(page, "breakdown.suggest");
    await expect(page.locator(".breakdown-scene")).toHaveText("Place the cursor in a scene.");
    await page.evaluate(() => (window as any).__app.editor.focus());
    await page.keyboard.type("int. barn - night");
    await expect(page.locator(".breakdown-scene")).toHaveText("Scene 1: INT. BARN - NIGHT");
    expect(await enabled()).toHaveLength(4);
    await runCommand(page, "structure.goToScene");
    await page.keyboard.type("harbor");
    // One line, not squeezed into the column for the scene number.
    const none = page.locator(".navigator-goto-none");
    await expect(none).toHaveText("No matching scene");
    expect((await none.boundingBox())!.height).toBeLessThan(40);
  });
});
