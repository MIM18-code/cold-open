// The last step of Quit, when every window has agreed: what still comes in is kept, no window opens or closes on its own,
// and a drive that stops answering doesn't hold the app.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decodeNative } from "../src/renderer/core/fileformat.ts";
import { launch, quit } from "./helpers.ts";

const titles = (electronApp: ElectronApplication) => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).sort());
const recovered = (userData: string) => {
  const dir = join(userData, "autosave");
  return !existsSync(dir) ? [] : readdirSync(dir).filter((name) => name.endsWith(".screenplay")).map((name) => {
    const { doc } = decodeNative(new Uint8Array(readFileSync(join(dir, name))));
    return doc.paragraphs().map((p) => p.runs.map((run) => run.text).join("")).join("|");
  }).sort();
};
const edit = (page: Page, text: string) => page.evaluate((text) => {
  const s = (window as any).__app.session;
  s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, text));
}, text);

/**
 * Two edited scripts that both answer Don't Save, with a recovery copy of each being written from before the quit. Those
 * writes wait for `release`. As the windows are told to finish, a dictation lands in Two. With `typing`, a co-writer goes on
 * writing in Two from then on, faster than a copy is written, and a second dictation lands later than Quit waits for that.
 * With `slow`, that dictation lands in One instead, after its answer and before Two has been told to finish.
 */
async function quitting({ lateChange = true, typing = false, slow = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-quitting-"));
  const [one, two, three] = ["One", "Two", "Three"].map((name) => { const path = join(dir, `${name}.fountain`); writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n"); return path; }) as [string, string, string];
  const { electronApp, userData } = await launch([one, two]);
  const ended = { yes: false }, relaunched = join(dir, "relaunched.json");
  electronApp.on("close", () => { ended.yes = true; });
  await expect.poll(() => titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
  const pages: Record<string, Page> = {};
  for (const page of electronApp.windows()) {
    // The page's own 30 second timers, sooner.
    await page.addInitScript(() => { const real = window.setInterval; (window as any).setInterval = (run: () => void, ms: number) => real(run, ms === 30_000 ? 300 : ms); });
    await page.reload();
    await expect.poll(() => page.evaluate(() => (window as any).__app?.session.path ?? "")).not.toBe("");
    pages[await page.evaluate(() => (window as any).__app.session.name)] = page;
  }
  await electronApp.evaluate(({ app, BrowserWindow, dialog, ipcMain }, { lateChange, typing, slow, relaunched }) => {
    const g = globalThis as any, handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: any[]) => any>, write = handlers.get("files:write")!;
    g.writes = 0; g.sheets = []; g.lateSent = false;
    g.released = new Promise<void>((done) => { g.release = done; });
    handlers.set("files:write", async (event: unknown, ...args: any[]) => {
      if (String(args[0]).includes("/autosave/")) { g.writes++; await g.released; if (typing) await new Promise((done) => setTimeout(done, 400)); }
      return write(event, ...args);
    });
    g.e2eMessageBox = (options: any) => (g.sheets.push(options.message), 1);
    dialog.showMessageBox = (() => new Promise(() => {})) as any;
    app.relaunch = ((options: any) => (process as any).getBuiltinModule("node:fs").writeFileSync(relaunched, JSON.stringify(options.args))) as any;
    for (const window of BrowserWindow.getAllWindows()) {
      const contents = window.webContents, send = contents.send.bind(contents);
      contents.send = (channel: string, ...args: any[]) => {
        if (!lateChange || channel !== "shell:close-requested" || args[1] !== "close" || !window.getTitle().startsWith("Two") || g.lateSent) return send(channel, ...args);
        g.lateSent = true;
        if (slow) {
          const one = BrowserWindow.getAllWindows().find((other) => other !== window)!;
          setTimeout(() => void one.webContents.executeJavaScript(`(() => { const s = window.__app.session; s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, "Dictated one. ")); })()`)
            .then(() => setTimeout(() => send(channel, ...args), 300)), 700);
          return;
        }
        void contents.executeJavaScript(`(() => { const s = window.__app.session; s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, "Dictated two. ")); if (${typing}) {
          const other = s.doc.constructor.fromUpdate(s.doc.encodeState()), id = s.doc.paragraphs().at(-1).id;
          other.ydoc.on("update", (update) => s.doc.applyUpdate(update));
          setInterval(() => other.insertText(id, 0, "x"), 60);
          setTimeout(() => s.edit(() => s.doc.insertText(id, 0, "Dictated late. ")), 3900);
        } })()`).then(() => send(channel, ...args));
      };
    }
  }, { lateChange, typing, slow, relaunched });
  await edit(pages.One!, "Typed one. "); await edit(pages.Two!, "Typed two. ");
  await expect.poll(() => electronApp.evaluate(() => (globalThis as any).writes)).toBe(2);
  await electronApp.evaluate(({ app }) => app.quit()).catch(() => undefined);
  if (lateChange) await expect.poll(() => electronApp.evaluate(() => (globalThis as any).lateSent)).toBe(true);
  return {
    electronApp, userData, pages, three, ended,
    release: () => electronApp.evaluate(() => (globalThis as any).release()).catch(() => undefined),
    sheets: () => electronApp.evaluate(() => ((globalThis as any).sheets as string[]).filter((message) => !message.startsWith("Save changes"))),
    finder: (path: string) => electronApp.evaluate(({ app }, path) => { app.emit("open-file", { preventDefault() {} } as any, path); }, path),
    relaunchedWith: () => existsSync(relaunched) ? (JSON.parse(readFileSync(relaunched, "utf8")) as string[]) : [],
  };
}

test("what a dictation brings in after every window agreed to quit is kept, and a file opened then opens next time", async () => {
  test.setTimeout(60_000);
  const { electronApp, userData, pages, three, ended, release, sheets, finder, relaunchedWith } = await quitting();
  try {
    await new Promise((done) => setTimeout(done, 500));
    // Two's copy is being written. One has nothing new yet, and waits for it.
    expect(await titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
    await edit(pages.One!, "Dictated one. ");
    await finder(three);
    await new Promise((done) => setTimeout(done, 300));
    expect(await titles(electronApp)).toEqual(["One.fountain", "Two.fountain"]);
    expect(await sheets()).toEqual([]);
    await release();
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
    expect(recovered(userData)).toEqual(["INT. ROOM - DAY|Dictated one. Typed one. Maya waits.", "INT. ROOM - DAY|Dictated two. Typed two. Maya waits."]);
    expect(relaunchedWith().at(-1)).toBe(three);
    expect(relaunchedWith().filter((arg) => arg.endsWith(".fountain"))).toEqual([three]);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("a recovery copy that can't be written while quitting is asked about, and Cancel keeps every window", async () => {
  test.setTimeout(90_000);
  const { electronApp, userData, pages, three, ended, sheets, finder } = await quitting();
  try {
    await finder(three);
    const question = "“Two.fountain” isn't responding.";
    await expect.poll(sheets, { timeout: 15_000 }).toEqual([question]);
    // Cancel: nothing closed, the file opens, and the windows take typing again.
    await expect.poll(() => titles(electronApp)).toEqual(["One.fountain", "Three.fountain", "Two.fountain"]);
    for (const [name, text] of [["One", "Typed one. "], ["Two", "Dictated two. Typed two. "]] as const) {
      await expect(pages[name]!.locator(".editor-pm")).toContainText(`${text}Maya waits.`);
      expect(await pages[name]!.evaluate(() => document.documentElement.inert)).toBe(false);
    }
    // Quit Anyway.
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.lateSent = false;
      g.e2eMessageBox = (options: any) => (g.sheets.push(options.message), options.message.startsWith("Save changes") ? 1 : 0);
    });
    await electronApp.evaluate(({ app }) => app.quit()).catch(() => undefined);
    await expect.poll(() => ended.yes, { timeout: 30_000 }).toBe(true);
    expect(recovered(userData)).toEqual([]);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("a co-writer who goes on writing doesn't keep the app from quitting", async () => {
  test.setTimeout(60_000);
  const { electronApp, userData, ended, release, sheets } = await quitting({ typing: true });
  try {
    await release();
    expect(await sheets().catch(() => [])).toEqual([]);
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
    const copies = recovered(userData);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.replace(/x/g, "")).toContain("Dictated late. Dictated two. Typed two. Maya waits.");
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("a dictation that lands in a window after its last answer is kept while another window has yet to answer", async () => {
  test.setTimeout(60_000);
  const { electronApp, userData, ended, release } = await quitting({ slow: true });
  try {
    await release();
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
    expect(recovered(userData)).toEqual(["INT. ROOM - DAY|Dictated one. Typed one. Maya waits."]);
  } finally { if (!ended.yes) await quit(electronApp); }
});

test("Don't Save in a quit leaves no recovery copy, though one is still being written", async () => {
  test.setTimeout(60_000);
  const { electronApp, userData, ended, sheets } = await quitting({ lateChange: false });
  try {
    await electronApp.evaluate(() => { setTimeout(() => (globalThis as any).release(), 1000); }).catch(() => undefined);
    expect(await sheets().catch(() => [])).toEqual([]);
    await expect.poll(() => ended.yes, { timeout: 15_000 }).toBe(true);
    expect(recovered(userData)).toEqual([]);
  } finally { if (!ended.yes) await quit(electronApp); }
});
