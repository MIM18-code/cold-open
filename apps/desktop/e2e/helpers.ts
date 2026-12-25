// Launch the built app with a throwaway user-data folder so tests never touch real settings or recent files.
import { _electron as electron, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTemp } from "./temp.ts";

/** Profiles launch() made in this worker, with the test that last used each and the apps still running on it. */
const profiles = new Map<string, { test: string; open: number }>();

/** Delete the profiles of finished tests. One the current test made may be launched again, and a running app keeps its own. */
function removeFinishedProfiles(current: string): void {
  for (const [path, profile] of profiles) {
    if (profile.open || profile.test === current) continue;
    profiles.delete(path);
    removeTemp(path);
  }
}

/**
 * Close the app, and end it if that takes longer than `ms`. On a busy Mac Electron can wait a minute for its helper
 * processes to end, long after the app itself is done.
 */
async function closeWithin(ms: number, electronApp: ElectronApplication, close = () => electronApp.close()): Promise<void> {
  const { pid } = electronApp.process();
  const timer = setTimeout(() => {
    // It can have ended by itself, with only Playwright's answer to come.
    try { process.kill(-pid!, "SIGKILL"); } catch { /* No such app any more. */ }
  }, ms);
  await close().finally(() => clearTimeout(timer));
}

export async function launch(args: string[] = [], existingUserData?: string): Promise<{ electronApp: ElectronApplication; page: Page; userData: string }> {
  const current = test.info().testId;
  removeFinishedProfiles(current);
  const userData = existingUserData ?? mkdtempSync(join(tmpdir(), "screenplay-e2e-"));
  if (!existingUserData) profiles.set(userData, { test: current, open: 0 });
  const profile = profiles.get(userData);
  const electronApp = await electron.launch({
    args: [join(import.meta.dirname, ".."), `--user-data-dir=${userData}`, ...args],
    env: { ...process.env, SCREENPLAY_E2E: "1" },
  });
  const close = electronApp.close.bind(electronApp);
  electronApp.close = () => closeWithin(15_000, electronApp, close);
  if (profile) {
    profile.test = current;
    profile.open++;
    electronApp.on("close", () => { profile.open--; });
  }
  const page = await electronApp.firstWindow();
  await page.waitForSelector(".shell");
  return { electronApp, page, userData };
}

/** Run a command by id through the renderer's app object, as a menu click would. */
export async function runCommand(page: Page, id: string): Promise<void> {
  await page.evaluate((commandId) => (window as any).__app.runCommand(commandId), id);
}

/** Quit without the save prompt: tests that edit the document leave it dirty. */
export async function close(electronApp: ElectronApplication, page?: Page): Promise<void> {
  if (page && !page.isClosed()) await page.evaluate(() => ((window as any).__app.session.dirty = false)).catch(() => undefined);
  await electronApp.close();
}

/** Quit without the "Save changes?" sheet: a native sheet on a hidden window would show the window. */
export async function quit(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(({ app }) => void setTimeout(() => app.exit(0), 10)).catch(() => undefined);
  await closeWithin(3000, electronApp).catch(() => undefined);
}

/** Answer the next in-app confirmation (a renderer messageBox) with its second button, then go back to cancelling. */
export async function confirmNextPrompt(electronApp: ElectronApplication): Promise<void> {
  await electronApp.evaluate(() => {
    const g = globalThis as { e2eMessageBox?: () => number };
    const previous = g.e2eMessageBox;
    g.e2eMessageBox = () => { g.e2eMessageBox = previous; return 1; };
  });
}

/** Answer the check Format Draft and Auto-format make before they run. A test can change the answer later by setting
 * `globalThis.__formatterReadiness` in the main process. */
export async function stubFormatterReadiness(electronApp: ElectronApplication, readiness: unknown = { state: "ready" }): Promise<void> {
  await electronApp.evaluate(({ ipcMain }, value) => {
    (globalThis as { __formatterReadiness?: unknown }).__formatterReadiness = value;
    ipcMain.removeHandler("dictation:readiness");
    ipcMain.handle("dictation:readiness", () => (globalThis as { __formatterReadiness?: unknown }).__formatterReadiness);
  }, readiness);
}

/** Settings open at one section, whichever page holds it. */
export async function openSettings(page: Page, section: string): Promise<void> {
  await page.evaluate((id) => (window as any).__app.openModal("workspace.settings", { section: id }), section);
}
