import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { close, launch, runCommand } from "./helpers.ts";

/** Three short scenes, with the caret at the end of the first action line. */
async function threeScenes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: ["FIRST", "YARD", "THIRD"].flatMap((name, i) => [
      { id: `h${i}`, sceneId: `s${i}`, type: "sceneHeading", runs: [{ text: `INT. ${name} - DAY` }] },
      { id: `a${i}`, type: "action", runs: [{ text: "Rain." }] },
    ]) }));
  });
  await caret(page);
}
async function caret(page: Page): Promise<void> {
  await page.evaluate(() => { const { editor } = (window as any).__app; editor.setSelection({ paragraphId: "a0", offset: 5 }); editor.focus(); });
  await expect(page.locator(".editor-pm")).toBeFocused();
}
const lineText = (page: Page, id: string) => page.evaluate((line) => (window as any).__app.session.doc.paragraph(line).runs.map((r: any) => r.text).join(""), id);
const modal = (page: Page) => page.evaluate(() => (window as any).__app.ui.modal?.id);

/** A key as the system delivers it: past the main process first, then to the page and the menu. */
async function realKey(electronApp: ElectronApplication, keyCode: string, modifiers: ("meta" | "shift" | "alt" | "control")[]): Promise<void> {
  await electronApp.evaluate(({ BrowserWindow }, { keyCode, modifiers }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents;
    for (const type of ["keyDown", "keyUp"] as const) contents.sendInputEvent({ type, keyCode, modifiers });
  }, { keyCode, modifiers });
}

/** Keep each list of menu commands the page sends: how many there were, and whether an item in the last one is enabled. */
async function watchMenu(electronApp: ElectronApplication): Promise<{ sent(): Promise<number>; enabled(id: string): Promise<boolean> }> {
  await electronApp.evaluate(({ ipcMain }) => {
    const g = globalThis as any;
    g.menus = [];
    ipcMain.removeHandler("shell:set-menu");
    ipcMain.handle("shell:set-menu", (_event, list) => void g.menus.push(list));
  });
  return {
    sent: () => electronApp.evaluate(() => (globalThis as any).menus.length),
    enabled: (id) => electronApp.evaluate((_electron, item) => (globalThis as any).menus.at(-1)?.find((c: any) => c.id === item).enabled, id),
  };
}

test("fixed magnification survives opening an inspector and stays independent of print layout", async () => {
  const run = await launch();
  try {
    await run.page.evaluate(async () => {
      const app = (window as any).__app;
      await app.setSetting("editor.zoom", 1.5);
      await app.setSetting("editor.zoomMode", "fixed");
    });
    await expect(run.page.getByRole("combobox", { name: "Script zoom" })).toHaveValue("1.5");
    await run.page.evaluate(() => (window as any).__app.togglePanel("tableRead", true));
    await expect.poll(() => run.page.locator(".editor-view").evaluate((el) => el.style.getPropertyValue("--editor-zoom"))).toBe("1.5");
    await run.page.evaluate(() => (window as any).__app.runCommand("editor.zoomFit"));
    await expect(run.page.getByRole("combobox", { name: "Script zoom" })).toHaveValue("fit");
  } finally { await close(run.electronApp, run.page); }
});

test("disabled commands remain searchable and explain their current constraint", async () => {
  const run = await launch();
  try {
    await run.page.evaluate(() => { const app = (window as any).__app; app.setView("cards"); app.setPalette(true); });
    await run.page.getByRole("combobox", { name: "Command" }).fill("Format Draft");
    await expect(run.page.locator(".palette [role=option][aria-disabled=true]")).toHaveCount(1);
    await run.page.keyboard.press("Enter");
    await expect(run.page.getByRole("status").filter({ hasText: "Open the Write view first" })).toBeVisible();
    await expect(run.page.getByRole("dialog", { name: "Command Palette" })).toBeVisible();
  } finally { await close(run.electronApp, run.page); }
});

test("scene navigator is one tab stop and supports arrow navigation and one-step move", async () => {
  const run = await launch();
  try {
    await run.page.evaluate(() => {
      const app = (window as any).__app;
      app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
        { id: "one", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. FIRST - DAY" }] },
        { id: "one-a", type: "action", runs: [{ text: "First action." }] },
        { id: "two", sceneId: "s2", type: "sceneHeading", runs: [{ text: "INT. SECOND - NIGHT" }] },
        { id: "two-a", type: "action", runs: [{ text: "Second action." }] },
        { id: "three", sceneId: "s3", type: "sceneHeading", runs: [{ text: "EXT. THIRD - DAY" }] },
        { id: "three-a", type: "action", runs: [{ text: "Third action." }] },
      ] }));
      app.session.undo.stopCapturing();
    });
    const list = run.page.getByRole("listbox", { name: "Scenes" });
    await expect(list.getByRole("option")).toHaveCount(3);
    await expect.poll(() => list.locator('[role=option][tabindex="0"]').count()).toBe(1);
    await list.getByRole("option").first().focus();
    await run.page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option").nth(1)).toBeFocused();
    await run.page.keyboard.press("Alt+ArrowUp");
    await expect.poll(() => run.page.evaluate(() => (window as any).__app.session.doc.paragraphs()
      .filter((p: any) => p.type === "sceneHeading").map((p: any) => p.runs.map((r: any) => r.text).join("")))).toEqual(
      ["INT. SECOND - NIGHT", "INT. FIRST - DAY", "EXT. THIRD - DAY"]);
    await run.page.evaluate(() => (window as any).__app.session.undo.undo());
    await expect.poll(() => run.page.evaluate(() => (window as any).__app.session.doc.paragraphs()
      .filter((p: any) => p.type === "sceneHeading").map((p: any) => p.runs.map((r: any) => r.text).join("")))).toEqual(
      ["INT. FIRST - DAY", "INT. SECOND - NIGHT", "EXT. THIRD - DAY"]);
  } finally { await close(run.electronApp, run.page); }
});

test("command search finds writing and production tasks without knowing menu names", async () => {
  const run = await launch();
  try {
    await run.page.evaluate(() => (window as any).__app.setPalette(true));
    const input = run.page.getByRole("combobox", { name: "Command" });
    const choices = run.page.locator(".palette [role=option]");
    for (const [query, result] of [
      ["send to Backlot", "Backlot"],
      ["schedule", "Backlot"],
      ["PDF save", "Export PDF"],
      ["import Fountain", "Open…"],
      ["make actor sides", "Actor Sides"],
      ["editable sides", "Export Editable Sides"],
      ["pair iPhone", "Phone Companion"],
    ] as const) {
      await input.fill(query);
      await expect(choices.first()).toContainText(result);
    }
    await input.fill("make actor sides");
    await input.press("Enter");
    await expect(run.page.getByRole("combobox", { name: "Pages", exact: true })).toHaveValue("sides");
  } finally { await close(run.electronApp, run.page); }
});

test("closing a dialog gives the script its caret back", async () => {
  test.setTimeout(90_000);
  const { electronApp, page } = await launch();
  try {
    await threeScenes(page);
    let typed = "Rain.";
    for (const id of ["title-page.edit", "writing.goToPage", "structure.goToScene", "template.save", "collab.join", "writing.shortcuts", "revisions.current", "print.print", "layout.edit"]) {
      await runCommand(page, id);
      await expect(page.locator(".modal")).toBeVisible();
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".modal"))).toBe(true);
      await page.keyboard.press("Escape");
      await expect(page.locator(".modal")).toHaveCount(0);
      await expect(page.locator(".editor-pm"), id).toBeFocused();
      await page.keyboard.type("q");
      await expect.poll(() => lineText(page, "a0"), id).toBe(typed += "q");
    }
    await runCommand(page, "structure.goToScene");
    await page.keyboard.type("yard");
    await page.keyboard.press("Enter");
    await expect(page.locator(".editor-pm")).toBeFocused();
    await page.keyboard.type("ZZ");
    await expect.poll(() => lineText(page, "h1")).toContain("ZZ");
    // A dialog opened from a control goes back to the control.
    await page.getByRole("button", { name: "Settings", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused();
  } finally { await close(electronApp, page); }
});

test("menu shortcuts leave an open dialog and what is typed in it alone", async () => {
  test.skip(process.platform !== "darwin", "the keys are sent as on a Mac");
  const { electronApp, page } = await launch();
  try {
    await threeScenes(page);
    await runCommand(page, "title-page.edit");
    const contact = page.getByLabel("Contact");
    await contact.fill("Ida Marsh");
    await page.waitForTimeout(150);
    for (const [key, modifiers] of [["P", ["meta"]], [",", ["meta"]], ["K", ["meta"]], ["H", ["meta", "shift"]], ["J", ["meta", "shift"]], ["M", ["meta", "shift"]], ["F", ["meta", "shift"]], ["L", ["meta", "shift"]], ["2", ["meta", "control"]]] as const) {
      await realKey(electronApp, key, [...modifiers]);
    }
    // What the native menu sends takes the same route as a key pressed just before the menu went grey.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send("shell:run-command", "print.print"));
    // Zoom still works, and arriving last it shows the others were handled.
    const zoom = () => page.evaluate(() => (window as any).__app.setting("editor.zoom", 1));
    const before = await zoom();
    await realKey(electronApp, "=", ["meta"]);
    await expect.poll(zoom).toBeGreaterThan(before);
    expect(await modal(page)).toBe("title-page.edit");
    expect(await page.evaluate(() => { const { ui } = (window as any).__app; return [ui.view, ui.paletteOpen, !!ui.focusMode, ui.rightPanel]; })).toEqual(["script", false, false, null]);
    await expect(contact).toHaveValue("Ida Marsh");
    await expect(contact).toBeFocused();
    await realKey(electronApp, "Z", ["meta"]);
    await expect(contact).toHaveValue("");
    // Outside its fields, Undo does not reach the script behind the dialog.
    await page.getByRole("button", { name: "Cancel" }).focus();
    await page.waitForTimeout(150);
    await realKey(electronApp, "Z", ["meta"]);
    await page.waitForTimeout(150);
    expect(await lineText(page, "a0")).toBe("Rain.");
    await page.keyboard.press("Escape");
    await expect(page.locator(".modal")).toHaveCount(0);
    await page.waitForTimeout(150);
    await realKey(electronApp, "K", ["meta"]);
    await expect(page.locator(".palette")).toBeVisible();
    await page.waitForTimeout(150);
    // Nor behind the palette, once a click has taken the keyboard out of its search field.
    await page.locator(".palette input").fill("zzzz");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await realKey(electronApp, "Z", ["meta"]);
    await page.waitForTimeout(150);
    expect(await lineText(page, "a0")).toBe("Rain.");
    await realKey(electronApp, ",", ["meta"]);
    await realKey(electronApp, "K", ["meta"]);
    await expect(page.locator(".palette")).toHaveCount(0);
    expect(await modal(page)).toBeUndefined();
  } finally { await close(electronApp, page); }
});

test("hiding a sidebar or turning on Focus Mode from inside it goes back to the script", async () => {
  const { electronApp, page } = await launch();
  try {
    await threeScenes(page);
    // The scene list follows the script a moment later. A row of the blank script would go away with the focus.
    await expect(page.locator(".navigator-list [data-scene-id]")).toHaveCount(3);
    for (const [enter, leave, side] of [["writing.focusInspector", "workspace.rightSidebar", "right"], ["writing.focusScenes", "workspace.leftSidebar", "left"], ["writing.focusInspector", "writing.focus", "right"]] as const) {
      await runCommand(page, enter);
      await expect.poll(() => page.evaluate((s) => !!document.activeElement?.closest(`.sidepanel-${s}`), side)).toBe(true);
      await runCommand(page, leave);
      await expect(page.locator(".editor-pm"), leave).toBeFocused();
    }
  } finally { await close(electronApp, page); }
});

test("the Right Sidebar command goes to the panel's first field or button", async () => {
  const { electronApp, page } = await launch();
  try {
    for (const panel of ["rewrite", "tableRead", "assistant"]) {
      await page.evaluate((id) => (window as any).__app.togglePanel(id, true), panel);
      await expect(page.locator(".sidepanel-right .sidepanel-body :is(input, textarea, select, button)").first()).toBeVisible();
      await page.locator(".editor-pm").focus();
      await runCommand(page, "writing.focusInspector");
      await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest(".sidepanel-right .sidepanel-body")), panel).toBe(true);
    }
  } finally { await close(electronApp, page); }
});

test("the view is the page's main landmark", async () => {
  const { electronApp, page } = await launch();
  try {
    await expect(page.getByRole("main", { name: "Write" })).toBeVisible();
  } finally { await close(electronApp, page); }
});

test("menu items with nothing to act on are grey until there is something", async () => {
  const { electronApp, page } = await launch();
  try {
    const menu = await watchMenu(electronApp);
    const idle = ["editor.undo", "editor.redo", "editor.findNext", "editor.findPrevious", "tableRead.stop", "locations.back", "locations.forward"];
    await page.locator(".editor-pm").focus();
    await expect.poll(menu.sent).toBeGreaterThan(0);
    await page.waitForTimeout(200);
    for (const id of idle) expect(await menu.enabled(id), id).toBe(false);

    await page.keyboard.type("R");
    await expect.poll(() => menu.enabled("editor.undo")).toBe(true);
    await page.waitForTimeout(200);
    const sent = await menu.sent();
    await page.keyboard.type("ain on the harbor", { delay: 70 });
    // One caret or element change may send the menu; each key must not.
    expect(await menu.sent() - sent).toBeLessThan(3);
    await runCommand(page, "editor.undo");
    await expect.poll(() => menu.enabled("editor.redo")).toBe(true);

    await threeScenes(page);
    await page.evaluate(() => (window as any).__app.editor.revealParagraph("a2", { select: true }));
    await expect.poll(() => menu.enabled("locations.back")).toBe(true);
    await runCommand(page, "locations.back");
    await expect.poll(() => menu.enabled("locations.forward")).toBe(true);

    await runCommand(page, "editor.find");
    const field = page.getByRole("textbox", { name: "Find", exact: true });
    await field.fill("Rain");
    await expect.poll(() => menu.enabled("editor.findNext")).toBe(true);
    // Undo belongs to the field now, and to the script once the field has nothing left.
    await expect.poll(() => menu.enabled("editor.undo")).toBe(true);
    await runCommand(page, "editor.undo");
    await expect(field).toHaveValue("");
    await expect.poll(() => menu.enabled("editor.undo")).toBe(false);
    await caret(page);
    await expect.poll(() => menu.enabled("editor.undo")).toBe(true);
  } finally { await close(electronApp, page); }
});
