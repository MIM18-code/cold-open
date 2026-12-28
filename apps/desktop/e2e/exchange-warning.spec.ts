// Saving or exporting to a format that drops locks, revisions or tags names them, offers a copy that keeps them, and
// asks once.
import { expect, test } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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

for (const format of ["fountain", "fdx"] as const) {
  test(`${format}: a cancelled, failed or completed export never approves an overwrite`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-exchange-")), path = join(dir, `Pier.${format}`);
    if (format === "fdx") copyFileSync(join(import.meta.dirname, "../../../docs/guide/sample/Night-Ferry-tagged.fdx"), path);
    else writeFileSync(path, "INT. PIER - DAY\n\nThe boat is gone.\n");
    const original = readFileSync(path);
    const { electronApp, page } = await launch([path]);
    try {
      await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
      await runCommand(page, "view.brainstorm");
      const field = page.getByLabel("New note", { exact: true });
      await field.fill("Give the girl the ferry keys.");
      await page.getByRole("button", { name: "Done", exact: true }).click();
      const copy = join(dir, `Delivery.${format}`);
      for (const destination of [null, dir, copy]) {
        await electronApp.evaluate(({ dialog }, filePath) => {
          dialog.showSaveDialog = (async () => ({ canceled: !filePath, filePath })) as any;
        }, destination);
        await answer(electronApp, "Export Anyway");
        await runCommand(page, format === "fdx" ? "file.exportFdx" : "file.exportFountain");
        expect((await asked(electronApp))[0]?.buttons).toContain("Export Anyway");
        expect(existsSync(copy)).toBe(destination === copy);
        await answer(electronApp, "Cancel");
        await runCommand(page, "file.save");
        expect((await asked(electronApp))[0]?.buttons).toContain("Save Cold Open Copy…");
        expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
        expect(readFileSync(path)).toEqual(original);
      }
    } finally { await close(electronApp, page); }
  });
}

test("Save Anyway keeps one full local draft after close, including notes, pictures and captions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-exchange-")), path = join(dir, "Pier.fountain");
  writeFileSync(path, "INT. PIER - DAY\n\nThe boat is gone.\n");
  const { electronApp, page, userData } = await launch([path]);
  const copies = () => readdirSync(join(userData, "autosave")).filter(file => file.endsWith(".exchange.screenplay"));
  const master = join(dir, "Full draft.screenplay");
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await runCommand(page, "view.brainstorm");
    await page.getByLabel("New note", { exact: true }).fill("Give the girl the ferry keys.");
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await runCommand(page, "view.storyboard");
    await page.getByRole("button", { name: "New shot", exact: true }).click();
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]!);
    await page.getByLabel("Picture for shot 1").setInputFiles({ name: "pier.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect(page.locator(".shot-frame img")).toHaveCount(1);
    await page.getByLabel("Description of shot 1").fill("Hold on the boat.");
    await answer(electronApp, "Save Anyway");
    await runCommand(page, "file.save");
    expect((await asked(electronApp))[0]?.detail).toContain("Recover Unsaved Scripts");
    await expect(page.locator(".save-state")).toHaveText("Text saved · Fountain");
    expect(copies()).toHaveLength(1);
    await page.getByLabel("Description of shot 1").fill("Hold on the pier.");
    await runCommand(page, "file.save");
    expect(await asked(electronApp)).toHaveLength(1);
    expect(copies()).toHaveLength(1);
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
  } finally { await electronApp.close(); }

  const recovered = await launch([], userData);
  try {
    await expect(recovered.page.getByRole("dialog", { name: "Recover Unsaved Scripts" })).toHaveCount(0);
    await answer(recovered.electronApp, "Keep Copies");
    await runCommand(recovered.page, "file.recover");
    await recovered.page.getByRole("button", { name: "Discard copies…" }).click();
    await expect.poll(async () => (await asked(recovered.electronApp))[0]?.detail).toContain("only copies of notes and pictures");
    expect(copies()).toHaveLength(1);
    await recovered.page.getByRole("button", { name: /Full draft from a Final Draft or Fountain save/ }).click();
    await expect(recovered.page.locator(".titlebar-name")).toHaveAttribute("title", "Pier (recovered)");
    await runCommand(recovered.page, "view.brainstorm");
    await expect(recovered.page.locator(".brainstorm")).toContainText("Give the girl the ferry keys.");
    await saveTo(recovered.electronApp, master);
    await runCommand(recovered.page, "file.saveAs");
    await expect.poll(copies).toHaveLength(0);
  } finally { await close(recovered.electronApp, recovered.page); }

  const reopened = await launch([master], userData);
  try {
    await expect.poll(() => reopened.page.evaluate(() => (window as any).__app.session.path)).toBe(master);
    await runCommand(reopened.page, "view.storyboard");
    await expect(reopened.page.getByLabel("Description of shot 1")).toHaveValue("Hold on the pier.");
    await expect(reopened.page.locator(".shot-frame img")).toHaveAttribute("src", /^data:image\/jpeg/);
  } finally { await close(reopened.electronApp, reopened.page); }
});

test("a failed save commits no consent and a second failed save leaves the last good copy", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-exchange-")), "Pier.fountain");
  writeFileSync(path, "INT. PIER - DAY\n\nThe boat is gone.\n");
  const { electronApp, page, userData } = await launch([path]);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await runCommand(page, "view.storyboard");
    await page.getByRole("button", { name: "New shot", exact: true }).click();
    await electronApp.evaluate(({ ipcMain }, path) => {
      const handlers = (ipcMain as any)._invokeHandlers, write = handlers.get("files:write");
      let attempts = 0;
      handlers.set("files:write", (...args: unknown[]) => {
        if (args[1] === path && ++attempts !== 2) throw new Error("Simulated write failure");
        return write(...args);
      });
    }, path);
    await answer(electronApp, "Save Anyway");
    await runCommand(page, "file.save");
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
    await runCommand(page, "file.save");
    // The loss, the failed save, then the loss again.
    expect((await asked(electronApp)).map((sheet) => /Simulated write failure/.test(sheet.message))).toEqual([false, true, false]);
    await expect(page.locator(".save-state")).toHaveText("Text saved · Fountain");
    const folder = join(userData, "autosave");
    const files = () => readdirSync(folder).filter(file => file.endsWith(".exchange.screenplay"));
    const first = files();
    expect(first).toHaveLength(1);
    const data = readFileSync(join(folder, first[0]!));
    await page.getByLabel("Description of shot 1").fill("New caption");
    await runCommand(page, "file.save");
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
    expect(files()).toEqual(first);
    expect(readFileSync(join(folder, first[0]!))).toEqual(data);
  } finally { await close(electronApp, page); }
});

test("discarding a local copy leaves the still-open draft unsaved and asks again before overwriting", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-exchange-")), "Pier.fountain");
  writeFileSync(path, "INT. PIER - DAY\n\nThe boat is gone.\n");
  const { electronApp, page } = await launch([path]);
  try {
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await runCommand(page, "view.storyboard");
    await page.getByRole("button", { name: "New shot", exact: true }).click();
    await page.getByLabel("Description of shot 1").fill("Pan across the pier.");
    await answer(electronApp, "Save Anyway");
    await runCommand(page, "file.save");
    await expect(page.locator(".recovery-save")).toContainText("Full draft on this Mac");

    await answer(electronApp, "Discard Copies");
    await runCommand(page, "file.recover");
    await page.getByRole("button", { name: "Discard copies…" }).click();
    await expect(page.getByRole("dialog", { name: "Recover Unsaved Scripts" })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
    await expect(page.locator(".recovery-save")).not.toContainText("Full draft on this Mac");
    await expect(page.getByLabel("Description of shot 1")).toHaveValue("Pan across the pier.");
    await answer(electronApp, "Cancel");
    await runCommand(page, "file.save");
    expect((await asked(electronApp))[0]?.detail).toContain("storyboard shot");
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
  } finally { await close(electronApp, page); }
});
