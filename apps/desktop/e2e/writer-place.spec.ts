// A long script stays where the writer is when a sidebar, the window or the zoom changes the size of every page.
import { expect, test } from "@playwright/test";
import { launch, quit, runCommand } from "./helpers.ts";

test("the writer's line holds its place through sidebars, window sizes and zoom", async () => {
  test.setTimeout(90_000);
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const app = (window as any).__app, line = "The crane groans over the black water while the ferry lights drift out and one gull circles. ";
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: Array.from({ length: 110 }, (_, i) => [
        { id: `h${i}`, sceneId: `s${i}`, type: "sceneHeading", runs: [{ text: `INT. ROOM ${i} - DAY` }] },
        { id: `a${i}`, type: "action", runs: [{ text: line.repeat(6) }] },
        { id: `c${i}`, type: "character", runs: [{ text: "NOOR" }] },
        { id: `d${i}`, type: "dialogue", runs: [{ text: line.repeat(5) }] },
        { id: `b${i}`, type: "action", runs: [{ text: line.repeat(4) }] },
      ]).flat() }));
      app.session.undo.clear();
    });
    const size = (width: number, height = 860) => electronApp.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!), [width, height]);
    const top = (id: string) => page.evaluate((id) => document.querySelector(`.editor-p[data-id="${id}"]`)!.getBoundingClientRect().top
      - document.querySelector(".editor-scroll")!.getBoundingClientRect().top, id);
    const holds = async (id: string) => {
      const start = await top(id);
      const steps: [string, () => Promise<unknown>][] = [
        ["open the right sidebar", () => runCommand(page, "rewrite.open")],
        ["close the left sidebar", () => runCommand(page, "workspace.leftSidebar")],
        ["open the left sidebar", () => runCommand(page, "workspace.leftSidebar")],
        ["close the right sidebar", () => runCommand(page, "workspace.rightSidebar")],
        ["narrow window", () => size(1000)], ["wide window", () => size(1600)], ["first window", () => size(1280)],
        ["zoom in", () => runCommand(page, "editor.zoomIn")], ["zoom out", () => runCommand(page, "editor.zoomOut")],
        ["actual size", () => runCommand(page, "editor.zoomReset")], ["fit width", () => runCommand(page, "editor.zoomFit")],
      ];
      for (const [name, step] of steps) {
        await step();
        await page.waitForTimeout(350);
        expect(Math.abs(await top(id) - start), name).toBeLessThan(3);
      }
    };
    await size(1280);
    await page.waitForTimeout(500);

    await page.evaluate(() => { const { editor } = (window as any).__app; editor.revealParagraph("c60", { select: true }); editor.focus(); });
    await page.waitForTimeout(400);
    await holds("c60");

    // Reading elsewhere, with the cursor's line off screen, the top line holds instead.
    await page.evaluate(() => document.querySelector('.editor-p[data-id="h90"]')!.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(400);
    await holds("h90");

    // A shorter window keeps the cursor's line in view.
    await page.evaluate(() => {
      const { editor } = (window as any).__app, scroll = document.querySelector(".editor-scroll")!;
      editor.revealParagraph("c60", { select: true });
      scroll.scrollTop += document.querySelector('.editor-p[data-id="c60"]')!.getBoundingClientRect().top - scroll.getBoundingClientRect().bottom + 60;
    });
    await page.waitForTimeout(400);
    await size(1280, 520);
    await page.waitForTimeout(400);
    expect(await top("c60")).toBeGreaterThan(0);
    expect(await top("c60")).toBeLessThan(await page.evaluate(() => document.querySelector(".editor-scroll")!.clientHeight - 10));
  } finally { await quit(electronApp); }
});

test("a new script opens at its very top, with the writing tip in full", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 860));
    await page.waitForTimeout(400);
    await page.locator(".editor-pm").click();
    await page.keyboard.type("int. kitchen - night");
    for (const command of ["editor.zoomFit", "editor.zoomIn", "editor.zoomReset", "editor.zoomFit"]) {
      await runCommand(page, command);
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => {
        const scroll = document.querySelector(".editor-scroll")!;
        return [scroll.scrollTop, document.querySelector(".editor-hint")!.getBoundingClientRect().top >= scroll.getBoundingClientRect().top];
      }), command).toEqual([0, true]);
    }
  } finally { await quit(electronApp); }
});

test("messages leave the page where it is, and the line being typed stays above them", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: Array.from({ length: 80 }, (_, i) => ({ id: `a${i}`, type: "action", runs: [{ text: `Line ${i}.` }] })) }));
    });
    await page.waitForTimeout(500);
    const now = () => page.evaluate(() => {
      const { view } = (window as any).__app.editor;
      return { scroll: document.querySelector(".editor-scroll")!.scrollTop, line: view.coordsAtPos(view.state.selection.head).bottom, messages: document.querySelector(".toasts")!.getBoundingClientRect().top };
    });
    await page.evaluate(() => {
      const app = (window as any).__app, scroll = document.querySelector(".editor-scroll")!;
      app.editor.setSelection({ paragraphId: "a40", offset: 8 });
      app.editor.focus();
      scroll.scrollTop += document.querySelector('.editor-p[data-id="a40"]')!.getBoundingClientRect().bottom - scroll.getBoundingClientRect().bottom + 10;
    });
    const before = await now();
    await page.evaluate(() => ["One.", "Two.", "Three."].forEach((message) => (window as any).__app.toast(message)));
    await expect(page.locator(".toast")).toHaveCount(3);
    await page.waitForTimeout(300);
    const shown = await now();
    expect(shown.scroll).toBe(before.scroll);
    expect(shown.line).toBeGreaterThan(shown.messages);
    await page.keyboard.type(" More");
    const typed = await now();
    expect(typed.line).toBeLessThan(typed.messages);
    await page.evaluate(() => { const app = (window as any).__app; for (const { id } of app.ui.toasts) app.dismissToast(id); });
    await expect(page.locator(".toast")).toHaveCount(0);
    expect((await now()).scroll).toBe(typed.scroll);
  } finally { await quit(electronApp); }
});
