// Several windows at once: Quit closes none until all have agreed and nothing has changed since, and a file is open in
// one window only.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launch, quit, runCommand } from "./helpers.ts";

const SCRIPT = "INT. ROOM - DAY\n\nMaya waits.\n";
const folder = () => mkdtempSync(join(tmpdir(), "screenplay-windows-"));
function scripts(...names: string[]): string[] {
  const dir = folder();
  return names.map((name) => { const path = join(dir, `${name}.fountain`); writeFileSync(path, SCRIPT); return path; });
}
const titles = (electronApp: ElectronApplication) => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).sort());
const nameOf = (page: Page) => page.evaluate(() => (window as any).__app.session.name as string);
async function named(electronApp: ElectronApplication, name: string): Promise<Page> {
  for (const page of electronApp.windows()) if (await nameOf(page) === name) return page;
  throw new Error(`No window for ${name}`);
}
const edit = (page: Page, text = "Later, ") => page.evaluate((text) => {
  const s = (window as any).__app.session;
  s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, text));
}, text);

/** Every question waits here until the test answers it, as a writer would leave a sheet up. */
async function holdQuestions(electronApp: ElectronApplication): Promise<{ next(): Promise<string>; answer(button: string): Promise<void>; count(): Promise<number> }> {
  await electronApp.evaluate(({ ipcMain }) => {
    const g = globalThis as any;
    g.questions = []; g.asked = 0;
    ipcMain.removeHandler("shell:message-box");
    ipcMain.handle("shell:message-box", (_event, options) => new Promise((resolve) => {
      g.asked++;
      g.questions.push({ message: options.message, answer: (label: string) => resolve({ response: options.buttons.indexOf(label) }) });
    }));
  });
  return {
    next: async () => {
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).questions.length), { message: "a question" }).toBeGreaterThan(0);
      return electronApp.evaluate(() => (globalThis as any).questions[0].message);
    },
    answer: (button) => electronApp.evaluate((_electron, label) => { (globalThis as any).questions.shift().answer(label); }, button),
    count: () => electronApp.evaluate(() => (globalThis as any).asked),
  };
}
const quitApp = (electronApp: ElectronApplication) => electronApp.evaluate(({ app }) => app.quit()).catch(() => undefined);
function ending(electronApp: ElectronApplication): { yes: boolean } {
  const state = { yes: false };
  electronApp.on("close", () => { state.yes = true; });
  return state;
}
async function two(electronApp: ElectronApplication): Promise<void> {
  await expect.poll(() => titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
}

test("a title page typed in a window that already agreed to quit is asked about, and Cancel keeps every window", async () => {
  const { electronApp } = await launch(scripts("One", "Two"));
  const ended = ending(electronApp);
  try {
    await two(electronApp);
    for (const page of electronApp.windows()) { await edit(page); await runCommand(page, "title-page.edit"); }
    const sheet = await holdQuestions(electronApp);
    await quitApp(electronApp);
    const first = /"(\w+)"/.exec(await sheet.next())![1]!, second = first === "One" ? "Two" : "One";
    await sheet.answer("Don't Save");
    expect(await sheet.next()).toContain(second);
    const page = await named(electronApp, first);
    await page.locator('.title-page-form [name="Title"]').fill("The Long Way Down");
    await sheet.answer("Don't Save");
    expect(await sheet.next()).toBe("Save changes to the title page?");
    await sheet.answer("Cancel");
    await page.waitForTimeout(300);
    await two(electronApp);
    await expect(page.locator('.title-page-form [name="Title"]')).toHaveValue("The Long Way Down");
    await expect(page.locator('.title-page-form [name="Title"]')).toBeEditable();

    // Quit again: each thing is asked once, and Don't Save about the form is taken for an answer.
    const before = await sheet.count();
    await quitApp(electronApp);
    for (let i = 0; i < 3; i++) { await sheet.next(); await sheet.answer("Don't Save"); }
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
    expect(before).toBe(3);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("a change made as the windows start to close is asked about before any of them closes", async () => {
  const { electronApp } = await launch(scripts("One", "Two"));
  const ended = ending(electronApp);
  try {
    await two(electronApp);
    const sheet = await holdQuestions(electronApp);
    // The writer's last word reaches window One after both have agreed, just before their next message.
    await electronApp.evaluate(({ BrowserWindow }) => {
      let typed = false;
      for (const window of BrowserWindow.getAllWindows()) {
        const contents = window.webContents, send = contents.send.bind(contents);
        contents.send = (channel: string, ...args: any[]) => {
          if (channel !== "shell:close-requested" || args[1] === true || args[1] === "ask" || !window.getTitle().startsWith("One") || typed) return send(channel, ...args);
          typed = true;
          void contents.executeJavaScript(`(() => { const s = window.__app.session; s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, "Late, ")); })()`).then(() => send(channel, ...args));
        };
      }
    });
    await quitApp(electronApp);
    expect(await sheet.next()).toContain("One");
    await new Promise((done) => setTimeout(done, 500));
    await two(electronApp);
    await sheet.answer("Cancel");
    await new Promise((done) => setTimeout(done, 500));
    await two(electronApp);
    // Both windows take typing again.
    for (const page of electronApp.windows()) {
      await page.locator(".editor-pm").click();
      await page.keyboard.type("x");
      expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
    }
  } finally { if (!ended.yes) await quit(electronApp); }
});

/** Make every read of a script wait until the test lets it go. */
async function holdReads(electronApp: ElectronApplication): Promise<{ started(): Promise<number>; release(): Promise<void> }> {
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
    const read = handlers.get("files:read")!, g = globalThis as any;
    g.reads = 0;
    g.released = new Promise<void>((done) => { g.releaseReads = done; });
    handlers.set("files:read", async (...args: unknown[]) => { g.reads++; await g.released; return read(...args); });
  });
  return { started: () => electronApp.evaluate(() => (globalThis as any).reads), release: () => electronApp.evaluate(() => (globalThis as any).releaseReads()) };
}
/** Finder gives a file to whichever window is in front, so give it to each one in turn, or to one, counted from the oldest. */
const giveEach = (electronApp: ElectronApplication, path: string, only?: number) => electronApp.evaluate(({ app, BrowserWindow }, { path, only }) => {
  const focused = BrowserWindow.getFocusedWindow;
  const windows = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
  for (const window of only === undefined ? windows : [windows[only]!]) {
    BrowserWindow.getFocusedWindow = () => window;
    app.emit("open-file", { preventDefault() {} } as any, path);
  }
  BrowserWindow.getFocusedWindow = focused;
}, { path, only });
async function twoBlank(electronApp: ElectronApplication, page: Page): Promise<void> {
  await page.evaluate(() => (window as any).desktop.invoke("shell:new-window"));
  await expect.poll(() => electronApp.windows().length).toBe(2);
  for (const window of electronApp.windows()) await window.waitForSelector(".editor-pm");
  await page.waitForTimeout(300);
}

test("a file given to two blank windows opens in one of them", async () => {
  const [path] = scripts("One");
  const { electronApp, page } = await launch();
  try {
    await twoBlank(electronApp, page);
    const reads = await holdReads(electronApp);
    await giveEach(electronApp, path!);
    await expect.poll(reads.started).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    await reads.release();
    await expect.poll(() => titles(electronApp)).toContain("One.fountain");
    await page.waitForTimeout(500);
    expect((await titles(electronApp)).filter((title) => title === "One.fountain")).toHaveLength(1);
    expect(electronApp.windows()).toHaveLength(2);
  } finally { await quit(electronApp); }
});

test("a file asked for twice while a blank window opens it, or while two busy windows hand it on, opens once", async () => {
  const [one, two] = scripts("One", "Two");
  const { electronApp, page } = await launch();
  try {
    const reads = await holdReads(electronApp);
    await electronApp.evaluate(({ app }, path) => { for (let i = 0; i < 2; i++) app.emit("open-file", { preventDefault() {} } as any, path); }, one!);
    await expect.poll(reads.started).toBeGreaterThan(0);
    // Open Recent, or File > New Window with the same file, while it is still being read.
    await page.evaluate((path) => (window as any).desktop.invoke("shell:new-tab", path).catch(() => {}), two!);
    await reads.release();
    await expect.poll(() => titles(electronApp)).toContain("One.fountain");
    // Both windows now hold work, so each passes the next file on to a window of its own.
    await page.evaluate(() => (window as any).desktop.invoke("shell:new-window"));
    await expect.poll(() => electronApp.windows().length).toBeGreaterThan(1);
    await page.waitForTimeout(500);
    for (const window of electronApp.windows()) if (await nameOf(window) === "Untitled") await edit(window);
    const before = electronApp.windows().length;
    await giveEach(electronApp, two!);
    await expect.poll(() => titles(electronApp)).toContain("Two.fountain");
    await page.waitForTimeout(500);
    expect((await titles(electronApp)).filter((title) => title === "Two.fountain")).toHaveLength(1);
    expect(electronApp.windows()).toHaveLength(before + 1);
  } finally { await quit(electronApp); }
});

test("Save As refuses a file another window has open or is opening, and frees the name when it can't be written", async () => {
  const [one, two] = scripts("One", "Two");
  const { electronApp, page } = await launch();
  try {
    await twoBlank(electronApp, page);
    const [writer, reader] = [page, electronApp.windows().find((window) => window !== page)!];
    await edit(writer, "MINE ");
    const saveAs = async (path: string) => {
      await electronApp.evaluate(({ dialog }, path) => {
        const g = globalThis as any;
        g.sheets = [];
        g.e2eMessageBox = (options: any) => (g.sheets.push(options.message), options.cancelId);
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
      }, path);
      await runCommand(writer, "file.saveAs");
      return electronApp.evaluate(() => (globalThis as any).sheets as string[]);
    };
    const reads = await holdReads(electronApp);
    await giveEach(electronApp, one!, 1);
    await expect.poll(reads.started).toBe(1);
    const refused = ["One.fountain wasn't saved because it's open in another window."];
    expect(await saveAs(one!)).toEqual(refused);
    await reads.release();
    await expect.poll(() => nameOf(reader)).toBe("One");
    expect(await saveAs(one!)).toEqual(refused);
    expect(readFileSync(one!, "utf8")).toBe(SCRIPT);
    // A failed save gives the name back: the other window can open that file.
    await electronApp.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>, write = handlers.get("files:write")!;
      handlers.set("files:write", (event: unknown, path: string, ...rest: unknown[]) => { if (path.endsWith("Two.fountain")) throw new Error("The disk is full."); return write(event, path, ...rest); });
    });
    expect(await saveAs(two!)).toEqual(["The disk is full."]);
    await electronApp.evaluate(({ app }, path) => { app.emit("open-file", { preventDefault() {} } as any, path); }, two!);
    await expect.poll(() => titles(electronApp)).toContain("Two.fountain");
    expect(electronApp.windows()).toHaveLength(3);
  } finally { await quit(electronApp); }
});

test("a file whose opening failed, or whose window closed or crashed meanwhile, can be opened again", async () => {
  test.setTimeout(90_000);
  const [one, two, three] = scripts("One", "Two", "Three");
  const { electronApp, page } = await launch();
  try {
    await twoBlank(electronApp, page);
    const windows = electronApp.windows();
    await electronApp.evaluate(({ ipcMain, dialog }) => {
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>, read = handlers.get("files:read")!, g = globalThis as any;
      g.reads = 0;
      handlers.set("files:read", (...args: unknown[]) => { g.reads++; if (g.mode === "fail") throw new Error("The disk went away."); return g.mode === "hang" ? new Promise(() => {}) : read(...args); });
      dialog.showMessageBox = (() => new Promise(() => {})) as any;
    });
    const mode = (value: string) => electronApp.evaluate((_electron, value) => { const g = globalThis as any; g.mode = value; g.reads = 0; }, value);
    const reads = () => electronApp.evaluate(() => (globalThis as any).reads);
    const give = (index: number, path: string) => giveEach(electronApp, path, index);
    const once = async (title: string) => {
      await expect.poll(() => titles(electronApp)).toContain(title);
      expect((await titles(electronApp)).filter((t) => t === title)).toHaveLength(1);
    };
    await mode("fail");
    await give(0, one!);
    await expect(windows[0]!.locator(".toast-error")).toContainText("The disk went away.");
    await mode("");
    await give(1, one!);
    await once("One.fountain");

    // The first window is reading Two when it closes.
    await page.evaluate(() => (window as any).desktop.invoke("shell:new-window"));
    await expect.poll(() => electronApp.windows().length).toBe(3);
    await page.waitForTimeout(500);
    await mode("hang");
    await give(0, two!);
    await expect.poll(reads).toBe(1);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0]!.close());
    await expect.poll(() => electronApp.windows().length).toBe(2);
    await mode("hang");
    await give(1, three!);
    await expect.poll(reads).toBe(1);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[1]!.webContents.forcefullyCrashRenderer());
    await new Promise((done) => setTimeout(done, 500));
    await mode("");
    for (const path of [two!, three!]) await give(0, path);
    await once("Two.fountain");
    await once("Three.fountain");
  } finally { await quit(electronApp); }
});

test("words typed in the Notes panel after a window agreed to quit are kept or asked about", async () => {
  const { electronApp } = await launch(scripts("One", "Two"));
  const ended = ending(electronApp);
  try {
    await two(electronApp);
    for (const page of electronApp.windows()) {
      await edit(page);
      await runCommand(page, "rewrite.open");
      await page.evaluate(() => {
        const app = (window as any).__app;
        app.editor.setSelection({ paragraphId: app.session.doc.paragraphs().at(-1).id, offset: 0 });
        app.editor.focus();
      });
      await runCommand(page, "rewrite.new.alternative");
      await expect(page.getByLabel("Alternate wording")).toBeVisible();
    }
    const sheet = await holdQuestions(electronApp);
    await quitApp(electronApp);
    const first = /"(\w+)"/.exec(await sheet.next())![1]!;
    await sheet.answer("Don't Save");
    await sheet.next();
    const page = await named(electronApp, first);
    await page.getByLabel("Alternate wording").fill("Maya waits for no one.");
    await sheet.answer("Don't Save");
    expect(await sheet.next()).toContain(`Save changes to "${first}"`);
    await sheet.answer("Cancel");
    await page.waitForTimeout(300);
    await two(electronApp);
    expect(await page.evaluate(() => [...(window as any).__app.session.doc.meta.values()].some((value: any) => value?.text === "Maya waits for no one."))).toBe(true);
  } finally { if (!ended.yes) await quit(electronApp); }
});

for (const trouble of ["is stuck", "has crashed", "is still loading"] as const) test(`the app can quit when one window ${trouble}`, async () => {
  test.setTimeout(90_000);
  const [one, two] = scripts("One", "Two");
  const { electronApp, page } = await launch([one!, two!]);
  const ended = ending(electronApp);
  try {
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
    await electronApp.evaluate(({ dialog }) => {
      const g = globalThis as any;
      g.sheets = []; g.reply = 1;
      dialog.showMessageBox = (() => new Promise(() => {})) as any;
      g.e2eMessageBox = (options: any) => (g.sheets.push(options.message), g.reply);
    });
    if (trouble === "is still loading") await page.evaluate(() => (window as any).desktop.invoke("shell:new-window"));
    else await electronApp.evaluate(({ BrowserWindow }, trouble) => {
      const { webContents } = BrowserWindow.getAllWindows().find((w) => w.getTitle().startsWith("Two"))!;
      if (trouble === "has crashed") webContents.forcefullyCrashRenderer();
      else void webContents.executeJavaScript("setTimeout(() => { for (;;); }, 50)");
    }, trouble);
    if (trouble !== "is still loading") await new Promise((done) => setTimeout(done, 500));
    if (trouble === "is stuck") {
      // Cancel keeps both windows; asking again and choosing Quit Anyway ends the app.
      await quitApp(electronApp);
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).sheets), { timeout: 20_000 }).toEqual(["“Two.fountain” isn't responding."]);
      await new Promise((done) => setTimeout(done, 500));
      expect(await titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
      await electronApp.evaluate(() => { (globalThis as any).reply = 0; });
    }
    await quitApp(electronApp);
    await expect.poll(() => ended.yes, { timeout: 25_000 }).toBe(true);
    expect(existsSync(one!)).toBe(true);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("asking twice for a file in one window reads it once, and a crash lets the window open it again", async () => {
  const [one] = scripts("One");
  const { electronApp, page } = await launch();
  try {
    const reads = await holdReads(electronApp);
    await electronApp.evaluate(({ app }, path) => { for (let i = 0; i < 2; i++) app.emit("open-file", { preventDefault() {} } as any, path); }, one!);
    await expect.poll(reads.started).toBe(1);
    await page.waitForTimeout(300);
    expect(await reads.started()).toBe(1);
    await reads.release();
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain"]);
    // After a crash the window opens its own script again.
    await electronApp.evaluate(({ BrowserWindow, dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 0 })) as any;
      BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer();
    });
    await expect.poll(reads.started, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain"]);
  } finally { await quit(electronApp); }
});

test("closing says so when a quick note can't be put in the script", async () => {
  const { electronApp, page } = await launch(scripts("One"));
  try {
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain"]);
    await runCommand(page, "rewrite.new.note");
    await page.locator(".quick-note textarea").fill("Maya is lying.");
    await page.evaluate(() => { (window as any).__app.session.edit = () => { throw new Error("This script is full."); }; });
    const sheet = await holdQuestions(electronApp);
    await quitApp(electronApp);
    expect(await sheet.next()).toBe("Some of what you typed isn't in the script yet.");
    await sheet.answer("Go Back");
    await page.waitForTimeout(300);
    await expect(page.locator(".quick-note textarea")).toHaveValue("Maya is lying.");
  } finally { await quit(electronApp); }
});

test("closing asks about an alternate line that has a title and no wording, and goes back to it", async () => {
  const { electronApp, page } = await launch(scripts("One"));
  const ended = ending(electronApp);
  try {
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain"]);
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.editor.setSelection({ paragraphId: app.session.doc.paragraphs().at(-1).id, offset: 0 });
      app.editor.focus();
    });
    await runCommand(page, "rewrite.new.alternative");
    const form = page.getByRole("form", { name: "New alternate line" });
    await form.getByLabel("Title").fill("Colder version");
    // It starts with the wording of the line in the script.
    await form.getByLabel("Alternate wording").fill("");
    await page.evaluate(() => (window as any).__app.togglePanel("rewrite", false));
    const sheet = await holdQuestions(electronApp);
    await quitApp(electronApp);
    expect(await sheet.next()).toBe("Some of what you typed isn't in the script yet.");
    await sheet.answer("Go Back");
    await expect(form.getByLabel("Title")).toHaveValue("Colder version");
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(form.getByLabel("Alternate wording")).toBeFocused();
    // Nothing is asked once there are no words of the writer's in the form.
    await form.getByLabel("Title").fill("");
    await quitApp(electronApp);
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("a panel that opens again at once keeps the keyboard", async () => {
  const { electronApp, page } = await launch(scripts("One"));
  try {
    await page.evaluate(() => { const app = (window as any).__app; app.editor.setSelection({ paragraphId: app.session.doc.paragraphs().at(-1).id, offset: 0 }); });
    await runCommand(page, "rewrite.new.alternative");
    const form = page.getByRole("form", { name: "New alternate line" });
    await expect(form.getByLabel("Alternate wording")).toBeFocused();
    await page.evaluate(async () => {
      const app = (window as any).__app;
      app.togglePanel("rewrite", false); app.togglePanel("rewrite", true);
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    });
    await expect(form.getByLabel("Alternate wording")).toBeFocused();
    await page.evaluate(() => (window as any).__app.togglePanel("rewrite", false));
    await expect(page.locator(".editor-pm")).toBeFocused();
  } finally { await quit(electronApp); }
});

test("a script saved under another name frees its old file, though its table read is still being read", async () => {
  const [one] = scripts("One"), two = one!.replace("One.fountain", "Two.screenplay");
  const { electronApp, page } = await launch();
  try {
    await electronApp.evaluate(({ dialog, ipcMain }, filePath) => {
      (ipcMain as any)._invokeHandlers.set("table-read:read-sidecar", () => { (globalThis as any).reading = true; return new Promise(() => {}); });
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
    }, two);
    await giveEach(electronApp, one!);
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).reading)).toBe(true);
    await page.evaluate(() => { void (window as any).__app.commands.find((c: any) => c.id === "file.saveAs").run((window as any).__app); });
    await expect.poll(() => titles(electronApp)).toEqual(["Two"]);
    await giveEach(electronApp, one!);
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain", "Two"]);
  } finally { await quit(electronApp); }
});
