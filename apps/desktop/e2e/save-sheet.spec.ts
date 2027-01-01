// What changes while a save or export sheet is open: a co-writer's work, the script itself (Revert, Reload), or a file
// that is still being read. Nothing may be written that the writer was not told about or did not choose.
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

const folder = () => mkdtempSync(join(tmpdir(), "screenplay-sheet-"));
const settled = (page: Page) => page.waitForTimeout(400);
const start = (page: Page, id: string) => page.evaluate((command) => void (window as any).__app.runCommand(command), id);
const text = (page: Page) => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")).join("\n"));
const dirty = (page: Page) => page.evaluate(() => (window as any).__app.session.dirty as boolean);
const toast = (page: Page, words: string) => expect(page.locator(".toast", { hasText: words })).toBeVisible();

/** The save sheet stays open until chooseFile, one call at a time. */
async function holdSheet(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ dialog }) => {
    const g = globalThis as any;
    g.sheets = 0;
    dialog.showSaveDialog = (async () => {
      g.sheets++;
      return new Promise((done) => { g.chooseFile = (filePath: string) => done({ canceled: false, filePath }); });
    }) as any;
  });
}
const sheets = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as any).sheets as number);
const chooseFile = (electronApp: ElectronApplication, path: string) => electronApp.evaluate((_electron, to) => (globalThis as any).chooseFile(to), path);

/** Answer each message box with the first of these buttons it has, else cancel it, and keep what was asked. */
async function answer(electronApp: ElectronApplication, ...names: string[]): Promise<void> {
  await electronApp.evaluate((_electron, wanted) => {
    const g = globalThis as any;
    g.asked = [];
    g.e2eMessageBox = (options: { buttons: string[]; cancelId?: number }) => {
      g.asked.push(options);
      const name = wanted.find((button) => options.buttons.includes(button));
      return name === undefined ? options.cancelId ?? 0 : options.buttons.indexOf(name);
    };
  }, names);
}
const asked = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as any).asked) as Promise<{ message: string; detail: string; buttons: string[] }[]>;

/** A record as it arrives from a co-writer: not this window's edit. */
const coWriterAdds = (page: Page, kind: "note" | "beat", words: string) => page.evaluate(([kind, words]) => {
  const { doc } = (window as any).__app.session, now = new Date().toISOString(), id = crypto.randomUUID();
  doc.ydoc.transact(() => doc.meta.set(`workbench.record.${id}`, { id, revision: "r1", kind, title: words, text: words, created: now, updated: now }), "co-writer");
}, [kind, words] as const);

async function openFile(name: string, words: string, dir = folder()): Promise<{ electronApp: ElectronApplication; page: Page; dir: string; path: string }> {
  const path = join(dir, name);
  writeFileSync(path, words);
  const { electronApp, page } = await launch([path]);
  await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
  return { electronApp, page, dir, path };
}
const PIER = "INT. PIER - DAY\n\nThe boat is gone.\n";
const addWords = (page: Page, words: string) => page.evaluate((added) => {
  const { session } = (window as any).__app;
  session.edit(() => session.doc.insertText(session.doc.paragraphs()[1].id, 0, added));
}, words);

test("a beat a co-writer adds while the Final Draft copy's save sheet is open is named before it is left out", async () => {
  const { electronApp, page, dir } = await openFile("Pier.fountain", PIER);
  try {
    await runCommand(page, "revisions.newSet");
    await page.getByRole("button", { name: "Create revision set" }).click();
    await page.keyboard.press("Escape");
    await addWords(page, "Dawn. ");
    await coWriterAdds(page, "note", "Check the tide.");
    const copy = join(dir, "Pier.fdx");
    await holdSheet(electronApp);
    await answer(electronApp, "Save Final Draft Copy…");
    await start(page, "file.save");
    await expect.poll(() => sheets(electronApp)).toBe(1);
    expect((await asked(electronApp)).length).toBe(1);

    await coWriterAdds(page, "beat", "The lantern");
    // The second question is about the Final Draft file, and Cancel writes nothing.
    await chooseFile(electronApp, copy);
    await expect.poll(async () => (await asked(electronApp)).length).toBe(2);
    const second = (await asked(electronApp))[1]!;
    expect(second.message).toBe("Final Draft can't hold everything in “Pier”.");
    expect(second.detail).toContain("• 1 beat");
    expect(second.buttons).toEqual(["Save Anyway", "Save Cold Open Copy…", "Cancel"]);
    await settled(page);
    expect(existsSync(copy)).toBe(false);
    expect(await dirty(page)).toBe(true);

    // Told about it, the writer saves anyway, and a second beat is the same kind of loss.
    await answer(electronApp, "Save Final Draft Copy…", "Save Anyway");
    await start(page, "file.save");
    await expect.poll(() => sheets(electronApp)).toBe(2);
    const before = (await asked(electronApp)).length;
    await coWriterAdds(page, "beat", "The rope");
    await chooseFile(electronApp, copy);
    await expect.poll(() => existsSync(copy)).toBe(true);
    await expect.poll(() => dirty(page)).toBe(false);
    expect((await asked(electronApp)).length).toBe(before);
  } finally { await close(electronApp, page); }
});

test("work that arrives while the first save in a format waits its turn is named too", async () => {
  const { electronApp, page, path } = await openFile("Pier.fountain", PIER);
  try {
    // Hold this file's first write, so the second Save waits behind it.
    await electronApp.evaluate(({ ipcMain }, held) => {
      const g = globalThis as any, handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>, write = handlers.get("files:write")!;
      g.writes = 0;
      handlers.set("files:write", async (...args: unknown[]) => {
        if (args[1] === held && ++g.writes === 1) await new Promise<void>((done) => { g.releaseWrite = done; });
        return write(...args);
      });
    }, path);
    await answer(electronApp);
    await addWords(page, "Dawn. ");
    await start(page, "file.save");
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).writes)).toBe(1);
    await start(page, "file.save");
    await settled(page);
    await coWriterAdds(page, "beat", "The lantern");
    await electronApp.evaluate(() => (globalThis as any).releaseWrite());
    await expect.poll(async () => (await asked(electronApp)).map((box) => box.detail).join()).toContain("• 1 beat");
    await settled(page);
    expect(await electronApp.evaluate(() => (globalThis as any).writes)).toBe(1);
    expect(await dirty(page)).toBe(true);
  } finally { await close(electronApp, page); }
});

test("an export writes the version the writer was asked about and leaves the script unsaved", async () => {
  const { electronApp, page, dir } = await openFile("Pier.fountain", PIER);
  try {
    await addWords(page, "Dawn. ");
    await holdSheet(electronApp);
    await answer(electronApp);
    const copy = join(dir, "Handoff.fdx");
    await start(page, "file.exportFdx");
    await expect.poll(() => sheets(electronApp)).toBe(1);
    await coWriterAdds(page, "beat", "The lantern");
    await page.evaluate(() => {
      const { doc } = (window as any).__app.session;
      doc.ydoc.transact(() => doc.insertText(doc.paragraphs()[1].id, 0, "Later words. "), "co-writer");
    });
    await chooseFile(electronApp, copy);
    await expect.poll(() => existsSync(copy)).toBe(true);
    await toast(page, "Exported Handoff.fdx");
    expect(readFileSync(copy, "utf8")).toContain("Dawn. The boat is gone.");
    expect(readFileSync(copy, "utf8")).not.toContain("Later words.");
    expect(await dirty(page)).toBe(true);
    expect(await asked(electronApp)).toEqual([]);
  } finally { await close(electronApp, page); }
});

for (const command of ["file.save", "file.saveAs", "file.exportFdx", "file.exportFountain", "file.exportSex", "print.exportPdf"]) {
  test(`${command} waits for a script that is still opening`, async () => {
    const dir = folder(), script = join(dir, "Lantern.fountain"), target = join(dir, "Copy.out");
    writeFileSync(script, "INT. LANTERN ROOM - NIGHT\n\nA lantern flickers beside the door.\n");
    const electronApp = await electron.launch({
      args: [join(import.meta.dirname, ".."), `--user-data-dir=${mkdtempSync(join(tmpdir(), "screenplay-e2e-"))}`, script],
      env: { ...process.env, SCREENPLAY_E2E: "1" },
    });
    let page: Page | undefined;
    try {
      // The page is reloaded once the hold is in place, so the launch read always goes through it.
      await electronApp.evaluate(({ ipcMain }) => {
        const g = globalThis as any, handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>, read = handlers.get("files:read")!;
        g.heldReads = 0;
        g.released = new Promise<void>((done) => { g.releaseRead = done; });
        handlers.set("files:read", async (...args: unknown[]) => { g.heldReads++; await g.released; return read(...args); });
      });
      await holdSheet(electronApp);
      page = await electronApp.firstWindow();
      // A reload before the window has its address cancels the load.
      await page.waitForURL(/[?&]open=/);
      await page.reload();
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).heldReads)).toBeGreaterThan(0);
      await expect(page.locator(".editor-banner", { hasText: "Opening Lantern.fountain…" })).toBeVisible();
      await start(page, command);
      await settled(page);
      const opened = await sheets(electronApp);
      if (!opened) await toast(page, "Lantern.fountain is still opening. Try again once it's open.");
      await electronApp.evaluate(() => (globalThis as any).releaseRead());
      await expect(page.locator(".titlebar-name")).toHaveText("Lantern");
      if (opened) await chooseFile(electronApp, target);
      await settled(page);
      // The blank page this window opened with never reaches the disk.
      expect(existsSync(target)).toBe(false);
      expect(opened).toBe(0);
      expect(await text(page)).toContain("A lantern flickers beside the door.");
    } finally {
      await electronApp.evaluate(() => (globalThis as any).releaseRead?.());
      await close(electronApp, page);
    }
  });
}

for (const command of ["file.saveAs", "file.exportFountain", "print.exportPdf"]) {
  test(`${command} writes nothing once Revert has replaced the script under its sheet`, async () => {
    const { electronApp, page, dir } = await openFile("Pier.fountain", PIER);
    try {
      await addWords(page, "Unwanted. ");
      await holdSheet(electronApp);
      await answer(electronApp, "Revert");
      const target = join(dir, command === "file.saveAs" ? "Copy.screenplay" : "Copy.out");
      await start(page, command);
      await expect.poll(() => sheets(electronApp)).toBe(1);
      await runCommand(page, "file.revert");
      expect(await text(page)).not.toContain("Unwanted.");
      await chooseFile(electronApp, target);
      await toast(page, "This window loaded another version or script while you were deciding.");
      expect(existsSync(target)).toBe(false);
      expect(await text(page)).not.toContain("Unwanted.");
    } finally { await close(electronApp, page); }
  });
}

test("Save As writes nothing once Reload disk version has replaced the script under its sheet", async () => {
  const { electronApp, page, dir, path } = await openFile("Pier.fountain", PIER);
  try {
    await addWords(page, "Unwanted. ");
    writeFileSync(path, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
    await holdSheet(electronApp);
    await answer(electronApp, "Reload Disk Version…", "Reload Disk Version");
    const target = join(dir, "Copy.screenplay");
    await start(page, "file.saveAs");
    await expect.poll(() => sheets(electronApp)).toBe(1);
    await runCommand(page, "file.save");
    expect(await text(page)).toContain("External revision.");
    await chooseFile(electronApp, target);
    await toast(page, "This window loaded another version or script while you were deciding.");
    expect(existsSync(target)).toBe(false);
  } finally { await close(electronApp, page); }
});

test("Save As during Revert's slow read keeps the script at its new path", async () => {
  const { electronApp, page, dir, path } = await openFile("Pier.fountain", PIER);
  try {
    await addWords(page, "Kept. ");
    const target = join(dir, "Copy.screenplay");
    await electronApp.evaluate(({ dialog, ipcMain }, [held, filePath]) => {
      const g = globalThis as any, handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>, read = handlers.get("files:read")!;
      handlers.set("files:read", async (...args: unknown[]) => {
        if (args[1] === held) await new Promise<void>((done) => { g.releaseRead = done; });
        return read(...args);
      });
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
    }, [path, target] as const);
    await answer(electronApp, "Revert");
    await start(page, "file.revert");
    await expect.poll(() => electronApp.evaluate(() => !!(globalThis as any).releaseRead)).toBe(true);
    await runCommand(page, "file.saveAs");
    await expect.poll(() => existsSync(target)).toBe(true);
    await electronApp.evaluate(() => (globalThis as any).releaseRead());
    await settled(page);
    expect(await page.evaluate(() => (window as any).__app.session.path)).toBe(target);
    expect(await text(page)).toContain("Kept.");
  } finally { await close(electronApp, page); }
});
