import { _electron as electron, expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Native tabs exist only on shown windows, and end-to-end tests run hidden so they don't take over the screen. This one
// shows two windows for a few seconds, so it runs only with SCREENPLAY_VISIBLE_TESTS=1.
test("the tab bar layout follows tabs moved without the app, as by a hand drag", async () => {
  test.skip(process.platform !== "darwin" || process.env.SCREENPLAY_VISIBLE_TESTS !== "1", "Shows windows; set SCREENPLAY_VISIBLE_TESTS=1.");
  test.setTimeout(120_000);
  const env = { ...process.env }; delete env.SCREENPLAY_E2E;
  const app = await electron.launch({ args: [join(import.meta.dirname, ".."), `--user-data-dir=${mkdtempSync(join(tmpdir(), "tabs-"))}`], env });
  const first = await app.firstWindow();
  await first.waitForSelector(".shell");
  await first.evaluate(() => (window as any).desktop.invoke("shell:new-tab"));
  await expect.poll(() => app.windows().length).toBe(2);
  const [a, b] = app.windows();
  await b!.waitForSelector(".shell");
  const flags = () => Promise.all(app.windows().map(w => w.evaluate(() => document.documentElement.hasAttribute("data-native-tab-bar"))));
  await expect.poll(flags).toEqual([true, true]);
  // As a hand drag out of the tab bar: AppKit moves the tab and the app is told nothing.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.id === 2)!.moveTabToNewWindow(); });
  await expect.poll(flags, { timeout: 3000 }).toEqual([false, false]);
  // As a hand drag back in.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.fromId(1)!.addTabbedWindow(BrowserWindow.fromId(2)!); });
  await expect.poll(flags, { timeout: 3000 }).toEqual([true, true]);
  await app.close();
});
