// Undo and Redo in text fields outside the script.
import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

const scriptText = (page: Page) => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")).join("|"));

/** Everything a planning view can change: the paragraphs, beats and structure points. */
const contents = (page: Page) => page.evaluate(() => { const { doc } = (window as any).__app.session; return JSON.stringify([doc.paragraphs(), [...doc.meta.entries()].sort()]); });

test("a field outside the script undoes its own typing and leaves the script alone", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.locator(".editor-pm").click();
    await page.keyboard.type("INT. PIER - DAY");
    const script = await scriptText(page);
    await runCommand(page, "title-page.edit");
    const contact = page.getByLabel("Contact"), preview = page.getByRole("img", { name: "Title page preview" });
    await contact.click();
    await page.keyboard.type("Ida Marsh");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await runCommand(page, "editor.undo");
    await expect(contact).toHaveValue("Ida Marsh");
    await runCommand(page, "editor.undo");
    await expect(contact).toHaveValue("Ida");
    // React heard the change too.
    await expect(preview).not.toContainText("Marsh");
    await runCommand(page, "editor.redo");
    await expect(contact).toHaveValue("Ida Marsh");
    await expect(preview).toContainText("Ida Marsh");
    await page.keyboard.type("!");
    await runCommand(page, "editor.redo");
    await expect(contact).toHaveValue("Ida Marsh!");

    // Moving the caret starts a new step, and a paste over a selection comes back whole.
    await page.keyboard.press("Home");
    await page.keyboard.type("Ms");
    await runCommand(page, "editor.undo");
    await expect(contact).toHaveValue("Ida Marsh!");
    await contact.selectText();
    await page.keyboard.insertText("Pasted");
    await expect(contact).toHaveValue("Pasted");
    await runCommand(page, "editor.undo");
    await expect(contact).toHaveValue("Ida Marsh!");
    for (let i = 0; i < 6; i++) await runCommand(page, "editor.undo");
    await expect(contact).toHaveValue("");
    expect(await scriptText(page)).toBe(script);
  } finally { await close(electronApp, page); }
});

test("undo never brings back text the app has since replaced", async () => {
  const { electronApp, page } = await launch();
  try {
    await runCommand(page, "editor.find");
    const find = page.getByRole("textbox", { name: "Find", exact: true });
    await find.click();
    await page.keyboard.type("harbor");
    // As when the app fills a field itself, not through typing.
    await find.evaluate((field: HTMLInputElement) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "other");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await runCommand(page, "editor.undo");
    await expect(find).toHaveValue("other");
    await page.keyboard.press("End");
    await page.keyboard.type("s");
    await runCommand(page, "editor.undo");
    await runCommand(page, "editor.undo");
    await expect(find).toHaveValue("other");
  } finally { await close(electronApp, page); }
});

for (const [view, field] of [["cards", ".cards-synopsis"], ["outline", ".outline-synopsis"], ["beats", ".beats-title"], ["storyMap", ".story-map-point-name"]] as const) {
  test(`Revert ends the undo history of a field in ${view}`, async () => {
    const path = join(mkdtempSync(join(tmpdir(), "screenplay-field-undo-")), "Pier.screenplay");
    const { electronApp, page } = await launch();
    try {
      await electronApp.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
        (globalThis as any).e2eMessageBox = () => 0;
      }, path);
      await page.evaluate(() => {
        const { session } = (window as any).__app;
        session.edit(() => session.doc.load({ titlePage: [], paragraphs: [
          { id: "h1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. PIER - DAY" }] }, { id: "y1", type: "synopsis", runs: [{ text: "Old" }] },
          { id: "a1", type: "action", runs: [{ text: "The boat is gone." }] },
          { id: "h2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "EXT. ROAD - NIGHT" }] },
        ] }));
        const now = new Date().toISOString(), { meta } = session.doc;
        session.edit(() => {
          meta.set("workbench.record.beat-for-this-test", { id: "beat-for-this-test", revision: "r1", kind: "beat", title: "Old", text: "", created: now, updated: now });
          meta.set("structurePoint.point-for-this-test.name", "Old");
          meta.set("structurePoint.point-for-this-test.position", 0.5);
        });
      });
      await page.evaluate((id) => (window as any).__app.setView(id), view);
      const synopsis = page.locator(field).first();
      await expect(synopsis).toHaveValue("Old");
      await synopsis.selectText();
      await page.keyboard.insertText("New");
      await runCommand(page, "file.save");
      await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
      // An unsaved change elsewhere is what Revert drops.
      await page.evaluate(() => {
        const { session } = (window as any).__app;
        session.edit(() => session.doc.insertText("a1", 0, "Unwanted. "));
      });
      const id = await page.evaluate(() => (window as any).__app.session.id);
      await runCommand(page, "file.revert");
      expect(await page.evaluate(() => (window as any).__app.session.id)).not.toBe(id);
      const saved = await contents(page);
      expect(saved).toContain("New");
      expect(saved).not.toContain("Unwanted.");
      await synopsis.click();
      await runCommand(page, "editor.undo");
      await expect(synopsis).toHaveValue("New");
      await synopsis.blur();
      expect(await contents(page)).toBe(saved);
      // What is typed next has a history of its own.
      await synopsis.click();
      await page.keyboard.press("End");
      await page.keyboard.insertText("er");
      await runCommand(page, "editor.undo");
      await expect(synopsis).toHaveValue("New");
    } finally { await close(electronApp, page); }
  });
}
