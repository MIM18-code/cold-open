// Turning on Auto-format, or running Format Draft, with no AI set up opens AI setup first. Cancelling leaves Auto-format
// off with no error; finishing setup turns it on; a provider that stopped working says what is wrong.
// With SCREENPLAY_AUTOFORMAT_SHOTS set to a folder, also saves light and dark screenshots of the setup sheet.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { join } from "node:path";
import { close, launch, stubFormatterReadiness } from "./helpers.ts";

const toggle = (page: Page) => page.getByRole("button", { name: "Auto-format incoming text" });
const sheet = (page: Page) => page.getByRole("dialog", { name: /^Set Up AI/ });

/** No AI on this Mac: the model server refuses, Ollama isn't installed, ChatGPT is signed out. `chatgptReady` reports a
 * signed-in ChatGPT so the sheet offers "Use ChatGPT". Format requests are counted and never reach a model. */
async function noAi(electronApp: ElectronApplication, chatgptReady = false): Promise<void> {
  await electronApp.evaluate(({ ipcMain }, ready) => {
    const g = globalThis as any;
    g.__formatRequests = 0;
    const original = g.fetch;
    g.fetch = (url: unknown, options: unknown) => String(url).startsWith("http://127.0.0.1:11434/")
      ? Promise.reject(new TypeError("fetch failed")) : original(url, options);
    ipcMain.removeHandler("ai:local-setup");
    ipcMain.handle("ai:local-setup", () => ({ installed: false, running: false, model: false }));
    ipcMain.removeHandler("models:status");
    ipcMain.handle("models:status", () => ({ installed: [], pins: [], progress: null, downloading: false, canCancel: false, source: "qwen3.5:4b" }));
    const status = (ipcMain as any)._invokeHandlers.get("ai:status");
    ipcMain.removeHandler("ai:status");
    ipcMain.handle("ai:status", async (event: unknown, ...args: unknown[]) => {
      const real = await status(event, ...args);
      if (!ready) return real;
      return { ...real, chatgpt: { ...real.chatgpt, available: true, signedIn: true, planUsageGranted: true, pending: false },
        providers: real.providers.map((p: any) => p.provider === "chatgpt" ? { ...p, ready: true } : p) };
    });
    ipcMain.removeHandler("dictation:format");
    ipcMain.handle("dictation:format", async (_event, request) => {
      g.__formatRequests++;
      return { takeId: request.takeId, source: "text", transcript: request.text,
        elements: [{ type: "character", text: "MAYA", uncertainty: "" }, { type: "dialogue", text: "No.", uncertainty: "" }],
        autoApplyErrors: [], diagnostics: [], warnings: [], commands: [], timings: { transcribeMs: 0, formatMs: 1, totalMs: 1 } };
    });
  }, chatgptReady);
}
const formatRequests = (electronApp: ElectronApplication) => electronApp.evaluate(() => (globalThis as any).__formatRequests as number);

async function screenshots(page: Page, name: string): Promise<void> {
  const out = process.env.SCREENPLAY_AUTOFORMAT_SHOTS;
  if (!out) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.mouse.move(1, 1);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => delete document.documentElement.dataset.theme);
}

test("no AI: Auto-format opens AI setup, and cancelling leaves it off with no error", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 820));
    await noAi(electronApp);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await toggle(page).click();
    await expect(sheet(page)).toBeVisible();
    await expect(sheet(page)).toHaveAccessibleName("Set Up AI for Auto-format");
    await expect(sheet(page).getByRole("button", { name: "Set up local AI", exact: true })).toBeVisible();
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await screenshots(page, "autoformat-setup");
    await sheet(page).getByRole("button", { name: "Not now" }).click();
    await expect(sheet(page)).toHaveCount(0);
    // The gate checks once more after the sheet closes; give it time to do anything it would wrongly do.
    await page.waitForTimeout(500);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    expect(await page.evaluate(() => (window as any).__app.setting("draftFormat.autoIncoming", false))).toBe(false);
    await expect(page.locator(".toast")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await formatRequests(electronApp)).toBe(0);
  } finally { await close(electronApp, page); }
});

test("no AI: Settings keeps a sentence completion choice, and AI setup opened there goes back to it", async () => {
  const { electronApp, page } = await launch();
  try {
    await noAi(electronApp);
    await page.evaluate(() => (window as any).__app.openModal("workspace.settings", { section: "ai" }));
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByLabel("Sentence completion").selectOption("pause");
    await expect(settings.getByText("Set up AI to use this feature.")).toBeVisible();
    expect(await page.evaluate(() => (window as any).__app.setting("ai.complete", "off"))).toBe("pause");
    await settings.getByRole("checkbox", { name: /Auto-format text/ }).click();
    await sheet(page).getByRole("button", { name: "Not now" }).click();
    await expect(settings.getByLabel("Sentence completion")).toHaveValue("pause");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("finishing AI setup turns Auto-format on", async () => {
  const { electronApp, page } = await launch();
  try {
    await noAi(electronApp, true);
    await stubFormatterReadiness(electronApp, { state: "setup", message: "Formatting needs AI." });
    await toggle(page).click();
    await expect(sheet(page)).toBeVisible();
    // Choosing ChatGPT is what makes the formatter ready.
    await electronApp.evaluate(() => { (globalThis as any).__formatterReadiness = { state: "ready" }; });
    await sheet(page).getByRole("button", { name: "Use ChatGPT", exact: true }).click();
    await expect(sheet(page)).toContainText("ChatGPT is ready.");
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await sheet(page).getByRole("button", { name: "Done" }).click();
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
    // The sheet's own "AI is ready. Try again." is for features that didn't continue; this one did.
    await expect(page.locator(".toast", { hasText: "Try again" })).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("no AI: Format Draft opens setup before sending text, then formats the same passage", async () => {
  const { electronApp, page } = await launch();
  try {
    await noAi(electronApp, true);
    await stubFormatterReadiness(electronApp, { state: "setup", message: "Formatting needs AI." });
    await page.evaluate(() => {
      const a = (window as any).__app;
      const id = a.session.script().paragraphs[0].id;
      a.session.edit(() => { a.session.doc.setType(id, "action"); a.session.doc.insertText(id, 0, "Maya says, No."); });
      a.editor.setSelection({ paragraphId: id, offset: 3 });
      a.editor.focus();
    });
    await page.getByRole("button", { name: /Format Draft/ }).click();
    await expect(sheet(page)).toHaveAccessibleName("Set Up AI for Format Draft");
    expect(await formatRequests(electronApp)).toBe(0);
    await electronApp.evaluate(() => { (globalThis as any).__formatterReadiness = { state: "ready" }; });
    await sheet(page).getByRole("button", { name: "Use ChatGPT", exact: true }).click();
    await sheet(page).getByRole("button", { name: "Done" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.type))).toEqual(["character", "dialogue"]);
    expect(await formatRequests(electronApp)).toBe(1);
  } finally { await close(electronApp, page); }
});

test("a provider that stopped working says what is wrong and where to fix it", async () => {
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 820));
    await noAi(electronApp);
    // The writer chose ChatGPT earlier and has since signed out; nothing runs on this Mac either.
    await page.evaluate(() => (window as any).__app.setSetting("ai.provider", "chatgpt"));
    await toggle(page).click();
    const problem = page.getByRole("dialog", { name: "Formatting Can't Run" });
    await expect(problem).toBeVisible();
    await expect(problem.getByRole("alert")).toContainText("ChatGPT is signed out.");
    await expect(problem.getByRole("alert")).toContainText("Settings > AI");
    await expect(sheet(page)).toHaveCount(0);
    await screenshots(page, "autoformat-problem");
    await problem.getByRole("button", { name: "Open AI settings" }).click();
    await expect(page.getByRole("dialog", { name: /Settings/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".toast")).toHaveCount(0);
    expect(await formatRequests(electronApp)).toBe(0);
  } finally { await close(electronApp, page); }
});
