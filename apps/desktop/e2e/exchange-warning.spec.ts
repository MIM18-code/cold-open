// Saving or exporting to a format that drops locks, revisions or tags names them, offers a copy that keeps them, and
// asks once.
import { expect, test } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

interface Box { message: string; detail: string; buttons: string[] }
/** Answer every message box with the button of this name, or cancel, and keep what was asked. */
async function answer(electronApp: ElectronApplication, button: string): Promise<void> {
  await electronApp.evaluate((_electron, name) => {
    const g = globalThis as { asked?: unknown[]; e2eMessageBox?: (options: { buttons: string[]; cancelId?: number }) => number };
    g.asked = [];
    g.e2eMessageBox = (options) => { g.asked!.push(options); const at = options.buttons.indexOf(name); return at < 0 ? options.cancelId ?? 0 : at; };
  }, button);
}
const asked = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as { asked?: unknown }).asked) as Promise<Box[]>;
const saveTo = (electronApp: ElectronApplication, path: string) => electronApp.evaluate(({ dialog }, filePath) => {
  dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
}, path);
const settled = (page: Page) => page.waitForTimeout(300);

test("a locked, marked and tagged draft says what Fountain drops, and hands over a Final Draft copy instead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-exchange-")), source = join(dir, "Night Ferry.fdx");
  copyFileSync(join(import.meta.dirname, "../../../docs/guide/sample/Night-Ferry-tagged.fdx"), source);
  const { electronApp, page } = await launch([source]);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(source);
    await runCommand(page, "revisions.lockPages");
    await runCommand(page, "revisions.newSet");
    await page.getByRole("button", { name: "Create revision set" }).click();
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const { session } = (window as any).__app, line = session.doc.paragraphs().find((p: any) => p.type === "dialogue");
      session.edit(() => session.doc.insertText(line.id, 0, "It was last week. "));
    });

    const fountain = join(dir, "Handoff.fountain");
    await saveTo(electronApp, fountain);
    await answer(electronApp, "Cancel");
    await runCommand(page, "file.exportFountain");
    await expect.poll(async () => (await asked(electronApp)).length).toBe(1);
    const [box] = await asked(electronApp);
    expect(box!.message).toBe("Fountain can't hold everything in “Night Ferry”.");
    expect(box!.detail).toMatch(/• \d+ locked pages\n/);
    expect(box!.detail).toContain("• Blue revision marks");
    expect(box!.detail).toMatch(/• \d+ breakdown tags/);
    expect(box!.detail).toContain("A Final Draft copy keeps all of this.");
    expect(box!.buttons).toEqual(["Export Anyway", "Export Final Draft Copy…", "Save Cold Open Copy…", "Cancel"]);
    await settled(page);
    expect(existsSync(fountain)).toBe(false);

    const copy = join(dir, "Handoff.fdx");
    await saveTo(electronApp, copy);
    await answer(electronApp, "Export Final Draft Copy…");
    await runCommand(page, "file.exportFountain");
    await expect.poll(() => existsSync(copy)).toBe(true);
    const xml = readFileSync(copy, "utf8");
    for (const kept of ["<LockedPage ", "<Revision ", "TagNumber="]) expect(xml).toContain(kept);
    // The copy asked nothing more, and the script is still the file that was open.
    expect((await asked(electronApp)).length).toBe(1);
    expect(await page.evaluate(() => (window as any).__app.session.path)).toBe(source);
  } finally { await close(electronApp, page); }
});

test("⌘S in a Fountain file asks once for each kind of loss, and Save Cold Open Copy keeps working in the copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-exchange-")), path = join(dir, "Pier.fountain");
  writeFileSync(path, "INT. PIER - DAY\n\nThe boat is gone.\n");
  const { electronApp, page } = await launch([path]);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    const type = (text: string) => page.evaluate((words) => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.insertText(session.doc.paragraphs()[1].id, 0, words));
    }, text);
    const saved = () => expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);

    await answer(electronApp, "Save Anyway");
    await type("Dawn. ");
    await runCommand(page, "file.save");
    await saved();
    expect(await asked(electronApp)).toEqual([]);

    await runCommand(page, "revisions.lockPages");
    await runCommand(page, "file.save");
    await saved();
    expect((await asked(electronApp)).map((b) => b.buttons)).toEqual([["Save Anyway", "Save Final Draft Copy…", "Save Cold Open Copy…", "Cancel"]]);
    await type("Cold. ");
    await runCommand(page, "file.save");
    await saved();
    expect((await asked(electronApp)).length).toBe(1);
    expect(readFileSync(path, "utf8")).toContain("Cold. Dawn. The boat is gone.");

    // A new kind of loss asks again.
    await page.evaluate(() => {
      const { session } = (window as any).__app, now = new Date().toISOString();
      session.edit(() => session.doc.meta.set("workbench.record.beat-for-this-test", {
        id: "beat-for-this-test", revision: "r1", kind: "beat", title: "The boat", text: "", created: now, updated: now }));
    });
    const master = join(dir, "Pier.screenplay");
    await saveTo(electronApp, master);
    await answer(electronApp, "Save Cold Open Copy…");
    await runCommand(page, "file.save");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(master);
    expect((await asked(electronApp))[0]!.detail).toContain("A Final Draft copy keeps 1 locked page, but not 1 beat.");
    await saved();
  } finally { await close(electronApp, page); }
});
