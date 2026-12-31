// The writing window's own tools: the replace preview, the palette, Focus, messages over dialogs, and the Sides window.
import { expect, test, type Page } from "@playwright/test";
import { close, launch, runCommand } from "./helpers.ts";

const KEY = process.platform === "darwin" ? "Meta" : "Control";

async function script(page: Page, scenes: number): Promise<void> {
  await page.waitForSelector(".editor-pm");
  await page.evaluate((scenes) => {
    const app = (window as any).__app;
    const paragraphs = Array.from({ length: scenes }, (_, i) => [
      { id: `h${i}`, sceneId: `s${i}`, type: "sceneHeading", runs: [{ text: `INT. LOCKER ROOM ${i + 1} - DAY` }] },
      { id: `a${i}`, type: "action", runs: [{ text: `The locker is open. Nobody touches the locker.` }] },
      { id: `c${i}`, type: "character", runs: [{ text: i % 5 === 4 ? "PRU" : "OTIS" }] },
      { id: `d${i}`, type: "dialogue", runs: [{ text: "Not my locker." }] },
    ]).flat();
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs }));
    app.editor.setSelection({ paragraphId: "a0", offset: 0 });
  }, scenes);
}

test("the replace preview keeps the page in view, scrolls by itself and shows a match when chosen", async () => {
  const run = await launch();
  try {
    const { page, electronApp } = run;
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 700));
    await script(page, 60);
    await runCommand(page, "editor.replace");
    await page.getByLabel("Find", { exact: true }).fill("locker");
    await page.getByLabel("Replace with").fill("booth");
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    const list = page.getByRole("list", { name: "Replacements" });
    await expect(list.locator("button")).toHaveCount(200);
    await expect(list).toContainText("And 40 more");
    // A scene heading stores capitals, and the preview says so.
    await expect(list.locator("ins").first()).toHaveText("BOOTH");
    const box = await page.evaluate(() => {
      const at = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const list = document.querySelector(".replace-preview")!;
      return { list: at(".replace-preview"), field: at('[aria-label="Replace with"]'), page: at(".editor-scroll"), scrolls: list.scrollHeight > list.clientHeight, window: innerHeight };
    });
    expect(box.scrolls).toBe(true);
    expect(box.field.bottom).toBeLessThanOrEqual(box.list.top + 1);
    expect(box.page.height).toBeGreaterThan(box.window * 0.25);
    await list.locator("button").nth(9).click();
    await expect(list.locator("button").nth(9)).toHaveAttribute("aria-current", "true");
    await expect(page.locator(".editor-find-count")).toHaveText("10 of 240");
    await expect(page.locator(".editor-find-current")).toBeInViewport();
    expect(await page.evaluate(() => (window as any).__app.editor.getSelection().head.paragraphId)).toBe("a2");
  } finally { await close(run.electronApp, run.page); }
});

test("Replace keeps to the chosen match when a co-writer edits above it, and leaves Return to an input method", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await script(page, 3);
    const line = (id: string) => page.evaluate((id) => (window as any).__app.session.doc.paragraph(id).runs.map((r: any) => r.text).join(""), id);
    const cowriter = (id: string, text: string) => page.evaluate(([id, text]) => {
      const { doc } = (window as any).__app.session;
      doc.ydoc.transact(() => doc.replaceText(id, 0, "Not my locker.".length, text), "co-writer");
    }, [id, text] as const);
    await runCommand(page, "editor.replace");
    await page.getByLabel("Find", { exact: true }).fill("locker");
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Replace with")).toBeFocused();
    await page.getByLabel("Search scope").selectOption("dialogue");
    await page.getByLabel("Replace with").fill("booth");
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    const rows = page.getByRole("list", { name: "Replacements" }).locator("button");
    await expect(rows).toHaveCount(3);
    await rows.nth(1).click();
    await expect(page.locator(".editor-find-count")).toHaveText("2 of 3");
    await cowriter("d0", "Mine.");
    await expect(page.locator(".editor-find-count")).toHaveText("1 of 2");

    // Return that confirms a word in an input method.
    const confirm = () => page.getByLabel("Replace with").evaluate((field) => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
    });
    await confirm();
    expect(await line("d1")).toBe("Not my locker.");
    await page.getByRole("button", { name: "Replace", exact: true }).last().click();
    expect([await line("d1"), await line("d2")]).toEqual(["Not my booth.", "Not my locker."]);

    // The chosen match itself was rewritten: Replace shows the new one before it changes anything.
    await expect(page.locator(".editor-find-count")).toHaveText("1 of 1");
    await cowriter("d2", "My locker.");
    await expect(page.locator(".editor-find-count")).toHaveText("1 match");
    await page.getByRole("button", { name: "Replace", exact: true }).last().click();
    await expect(page.locator(".editor-find-count")).toHaveText("1 of 1");
    expect(await line("d2")).toBe("My locker.");
  } finally { await close(run.electronApp, run.page); }
});

test("the palette lists commands as the menus do, and names before search terms", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await page.evaluate(() => (window as any).__app.setPalette(true));
    const options = page.locator(".palette [role=option]");
    await expect(options.first()).toContainText("File ›");
    await page.getByRole("combobox", { name: "Command" }).fill("print");
    await expect(options.first()).toContainText("Print…");
  } finally { await close(run.electronApp, run.page); }
});

test("the palette opens empty however fast the next search is typed, and finds the word goal", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await page.waitForSelector(".editor-pm");
    const field = page.getByRole("combobox", { name: "Command" });
    for (const [first, second] of [["lock", "revision"], ["print", "goal"]] as const) {
      await page.keyboard.press(`${KEY}+k`);
      await expect(field).toBeFocused();
      await page.keyboard.type(first);
      await page.keyboard.press("Escape");
      await expect(field).toHaveCount(0);
      await page.keyboard.press(`${KEY}+k`);
      await page.keyboard.type(second);
      await expect(field).toHaveValue(second);
    }
    expect(await page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => p.runs.map((r: any) => r.text).join("")).join(""))).toBe("");
    await expect(page.getByRole("option", { name: /Word Goal/ })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Show a word goal in the status bar")).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(page.locator(".editor-pm")).toBeFocused();
  } finally { await close(run.electronApp, run.page); }
});

test("an older message leaves when a dialog opens, and one about the dialog stays", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await script(page, 2);
    await page.evaluate(() => (window as any).__app.toast("The file is damaged.", "error"));
    await expect(page.locator(".toast-error")).toHaveCount(1);
    await page.waitForTimeout(1100);
    await page.evaluate(() => { const app = (window as any).__app; app.toast("Fresh."); app.openModal("writing.page"); });
    await expect(page.locator(".toast-error")).toHaveCount(0);
    await expect(page.locator(".toast")).toHaveText("Fresh.");
    expect(await page.evaluate(() => (window as any).__app.activity[0].message)).toBe("The file is damaged.");
  } finally { await close(run.electronApp, run.page); }
});

test("Focus leaves the script's name, the element and Exit Focus until the pointer or keyboard asks for more", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await script(page, 2);
    await page.mouse.move(400, 500);
    await runCommand(page, "writing.focus");
    const opacity = (selector: string) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).opacity);
    await expect.poll(() => opacity(".writing-navigation")).toBe("0");
    await expect.poll(() => opacity(".dictation-toolbar-group")).toBe("0");
    expect(await opacity(".titlebar-name")).toBe("1");
    expect(await opacity(".editor-element-picker")).toBe("1");
    await expect(page.getByRole("button", { name: "Exit Focus" })).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).focus();
    await expect.poll(() => opacity(".writing-navigation")).toBe("1");
    await page.evaluate(() => (window as any).__app.editor.focus());
    await expect.poll(() => opacity(".writing-navigation")).toBe("0");
    await page.locator(".writingbar").hover();
    await expect.poll(() => opacity(".dictation-toolbar-group")).toBe("1");
  } finally { await close(run.electronApp, run.page); }
});

test("sides start at the chosen character's first line, with the preview and Export PDF always in view", async () => {
  const run = await launch();
  try {
    const { page, electronApp } = run;
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1100, 700));
    await script(page, 40);
    await runCommand(page, "delivery.sides");
    await page.getByLabel("Sides character").selectOption("PRU");
    await expect(page.locator(".delivery-scene-list input:checked")).toHaveCount(8);
    const first = page.frameLocator('iframe[title="Delivery page preview"]').locator("section svg text").first();
    await expect(first).toBeInViewport();
    await page.getByLabel("Delivery watermark").scrollIntoViewIfNeeded();
    await expect(page.getByRole("button", { name: "Export PDF…" })).toBeInViewport();
    await expect(page.locator(".delivery-preview-frame")).toBeInViewport({ ratio: 0.95 });
  } finally { await close(run.electronApp, run.page); }
});

test("the page number in the status bar goes to a page", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await script(page, 40);
    await page.getByRole("button", { name: /^Page 1 of/ }).click();
    await page.getByLabel("Page number").fill("3");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: /^Page 3 of/ })).toBeVisible();
  } finally { await close(run.electronApp, run.page); }
});

test("the title page is drawn as it is typed and only saved by Save", async () => {
  const run = await launch();
  try {
    const { page } = run;
    await script(page, 1);
    await runCommand(page, "title-page.edit");
    const preview = page.getByRole("img", { name: "Title page preview" });
    await page.getByLabel("Title", { exact: true }).fill("The Long Tide");
    await page.getByLabel("Contact").fill("Ida Marsh\nida@example.com");
    await expect(preview).toContainText(/the long tide/i);
    await expect(preview).toContainText("ida@example.com");
    expect(await page.evaluate(() => (window as any).__app.session.script().titlePage)).toEqual([]);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(JSON.stringify(await page.evaluate(() => (window as any).__app.session.script().titlePage))).toContain("The Long Tide");
  } finally { await close(run.electronApp, run.page); }
});
