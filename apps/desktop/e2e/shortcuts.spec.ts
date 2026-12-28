// The shortcut list in Settings and in Tools > Keyboard Shortcuts…: recording, conflicts, reset, and that the menu's
// own keys stay quiet while recording and work again after it.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, confirmNextPrompt, launch, runCommand } from "./helpers.ts";

test.skip(process.platform !== "darwin", "the keys are drawn and sent as on a Mac");

const openSettings = (page: Page) => page.evaluate(() => (window as any).__app.openModal("workspace.settings", { section: "shortcuts" }));
const keys = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const accelerator = (page: Page, id: string) => page.evaluate((command) => (window as any).__app.commands.find((c: any) => c.id === command).accelerator, id);
const saved = (page: Page) => page.evaluate(async () => (await (window as any).desktop.invoke("settings:get"))["keyboard.bindings"]);

/** A key as the system delivers it: past the main process's own handling first, then to the page and the menu. */
async function realKey(electronApp: ElectronApplication, keyCode: string, modifiers: ("meta" | "shift" | "alt")[], up = true): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, { keyCode, modifiers, up }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (!up) return;
    contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Meta", modifiers: [] });
  }, { keyCode, modifiers, up });
}

test("recording from the keyboard: arrows, Return, new keys, Escape and Delete", async () => {
  const { electronApp, page } = await launch();
  try {
    await openSettings(page);
    const search = page.getByRole("searchbox", { name: "Search shortcuts" });
    await search.fill("dialogue");
    await search.press("ArrowDown");
    await expect(page.locator(".shortcut-keys:focus")).toHaveCount(1);
    await search.fill("dialogue ⌘5");
    await expect(page.locator(".shortcut-keys")).toHaveCount(1);
    await search.press("ArrowDown");
    await expect(keys(page, "Dialogue, ⌘5")).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Press keys for Dialogue" })).toBeFocused();
    await page.keyboard.press("Escape");
    // Escape ended the recording and left the dialog open.
    await expect(keys(page, "Dialogue, ⌘5")).toBeFocused();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

    await page.keyboard.press("Enter");
    await page.keyboard.press("a");
    await expect(page.locator(".shortcut-note")).toHaveText("Include ⌘ or ⌃.");
    await page.keyboard.press("Alt+a");
    await expect(page.locator(".shortcut-note")).toHaveText("Include ⌘ or ⌃.");
    await page.keyboard.press("Meta+Shift+9");
    await search.fill("dialogue");
    await expect(keys(page, "Dialogue, ⌘⇧9")).toBeVisible();
    expect(await saved(page)).toEqual({ "editor.element.dialogue": "CmdOrCtrl+Shift+9" });

    await keys(page, "Dialogue, ⌘⇧9").click();
    await page.keyboard.press("Backspace");
    await expect(keys(page, "Dialogue, add shortcut")).toBeFocused();
    expect(await saved(page)).toEqual({ "editor.element.dialogue": null });
    await page.keyboard.press("Shift+Tab");
    await expect(keys(page, "Reset Dialogue")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(keys(page, "Dialogue, ⌘5")).toBeFocused();
    expect(await saved(page)).toEqual({});
  } finally { await close(electronApp, page); }
});

test("a conflict names the other command, and Replace or Cancel settles it", async () => {
  const { electronApp, page } = await launch();
  try {
    await runCommand(page, "writing.shortcuts");
    const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(page.getByRole("searchbox", { name: "Search shortcuts" })).toBeFocused();
    await keys(page, "Action, ⌘2").click();
    await page.keyboard.press("Meta+5");
    await expect(page.locator(".shortcut-note > span")).toHaveText("⌘5 is used by Dialogue.");
    await page.keyboard.press("Escape");
    await expect(page.locator(".shortcut-note")).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(keys(page, "Action, ⌘2")).toBeFocused();

    await page.keyboard.press("Enter");
    await page.keyboard.press("Meta+5");
    await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(keys(page, "Action, ⌘5")).toBeFocused();
    await expect(keys(page, "Dialogue, add shortcut")).toBeVisible();
    expect(await saved(page)).toEqual({ "editor.element.action": "CmdOrCtrl+5", "editor.element.dialogue": null });

    await page.getByRole("button", { name: "Reset all…" }).click();
    expect(await accelerator(page, "editor.element.action")).toBe("CmdOrCtrl+5");
    await confirmNextPrompt(electronApp);
    await page.getByRole("button", { name: "Reset all…" }).click();
    await expect(keys(page, "Dialogue, ⌘5")).toBeVisible();
    expect(await saved(page)).toEqual({});
    await expect(page.getByRole("button", { name: "Reset all…" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("menu shortcuts are quiet while recording and work again after every way out", async () => {
  const { electronApp, page } = await launch();
  try {
    // Count what the main process sends as a menu command, without letting it do anything. Save also runs in a dialog.
    await page.evaluate(() => {
      const w = window as any;
      w.__ran = [];
      w.__app.runCommand = async (id: string) => { w.__ran.push(id); };
    });
    const ran = () => page.evaluate(() => (window as any).__ran.splice(0));
    const works = async () => {
      await realKey(electronApp, "S", ["meta"]);
      await expect.poll(ran).toEqual(["file.save"]);
    };
    await openSettings(page);
    await works();

    // The recorder hears a menu command's key, and holding it does not run the command once it is recorded.
    await keys(page, "Action, ⌘2").click();
    await realKey(electronApp, "S", ["meta"], false);
    await expect(page.locator(".shortcut-note > span")).toHaveText("⌘S is used by Save.");
    await realKey(electronApp, "S", ["meta"]);
    expect(await ran()).toEqual([]);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await works();

    await keys(page, "Action, ⌘2").click();
    await page.keyboard.press("Escape");
    await works();

    await keys(page, "Action, ⌘2").click();
    await page.getByRole("searchbox", { name: "Search shortcuts" }).click();
    await works();

    // The window loses focus. The tests' window is hidden, so the event is sent by hand.
    await keys(page, "Action, ⌘2").click();
    await electronApp.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.emit("blur"); });
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(keys(page, "Action, ⌘2")).toBeVisible();
    await works();

    // The dialog goes away under the recording.
    await keys(page, "Action, ⌘2").click();
    await page.evaluate(() => (window as any).__app.closeModal());
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await works();
  } finally { await close(electronApp, page); }
});

test("a reload while recording gives the menu its keys back", async () => {
  const { electronApp, page } = await launch();
  try {
    await openSettings(page);
    await keys(page, "Action, ⌘2").click();
    await page.reload();
    await page.waitForSelector(".editor-pm");
    await page.evaluate(() => { const w = window as any; w.__ran = []; w.__app.runCommand = async (id: string) => { w.__ran.push(id); }; });
    await expect.poll(async () => { await realKey(electronApp, "P", ["meta"]); return page.evaluate(() => (window as any).__ran.includes("print.print")); }).toBe(true);
  } finally { await close(electronApp, page); }
});

test("presets, export and import", async () => {
  const { electronApp, page } = await launch();
  const dir = mkdtempSync(join(tmpdir(), "shortcuts-")), path = join(dir, "map.json"), bad = join(dir, "bad.json");
  writeFileSync(bad, JSON.stringify({ version: 1, bindings: { "editor.element.action": "A" } }));
  try {
    await openSettings(page);
    const preset = page.getByRole("combobox", { name: "Element keys" });
    await expect(preset).toHaveValue("finalDraft");
    await preset.selectOption("writerDuet");
    await expect(keys(page, "General, ⌘8")).toBeVisible();
    await keys(page, "Reports…, add shortcut").click();
    await page.keyboard.press("Meta+Shift+R");
    await expect(preset).toHaveValue("writerDuet");
    await keys(page, "Note, ⌘9").click();
    await page.keyboard.press("Meta+Shift+8");
    await expect(preset).toHaveValue("custom");
    const map = await saved(page);

    await electronApp.evaluate(({ dialog }, { path, bad }) => {
      const files = [bad, path];
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog;
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [files.shift()!] })) as unknown as typeof dialog.showOpenDialog;
    }, { path, bad });
    await page.getByRole("button", { name: "Export…" }).click();
    await expect.poll(() => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } }).toEqual({ version: 1, bindings: map });

    await preset.selectOption("finalDraft");
    await expect(keys(page, "General, ⌘0")).toBeVisible();
    // The element keys changed back; the shortcut that is not an element's stayed.
    expect(await saved(page)).toEqual({ "reports.open": "CmdOrCtrl+Shift+R" });
    await page.getByRole("button", { name: "Import…" }).click();
    await expect(page.locator(".shortcut-error")).toContainText("Use Command or Control");
    expect(await saved(page)).toEqual({ "reports.open": "CmdOrCtrl+Shift+R" });
    await page.getByRole("button", { name: "Import…" }).click();
    await expect(keys(page, "Note, ⌘⇧8")).toBeVisible();
    expect(await saved(page)).toEqual(map);
  } finally { await close(electronApp, page); }
});
