// The update notice, its dialog and the setting, with the main process's answers scripted. Nothing here may reach
// GitHub: the first test proves a check in a test run fails without a request.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import { close, launch, runCommand } from "./helpers.ts";

test.skip(process.platform !== "darwin", "releases are for the Mac");

const UPDATE = { version: "0.1.0-beta.99", label: "0.1.0 beta 99", homebrew: false };

/** Script the service and record what the page asked it to do. */
async function stub(electronApp: ElectronApplication, result: unknown): Promise<void> {
  await electronApp.evaluate(({ ipcMain }, value) => {
    const g = globalThis as { updateCalls?: unknown[][] };
    g.updateCalls = [];
    const answers: Record<string, unknown> = { "updates:check": value, "updates:skip": undefined, "updates:open-download": undefined };
    for (const [channel, reply] of Object.entries(answers)) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, ...args) => { g.updateCalls!.push([channel, ...args]); return reply; });
    }
  }, result);
}
const calls = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as { updateCalls?: unknown[][] }).updateCalls);
const announce = (electronApp: ElectronApplication, update: unknown) => electronApp.evaluate(({ BrowserWindow }, value) => {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send("updates:changed", value);
}, update);
const messages = async (electronApp: ElectronApplication, page: Page) => {
  await electronApp.evaluate(() => {
    const g = globalThis as { e2eMessageBox?: (options: { message: string }) => number; shown?: string[] };
    g.shown = [];
    g.e2eMessageBox = (options) => { g.shown!.push(options.message); return 0; };
  });
  await runCommand(page, "updates.check");
  return electronApp.evaluate(() => (globalThis as { shown?: string[] }).shown);
};

test("a test run never asks GitHub, and the app menu has the command under About", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(() => {
      const g = globalThis as { requests?: number };
      g.requests = 0;
      globalThis.fetch = async () => { g.requests!++; throw new Error("No network in tests."); };
    });
    expect(await messages(electronApp, page)).toEqual(["Couldn’t check for updates."]);
    expect(await electronApp.evaluate(() => (globalThis as { requests?: number }).requests)).toBe(0);
    await expect(page.getByRole("button", { name: "Update available" })).toHaveCount(0);
    const labels = await electronApp.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items[0]!.submenu!.items.slice(0, 3).map((item) => [item.role ?? "", item.label]));
    expect(labels[0]![0]).toBe("about");
    expect(labels[1]![1]).toBe("Check for Updates…");
  } finally { await close(electronApp, page); }
});

test("a manual check says so when this is the newest version", async () => {
  const { electronApp, page } = await launch();
  try {
    await stub(electronApp, { status: "current", current: "0.1.0 beta 42" });
    expect(await messages(electronApp, page)).toEqual(["You’re up to date."]);
  } finally { await close(electronApp, page); }
});

test("a new version shows a status bar item that opens Download, Skip This Version and Later", async () => {
  const { electronApp, page } = await launch();
  try {
    await stub(electronApp, { status: "available", current: "0.1.0 beta 42", update: UPDATE });
    await page.locator(".editor-pm").click();
    await announce(electronApp, UPDATE);
    const item = page.getByRole("button", { name: "Update available" });
    await expect(item).toBeVisible();
    // It takes no focus: typing goes on in the script.
    await page.keyboard.type("Rain on the pier.");
    expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")).join("\n").toLowerCase())).toContain("rain on the pier.");

    await item.click();
    const dialog = page.getByRole("dialog", { name: "Update Available" });
    await expect(dialog).toContainText("Cold Open 0.1.0 beta 99 is available.");
    await expect(dialog.locator("code")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Later" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(item).toBeVisible();

    await item.click();
    await dialog.getByRole("button", { name: "Download" }).click();
    await expect(dialog).toHaveCount(0);
    await item.click();
    await dialog.getByRole("button", { name: "Skip this version" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await calls(electronApp)).toEqual([["updates:open-download"], ["updates:skip", UPDATE.version]]);
    await announce(electronApp, null);
    await expect(item).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("a Homebrew install shows the upgrade command with Copy", async () => {
  const { electronApp, page } = await launch();
  try {
    await stub(electronApp, { status: "available", current: "0.1.0 beta 42", update: { ...UPDATE, homebrew: true } });
    await runCommand(page, "updates.check");
    const dialog = page.getByRole("dialog", { name: "Update Available" });
    await expect(dialog.locator("code")).toHaveText("brew upgrade --cask cold-open");
    await page.evaluate(() => { (window as any).__copied = ""; navigator.clipboard.writeText = async (text) => { (window as any).__copied = text; }; });
    await dialog.getByRole("button", { name: "Copy" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => (window as any).__copied)).toBe("brew upgrade --cask cold-open");
    await expect(dialog.getByRole("button", { name: "Download" })).toBeVisible();
  } finally { await close(electronApp, page); }
});

test("turning the automatic check off hides the notice and is remembered", async () => {
  const { electronApp, page } = await launch();
  try {
    await stub(electronApp, { status: "current", current: "0.1.0 beta 42" });
    await announce(electronApp, UPDATE);
    await page.evaluate(() => (window as any).__app.openModal("workspace.settings", { section: "updates" }));
    const box = page.getByRole("checkbox", { name: "Check for updates automatically" });
    await expect(box).toBeChecked();
    await box.uncheck();
    await expect(page.locator(".statusbar").getByText("Update available")).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).desktop.invoke("settings:get"))).toMatchObject({ "updates.automatic": false });
  } finally { await close(electronApp, page); }
});
