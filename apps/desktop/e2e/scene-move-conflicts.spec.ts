import { expect, test } from "@playwright/test";
import { moveScene, ScreenplayDoc } from "@screenplay/engine";
import { writeFileSync } from "node:fs";
import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

/** A real key press, which the main process turns into the command. */
const pressUndo = (electronApp: Awaited<ReturnType<typeof launch>>["electronApp"], ...modifiers: "shift"[]) => electronApp.evaluate(({ BrowserWindow }, keys) => {
  const { webContents } = BrowserWindow.getAllWindows()[0]!;
  webContents.sendInputEvent({ type: "keyDown", keyCode: "Z", modifiers: keys });
  webContents.sendInputEvent({ type: "keyUp", keyCode: "Z", modifiers: keys });
}, [process.platform === "darwin" ? "cmd" as const : "ctrl" as const, ...modifiers]);

test("a saved move conflict shows both versions, opens the right copy for editing and lets Undo restore the notice", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "The boat drifts." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1");
  moveScene(b, "h2", null);
  a.insertText("a", 15, " north");
  b.format("a", 4, 4, { italic: true });
  a.applyUpdate(b.encodeState(), "net");
  const file = test.info().outputPath("Pier.screenplay");
  writeFileSync(file, encodeNative(a));
  a.ydoc.destroy();
  b.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    const compare = page.getByRole("button", { name: /Two copies of a scene/ });
    await compare.click();
    const modal = page.getByRole("dialog", { name: "Scene Move Conflicts" });
    await expect(modal).toContainText("The boat drifts north.");
    await expect(modal.locator("em")).toHaveText("boat");
    await modal.getByRole("button", { name: "Show second copy" }).click();
    const heading = await page.locator(".editor-t-sceneHeading").last().getAttribute("data-id");
    expect(heading).toBeTruthy();
    await expect.poll(() => page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe(heading);
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.evaluate(() => window.__app.setView("cards"));
    await expect(page.locator(".editor-pm")).toHaveCount(0);
    await compare.click();
    await modal.getByRole("button", { name: "Show first copy" }).click();
    await expect.poll(() => page.evaluate(() => window.__app.editor?.currentParagraphId())).toBe("h2");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await compare.click();
    await modal.getByRole("button", { name: "Keep both" }).click();
    await expect(modal).toContainText("No moves to review");
    await expect(modal.getByRole("button", { name: "Done" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(compare).toHaveCount(0);
    await runCommand(page, "editor.undo");
    await expect(compare).toBeVisible();
    await expect(page.locator(".editor-t-sceneHeading", { hasText: "PIER" })).toHaveCount(2);
  } finally { await close(electronApp, page); }
});

test("one copy can be kept, after showing the words only the other has, and an emptied copy ends the notice", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    ...Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, type: "action" as const, runs: [{ text: `Wave ${i} breaks on the pier.` }] })),
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1");
  moveScene(b, "h2", null);
  a.insertText("a10", 0, "Slowly. ");
  a.applyUpdate(b.encodeState(), "net");
  const file = test.info().outputPath("Waves.screenplay");
  writeFileSync(file, encodeNative(a));
  a.ydoc.destroy();
  b.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    const compare = page.getByRole("button", { name: /Two copies of a scene/ });
    const modal = page.getByRole("dialog", { name: "Scene Move Conflicts" });
    const text = () => page.evaluate(() => window.__app.session.script().paragraphs.map(p => p.runs.map(r => r.text).join("")));
    const before = await text();
    await compare.click();
    // The line that differs is far down both copies, and in view in both.
    await expect(modal.locator(".differs")).toHaveCount(2);
    for (const line of await modal.locator(".differs").all()) await expect(line).toBeInViewport();
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.e2eMessageBox = (options: any) => { g.asked = options; return 0; };
    });
    await modal.getByRole("button", { name: "Keep second copy only" }).click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked?.detail)).toContain("Slowly. Wave 10 breaks on the pier.");
    expect(await text()).toEqual(before);
    await confirmNextPrompt(electronApp);
    await modal.getByRole("button", { name: "Keep second copy only" }).click();
    await expect(modal).toContainText("No moves to review");
    await page.keyboard.press("Escape");
    await expect(compare).toHaveCount(0);
    expect(await text()).toEqual(["INT. HALL - DAY", "INT. OFFICE - NIGHT", "EXT. PIER - DAY", ...Array.from({ length: 12 }, (_, i) => `Wave ${i} breaks on the pier.`)]);
    expect(await page.evaluate(() => window.__app.session.doc.scenes().at(-1)!.headingId)).toBe("h2");
    await runCommand(page, "editor.undo");
    expect(await text()).toEqual(before);
    await expect(compare).toBeVisible();
    // Emptying one copy by hand ends it too, though its blank heading is still there.
    await page.evaluate(() => {
      const { session } = window.__app, scene = session.doc.scenes().at(-1)!;
      session.edit(() => {
        for (const id of scene.paragraphIds.slice(1).reverse()) session.doc.deleteParagraph(id);
        session.doc.deleteText(scene.headingId, 0, 100);
      });
    });
    await expect(compare).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("Undo takes back a decision while the dialog is open and right after it closes, and nothing from before it", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    { id: "line", type: "action", runs: [{ text: "The boat drifts." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
    { id: "h4", type: "sceneHeading", sceneId: "h4", runs: [{ text: "EXT. ROAD - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState()), c = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1"); moveScene(b, "h2", "h4"); moveScene(c, "h2", null);
  b.insertText("line", 15, " north");
  c.insertText("line", 15, " south");
  a.applyUpdate(b.encodeState(), "net");
  a.applyUpdate(c.encodeState(), "net");
  const file = test.info().outputPath("Undo.screenplay");
  writeFileSync(file, encodeNative(a));
  for (const doc of [a, b, c]) doc.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    const press = (...modifiers: "shift"[]) => pressUndo(electronApp, ...modifiers);
    const text = () => page.evaluate(() => window.__app.session.script().paragraphs.map(p => p.runs.map(r => r.text).join("")));
    const open = page.getByRole("button", { name: /Compare/ }), modal = page.getByRole("dialog", { name: "Scene Move Conflicts" }), pairs = modal.getByRole("group");
    await page.evaluate(() => { const { session } = window.__app; session.edit(() => session.doc.insertText("h1", 15, "S")); });
    const before = await text();
    await open.click();
    await expect(pairs).toHaveCount(2);
    // What the writer typed before stays, as it is out of sight.
    await press();
    await page.waitForTimeout(200);
    expect(await text()).toEqual(before);

    const keep = async (name: string) => {
      await confirmNextPrompt(electronApp);
      await pairs.first().getByRole("button", { name }).click();
    };
    for (const name of ["Keep first copy only", "Keep second copy only"]) {
      await keep(name);
      await expect(pairs).toHaveCount(1);
      const kept = await text();
      await press();
      await expect(pairs).toHaveCount(2);
      expect(await text()).toEqual(before);
      await expect(pairs.first()).toContainText("The boat drifts north.");
      await expect(modal.getByRole("alert")).toHaveCount(0);
      await press("shift");
      await expect(pairs).toHaveCount(1);
      expect(await text()).toEqual(kept);
      expect(await modal.evaluate((dialog) => dialog.contains(document.activeElement))).toBe(true);
      await press();
      await expect(pairs).toHaveCount(2);
      // The same pair can be decided again, and only that much goes back.
      await press();
      await page.waitForTimeout(200);
      expect(await text()).toEqual(before);
    }

    // Both decided, with Done in focus: one Undo for each.
    await keep("Keep first copy only");
    await expect(pairs).toHaveCount(1);
    await keep("Keep first copy only");
    await expect(modal).toContainText("No moves to review");
    await expect(modal.getByRole("button", { name: "Done" })).toBeFocused();
    await press();
    await expect(pairs).toHaveCount(1);
    await expect(modal).not.toContainText("No moves to review");
    await press();
    await expect(pairs).toHaveCount(2);
    expect(await text()).toEqual(before);

    // And with the dialog closed, also when Find had the keyboard before.
    await page.keyboard.press("Escape");
    await runCommand(page, "editor.find");
    await expect(page.getByLabel("Find", { exact: true })).toBeFocused();
    await open.click();
    await keep("Keep second copy only");
    await expect(pairs).toHaveCount(1);
    await modal.getByRole("button", { name: "Done" }).click();
    await expect(page.locator(".editor-pm")).toBeFocused();
    await press();
    await expect.poll(text).toEqual(before);
    await open.click();
    await expect(pairs).toHaveCount(2);
  } finally { await close(electronApp, page); }
});

test("three different versions open as two separate comparisons", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    { id: "line", type: "action", runs: [{ text: "The boat drifts." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
    { id: "h4", type: "sceneHeading", sceneId: "h4", runs: [{ text: "EXT. ROAD - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState()), c = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1"); moveScene(b, "h2", "h4"); moveScene(c, "h2", null);
  b.insertText("line", 15, " north");
  c.insertText("line", 15, " south");
  a.applyUpdate(b.encodeState(), "net");
  a.applyUpdate(c.encodeState(), "net");
  const file = test.info().outputPath("Three.screenplay");
  writeFileSync(file, encodeNative(a));
  for (const doc of [a, b, c]) doc.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    await page.getByRole("button", { name: "Compare scene copies" }).click();
    const modal = page.getByRole("dialog", { name: "Scene Move Conflicts" });
    const first = modal.getByRole("group", { name: /PIER.*1 of 2/ });
    const second = modal.getByRole("group", { name: /PIER.*2 of 2/ });
    await expect(first).toContainText("The boat drifts north.");
    await expect(second).toContainText("The boat drifts south.");
    await first.getByRole("button", { name: "Keep both" }).press("Enter");
    await expect(modal.getByRole("group")).toHaveCount(1);
    await expect(modal.getByRole("region", { name: "First copy" })).toBeFocused();
    await expect(modal).toContainText("The boat drifts south.");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /Two copies of a scene/ })).toBeVisible();
    await expect(page.locator(".editor-t-sceneHeading", { hasText: "PIER" })).toHaveCount(3);
  } finally { await close(electronApp, page); }
});

test("a saved replacement and dialogue formatting follow the scene after both writers quit", async () => {
  const file = test.info().outputPath("Window.screenplay");
  const mover = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. KITCHEN - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "c", type: "character", runs: [{ text: "ADA" }] },
    { id: "d", type: "action", runs: [{ text: "Close the big window." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "EXT. ROAD - NIGHT" }] },
  ] });
  writeFileSync(file, encodeNative(mover));
  const writer = await launch([file]);
  try {
    await expect.poll(() => writer.page.evaluate(() => window.__app.session.name)).toBe("Window");
    await writer.page.evaluate(() => {
      const { session } = window.__app;
      session.edit(() => {
        session.doc.rewriteText("d", "Shut the window.");
        session.doc.setType("d", "dialogue");
        session.doc.format("d", 9, 6, { italic: true });
      });
    });
    await runCommand(writer.page, "file.save");
    await expect.poll(() => writer.page.evaluate(() => window.__app.session.dirty)).toBe(false);
  } finally { await close(writer.electronApp, writer.page); }
  for (let i = 0; i < 40; i++) moveScene(mover, "h2", i % 2 ? "h1" : null);
  const update = Array.from(mover.encodeState());
  mover.ydoc.destroy();
  const restarted = await launch([file], writer.userData);
  try {
    await expect.poll(() => restarted.page.evaluate(() => window.__app.session.name)).toBe("Window");
    const result = await restarted.page.evaluate(state => {
      const { session } = window.__app;
      session.doc.applyUpdate(new Uint8Array(state), "net");
      const line = session.doc.paragraph("d");
      return { ids: session.script().paragraphs.map(p => p.id), text: line.runs.map(r => r.text).join(""),
        type: line.type, italic: line.runs.filter(r => r.italic).map(r => r.text).join(""), notices: session.moveConflicts.length };
    }, update);
    expect(result).toEqual({ ids: ["h2", "c", "d", "h1", "h3"], type: "dialogue", text: "Shut the window.", italic: "window", notices: 0 });
  } finally { await close(restarted.electronApp, restarted.page); }
});

test("Undo in the dialog leaves the script behind it alone when a co-writer has changed what was decided", async () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. PIER - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "The boat drifts." }] },
    { id: "h3", type: "sceneHeading", sceneId: "h3", runs: [{ text: "INT. OFFICE - NIGHT" }] },
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1");
  moveScene(b, "h2", null);
  a.applyUpdate(b.encodeState(), "net");
  const file = test.info().outputPath("Pier.screenplay");
  writeFileSync(file, encodeNative(a));
  a.ydoc.destroy();
  b.ydoc.destroy();
  const { electronApp, page } = await launch([file]);
  try {
    const compare = page.getByRole("button", { name: /Two copies of a scene/ }), modal = page.getByRole("dialog", { name: "Scene Move Conflicts" });
    const hall = () => page.evaluate(() => window.__app.session.doc.paragraph("h1").runs[0]!.text);
    const steps = () => page.evaluate(() => [window.__app.session.undo.undoStack.length, window.__app.session.undo.redoStack.length]);
    await page.evaluate(() => { const { session } = window.__app; session.edit(() => session.doc.insertText("h1", 0, "OLD ")); });
    await compare.click();
    const pair = await page.evaluate(() => [...window.__app.session.doc.sceneCopies][0]!);
    await modal.getByRole("button", { name: "Keep both" }).click();
    await expect(modal).toContainText("No moves to review");
    await page.evaluate(([copy, first]) => { const { doc } = window.__app.session; doc.ydoc.transact(() => doc.sceneCopies.set(copy, first), "net"); }, pair);
    await expect(modal.getByRole("button", { name: "Keep both" })).toBeVisible();
    for (let i = 0; i < 3; i++) {
      await pressUndo(electronApp);
      await page.waitForTimeout(100);
    }
    expect(await hall()).toBe("OLD INT. HALL - DAY");
    expect(await steps()).toEqual([1, 0]);
    // A decision that is still as it was made does go back and forth.
    await modal.getByRole("button", { name: "Keep both" }).click();
    await expect(modal).toContainText("No moves to review");
    await pressUndo(electronApp);
    await expect(modal.getByRole("button", { name: "Keep both" })).toBeVisible();
    await pressUndo(electronApp, "shift");
    await expect(modal).toContainText("No moves to review");
    expect(await hall()).toBe("OLD INT. HALL - DAY");
  } finally { await close(electronApp, page); }
});
