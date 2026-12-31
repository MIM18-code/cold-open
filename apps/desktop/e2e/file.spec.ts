import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { plainText, ScreenplayDoc } from "@screenplay/engine";
import { decodeNative, encodeNative, nativeContents } from "../src/renderer/core/fileformat.ts";
import { close, launch, quit, runCommand } from "./helpers.ts";

const write = `
  const s = window.__app.session;
  s.edit(() => {
    const doc = s.doc;
    const first = doc.toScript().paragraphs[0].id;
    doc.insertText(first, 0, "INT. KITCHEN - NIGHT");
    const action = doc.splitParagraph(first, 20, "action");
    doc.insertText(action, 0, "Maya stands at the sink.");
  });
`;

test("saving the caret during a writing pause keeps the right place after restarting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-place-"));
  const file = join(dir, "Kitchen.screenplay");
  const first = await launch();
  let point: { paragraphId: string; offset: number };
  try {
    await first.page.evaluate(write);
    await first.electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as never;
    }, file);
    await first.page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
    point = await first.page.evaluate(() => {
      const a = (window as any).__app;
      const head = { paragraphId: a.session.doc.paragraphs()[1].id, offset: 8 };
      a.editor.setSelection(head);
      return head;
    });
    await expect.poll(() => first.page.evaluate(async () => {
      const saved = await (window as any).desktop.invoke("settings:get");
      return saved[Object.keys(saved).find(k => k.startsWith("workspace.position.")) ?? ""];
    })).toMatchObject(point);
    await first.page.evaluate(() => (window as any).__app.setSetting("editor.zoom", 1.1));
  } finally {
    await close(first.electronApp, first.page);
  }
  const second = await launch([file], first.userData);
  try {
    await expect.poll(() => second.page.evaluate(() => (window as any).__app.editor?.getSelection()?.head)).toEqual(point);
    await expect(second.page.locator(".titlebar-name")).toHaveText("Kitchen");
  } finally {
    await close(second.electronApp, second.page);
  }
});

test("save, reopen and export keep the script", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const { electronApp, page } = await launch();
  await page.evaluate(write);
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);

  const native = join(dir, "Kitchen.screenplay");
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
  }, native);
  await page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
  await expect.poll(() => existsSync(native)).toBe(true);
  expect(readFileSync(native).subarray(0, 8).toString()).toBe("SCRNPLY1");
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
  await expect(page.locator(".titlebar-name")).toHaveText("Kitchen");

  const fdx = join(dir, "Kitchen.fdx");
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
  }, fdx);
  await page.evaluate(() => (window as any).__app.runCommand("file.exportFdx"));
  await expect.poll(() => existsSync(fdx)).toBe(true);
  const xml = readFileSync(fdx, "utf8");
  expect(xml).toContain("INT. KITCHEN - NIGHT");
  expect(xml).toContain('Type="Action"');
  await electronApp.close();

  // Reopen the FDX in a fresh app: the text and types come back, and the window is clean.
  const second = await launch([fdx]);
  await expect(second.page.locator(".titlebar-name")).toHaveText("Kitchen");
  const types = await second.page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.type));
  expect(types).toEqual(["sceneHeading", "action"]);
  expect(await second.page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
  await second.electronApp.close();
});

for (const fail of [false, true]) test(`typing during a save stays dirty when the save worker ${fail ? "fails" : "succeeds"}`, async () => {
  const { electronApp, page } = await launch();
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Kitchen.screenplay");
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
    }, path);
    const seen = await page.evaluate(async fail => {
      const app = (window as any).__app, s = app.session;
      const post = Worker.prototype.postMessage;
      let received = false;
      Worker.prototype.postMessage = function (data, ...args: any[]) {
        if (!(data?.update instanceof Uint8Array) || !("edits" in data)) return Reflect.apply(post, this, [data, ...args]);
        Worker.prototype.postMessage = post;
        this.addEventListener("message", () => { received = true; });
        s.edit(() => s.doc.insertText(s.doc.paragraphs()[1].id, 0, "Later, "));
        if (fail) this.dispatchEvent(new ErrorEvent("error", { message: "Interrupted", cancelable: true }));
        else Reflect.apply(post, this, [data, ...args]);
      };
      await app.runCommand("file.saveAs");
      return { received, dirty: s.dirty, current: s.doc.paragraphs()[1].runs[0].text };
    }, fail);
    expect(seen).toEqual({ received: !fail, dirty: true, current: "Later, Maya stands at the sink." });
    const bytes = new Uint8Array(readFileSync(path));
    expect(nativeContents(bytes).header.localEdits).toBeTruthy();
    const saved = decodeNative(bytes).doc;
    expect(plainText(saved.paragraphs()[1]!.runs)).toBe("Maya stands at the sink.");
    saved.ydoc.destroy();
  } finally { await close(electronApp, page); }
});

test("an idle dirty document keeps its backup and repairs a changed or missing one", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    await page.clock.install();
    await page.reload();
    await page.waitForSelector(".editor-pm");
    await page.evaluate(write);
    const id = await page.evaluate(() => (window as any).__app.session.id);
    const path = join(userData, "autosave", `${id}.screenplay`);
    await electronApp.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const check = handlers.get("files:check-autosave")!;
      (globalThis as any).checks = 0;
      handlers.set("files:check-autosave", async (...args) => {
        const result = await check(...args);
        (globalThis as any).checks++;
        return result;
      });
    });
    const tick = () => page.clock.fastForward(30_100);
    const exists = () => existsSync(path);
    const read = () => new Uint8Array(readFileSync(path));
    await tick();
    await expect(page.locator('.save-state[data-backup="saved"]')).toBeVisible();
    await expect(page.locator(".recovery-health")).toHaveCount(0);
    const first = read();
    await tick();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).checks)).toBe(1);
    expect(read()).toEqual(first);

    writeFileSync(path, new Uint8Array(first.length));
    await tick();
    await expect.poll(() => read()[0]).toBe(first[0]);
    expect(nativeContents(read()).state).toEqual(nativeContents(first).state);
    unlinkSync(path);
    await tick();
    await expect.poll(exists).toBe(true);
    expect(nativeContents(read()).state).toEqual(nativeContents(first).state);
  } finally { await close(electronApp, page); }
});

test("FDX export keeps a scene's synopsis and says what it leaves out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const { electronApp, page } = await launch();
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "act", type: "section", depth: 1, runs: [{ text: "ACT ONE" }] },
      { id: "h", type: "sceneHeading", runs: [{ text: "INT. KITCHEN - NIGHT" }] },
      { id: "s", type: "synopsis", runs: [{ text: "Maya decides." }] },
      { id: "a", type: "action", runs: [{ text: "Maya stands at the sink." }] },
    ] }));
  });
  const fdx = join(dir, "Kitchen.fdx");
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
  }, fdx);
  await page.evaluate(() => (window as any).__app.runCommand("file.exportFdx"));
  await expect.poll(() => existsSync(fdx)).toBe(true);
  expect(readFileSync(fdx, "utf8")).toContain("Maya decides.");
  await expect(page.locator(".toast").first())
    .toHaveText("Cold Open left 1 item out of the Final Draft file. Check notes, sections and synopses outside scene headings.");
  await close(electronApp, page);
});

test("Save keeps an omitted scene in a Fountain file, and Restore brings it back after reopening (final review #3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const path = join(dir, "Omit.fountain");
  writeFileSync(path, "INT. A - DAY\n\nAction one.\n\nEXT. B - NIGHT\n\nSecret middle scene text.\n\nBOB\nHello there.\n\nINT. C - DAY\n\nEnd.\n");
  const outline = (page: import("@playwright/test").Page) => page.evaluate(() => (window as any).__app.session.doc.paragraphs()
    .map((p: any) => `${p.type} ${p.runs.map((r: any) => r.text).join("")}`));
  const caretOn = (page: import("@playwright/test").Page, text: string) => page.evaluate((heading) => {
    const app = (window as any).__app;
    const paragraph = app.session.doc.paragraphs().find((p: any) => p.runs.map((r: any) => r.text).join("") === heading);
    app.editor.focus();
    app.editor.setSelection({ paragraphId: paragraph.id, offset: 0 });
  }, text);

  const first = await launch([path]);
  await first.page.waitForSelector(".editor-pm");
  const before = await outline(first.page);
  await caretOn(first.page, "EXT. B - NIGHT");
  await first.page.evaluate(() => (window as any).__app.runCommand("revisions.omitScene"));
  expect((await outline(first.page)).filter((line) => line.startsWith("sceneHeading"))).toEqual(
    ["sceneHeading INT. A - DAY", "sceneHeading OMITTED", "sceneHeading INT. C - DAY"]);
  await first.page.evaluate(() => (window as any).__app.runCommand("file.save"));
  await expect.poll(() => readFileSync(path, "utf8")).toContain("Secret middle scene text.");
  await close(first.electronApp, first.page);

  const second = await launch([path]);
  await second.page.waitForSelector(".editor-pm");
  await caretOn(second.page, "OMITTED");
  await second.page.evaluate(() => (window as any).__app.runCommand("revisions.restoreScene"));
  expect(await outline(second.page)).toEqual(before);
  await close(second.electronApp, second.page);
});

test("a pasted control character never stops a saved FDX from opening, and junk after </FinalDraft> is ignored (final review #2, #6)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const path = join(dir, "Damaged.fdx");
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Type="Scene Heading" id="h"><Text>INT. KITCHEN - NIGHT</Text></Paragraph>
    <Paragraph Type="Action" id="a"><Text>Maya stands at the sink.</Text></Paragraph>
  </Content>
</FinalDraft>
alDraft>
`);
  const first = await launch([path]);
  await expect(first.page.locator(".titlebar-name")).toHaveText("Damaged");
  await expect(first.page.locator(".toast", { hasText: "Opened with 1 repair" })).toHaveCount(1);
  await first.page.evaluate(() => {
    const s = (window as any).__app.session;
    // What a paste from a word processor leaves: a vertical tab where it had a line break.
    s.edit(() => s.doc.insertText("a", 24, "\u000BShe waits."));
  });
  await first.page.evaluate(() => (window as any).__app.runCommand("file.save"));
  await expect(first.page.locator(".toast", { hasText: "control character" })).toHaveCount(1);
  await expect.poll(() => readFileSync(path, "utf8")).toContain("Maya stands at the sink. She waits.");
  expect(readFileSync(path, "utf8")).not.toContain("\u000B");
  expect(readFileSync(path, "utf8").endsWith("</FinalDraft>\n")).toBe(true);
  await close(first.electronApp, first.page);

  const second = await launch([path]);
  await expect(second.page.locator(".titlebar-name")).toHaveText("Damaged");
  const texts = await second.page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")));
  expect(texts).toEqual(["INT. KITCHEN - NIGHT", "Maya stands at the sink. She waits."]);
  await expect(second.page.locator(".toast", { hasText: "Opened with" })).toHaveCount(0);
  await close(second.electronApp, second.page);
});

test("closing with unsaved changes asks, and Cancel keeps the window", async () => {
  const { electronApp, page } = await launch();
  await page.evaluate(write);
  await electronApp.evaluate(() => {
    (globalThis as any).asked = 0;
    (globalThis as any).e2eMessageBox = () => ((globalThis as any).asked++, 2);
  });
  await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect.poll(() => electronApp.evaluate(() => (globalThis as any).asked)).toBe(1);
  expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  // Don't Save lets it close.
  await electronApp.evaluate(() => {
    (globalThis as any).e2eMessageBox = () => 1;
  });
  await electronApp.close();
});

test("cancelling Quit leaves every window open, edited ones still edited, and Don't Save is asked again next time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const paths = ["One", "Two", "Three", "Four"].map((name) => join(dir, `${name}.fountain`));
  for (const path of paths) writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n");
  const { electronApp, page } = await launch(paths);
  let ended = false;
  electronApp.on("close", () => { ended = true; });
  const titles = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => `${w.getTitle()}${w.isDocumentEdited() ? "*" : ""}`).sort());
  /** Answers by script name, in the order the questions came. */
  const answer = (answers: Record<string, number>) => electronApp.evaluate((_electron, answers) => {
    const g = globalThis as any;
    g.asked = [];
    g.e2eMessageBox = (options: any) => {
      const name = /"(\w+)/.exec(options.message)![1]!;
      g.asked.push(name);
      return answers[name];
    };
  }, answers);
  const asked = () => electronApp.evaluate(() => (globalThis as any).asked as string[]);
  const quitApp = () => electronApp.evaluate(({ app }) => app.quit());
  try {
    await expect.poll(() => electronApp.windows().length).toBe(4);
    await expect.poll(titles).toEqual(["Four.fountain", "One.fountain", "Three.fountain", "Two.fountain"]);
    const named = async (name: string) => {
      for (const window of electronApp.windows()) if (await window.locator(".titlebar-name").innerText() === name) return window;
      throw new Error(`No window for ${name}`);
    };
    const edit = async (name: string, text: string) => (await named(name)).evaluate((text) => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, text));
    }, text);
    await edit("Two", "Later, "); await edit("Four", "Early, ");
    const open = ["Four.fountain*", "One.fountain", "Three.fountain", "Two.fountain*"];
    await expect.poll(titles).toEqual(open);

    // Both ways round, one is answered Don't Save and the other Cancel, whichever is asked first.
    for (const answers of [{ Two: 1, Four: 2 }, { Two: 2, Four: 1 }]) {
      await answer(answers);
      await quitApp();
      await expect.poll(async () => (await asked()).some((name) => answers[name as "Two" | "Four"] === 2)).toBe(true);
      await page.waitForTimeout(300);
      expect(await titles()).toEqual(open);
    }
    // A later close asks as usual, and Cancel keeps that window too.
    await answer({ Two: 2 });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle().startsWith("Two"))!.close());
    await expect.poll(asked).toEqual(["Two"]);
    expect(await titles()).toEqual(open);
    // A saved window still closes by itself, without a question, and the app goes on.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle().startsWith("One"))!.close());
    await expect.poll(titles).toEqual(["Four.fountain*", "Three.fountain", "Two.fountain*"]);

    // Save and Don't Save together: each is asked once and the app quits.
    await answer({ Two: 0, Four: 1 });
    await quitApp().catch(() => undefined);
    await expect.poll(() => ended, { timeout: 15_000 }).toBe(true);
    expect(readFileSync(paths[1]!, "utf8")).toContain("Later, Maya waits.");
    expect(readFileSync(paths[3]!, "utf8")).not.toContain("Early, ");
  } finally { if (!ended) await quit(electronApp); }
});

test("Quit with nothing to save closes every window without a question", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const paths = ["One", "Two"].map((name) => join(dir, `${name}.fountain`));
  for (const path of paths) writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n");
  const { electronApp } = await launch(paths);
  let ended = false;
  electronApp.on("close", () => { ended = true; });
  try {
    await expect.poll(() => electronApp.windows().length).toBe(2);
    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).sort())).toEqual(["One.fountain", "Two.fountain"]);
    await electronApp.evaluate(({ app }) => {
      (globalThis as any).e2eMessageBox = (options: any) => options.cancelId;
      app.quit();
    }).catch(() => undefined);
    await expect.poll(() => ended, { timeout: 15_000 }).toBe(true);
  } finally { if (!ended) await quit(electronApp); }
});

test("a script that is already open comes forward instead of opening twice, however it is asked for", async () => {
  test.setTimeout(90_000);
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const alpha = join(dir, "Alpha.fountain"), beta = join(dir, "Beta\u0301.fountain"), link = join(dir, "Link.fountain");
  for (const path of [alpha, beta]) writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n");
  symlinkSync(beta, link);
  // The same file named twice at launch is one window.
  const { electronApp, page } = await launch([alpha, beta, alpha]);
  try {
    await expect.poll(() => electronApp.windows().length).toBe(2);
    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()).sort()[1])).toContain("Bet");
    await electronApp.evaluate(({ BrowserWindow, dialog }) => {
      const g = globalThis as any;
      g.front = [];
      for (const w of BrowserWindow.getAllWindows()) { const focus = w.focus.bind(w); w.focus = () => { g.front.push(w.getTitle().slice(0, 3)); focus(); }; }
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [g.pick] })) as any;
    });
    const windows = electronApp.windows();
    const first = await windows[0]!.locator(".titlebar-name").innerText() === "Alpha" ? windows[0]! : windows[1]!;
    const asks = async (what: string, front: string, ask: () => Promise<unknown>) => {
      await electronApp.evaluate(() => { (globalThis as any).front = []; });
      await ask();
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).front.at(-1)), what).toBe(front);
      await page.waitForTimeout(200);
      expect(electronApp.windows(), what).toHaveLength(2);
    };
    const pick = async (path: string) => {
      await electronApp.evaluate((_electron, path) => { (globalThis as any).pick = path; }, path);
      await first.evaluate(() => (window as any).__app.runCommand("file.open"));
    };
    await asks("File > Open", "Bet", () => pick(beta));
    await asks("File > Open, its own script", "Alp", () => pick(alpha));
    await asks("composed name", "Bet", () => pick(beta.normalize("NFC")));
    await asks("other case", "Bet", () => pick(join(dir, "BETA\u0301.fountain")));
    await asks("link", "Bet", () => pick(link));
    await asks("Finder", "Bet", () => electronApp.evaluate(({ app }, path) => { app.emit("open-file", { preventDefault() {} } as any, path); }, beta));
    await asks("second copy of the app", "Alp", () => electronApp.evaluate(({ app }, path) => { app.emit("second-instance", {} as any, ["app", path], "/"); }, alpha));
    await asks("new window", "Bet", () => first.evaluate((path) => (window as any).desktop.invoke("shell:new-window", path), beta));
    await asks("new tab", "Bet", () => first.evaluate((path) => (window as any).desktop.invoke("shell:new-tab", path), beta));
    await first.evaluate(() => (window as any).__app.runCommand("file.recent"));
    await asks("Open Recent", "Bet", () => first.getByRole("dialog").getByRole("button", { name: /^Bet/ }).first().click());
  } finally { await quit(electronApp); }
});

test("a script asked for again while its window is still opening is not opened twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const beta = join(dir, "Beta.fountain");
  writeFileSync(beta, "INT. ROOM - DAY\n\nMaya waits.\n");
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ app }, path) => { for (let i = 0; i < 3; i++) app.emit("open-file", { preventDefault() {} } as any, path); }, beta);
    await expect.poll(() => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.getTitle() === "Beta.fountain"))).toBe(true);
    await page.waitForTimeout(500);
    expect(electronApp.windows()).toHaveLength(2);
  } finally { await quit(electronApp); }
});

test("a save that fails while closing says why, offers Save As, and the window can still close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const native = join(dir, "Kitchen.screenplay");
  const { electronApp, page } = await launch();
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
    }, native);
    await page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
    await expect.poll(() => existsSync(native)).toBe(true);
    // A read-only file in a read-only folder: the next save fails with EACCES.
    chmodSync(native, 0o444); chmodSync(dir, 0o555);
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, "Later, "));
    });
    // Save, then Cancel in the sheet about the failed save.
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.sheets = [];
      g.e2eMessageBox = (options: any) => (g.sheets.push([options.message, options.buttons]), options.buttons[0] === "Save" ? 0 : options.cancelId);
    });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).sheets[1])).toEqual([
      "Kitchen.screenplay wasn't saved because the file or its folder is locked or read-only.", ["Save As…", "Cancel"]]);
    await expect(page.locator(".toast.toast-error")).toHaveCount(0);
    expect(await windows()).toBe(1);
    // Don't Save on the next try closes the window instead of being ignored.
    await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 1; });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
  } finally {
    chmodSync(dir, 0o755); chmodSync(native, 0o644);
    // A window stuck in a close request would also stop the app from quitting.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

/** A saved Cold Open file holding one line of action. */
function writeNative(path: string, title: string, text: string): void {
  const doc = new ScreenplayDoc();
  doc.load({ titlePage: [], paragraphs: [{ id: "h", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. BUS - NIGHT" }] }, { id: "a", type: "action", runs: [{ text }] }] });
  writeFileSync(path, encodeNative(doc, title));
  doc.ydoc.destroy();
}
const typeFirst = (page: Page, text: string) => page.evaluate((text) => {
  const s = (window as any).__app.session;
  s.edit(() => s.doc.insertText(s.doc.paragraphs().at(-1).id, 0, text));
}, text);

for (const extension of ["screenplay", "fountain"]) {
  test(`Save offers Save As when the open .${extension} file was renamed in Finder, and the old name can be used again`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-moved-"));
    const path = join(dir, `Night Bus.${extension}`);
    if (extension === "fountain") writeFileSync(path, "INT. BUS - NIGHT\n\nRain.\n");
    else writeNative(path, "Night Bus", "Rain.");
    const { electronApp, page } = await launch([path]);
    const dirty = () => page.evaluate(() => (window as any).__app.session.dirty);
    try {
      await expect(page.locator(".titlebar-name")).toHaveText("Night Bus");
      renameSync(path, join(dir, `Moved.${extension}`));
      await typeFirst(page, "Later, ");
      await electronApp.evaluate(({ dialog }, path) => {
        const g = globalThis as any;
        g.e2eMessageBox = (options: any) => ((g.sheet = options), options.cancelId);
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
      }, path);
      await runCommand(page, "file.save");
      expect(await electronApp.evaluate(() => (globalThis as any).sheet)).toMatchObject({
        message: `Night Bus.${extension} wasn't saved because it was moved, renamed or deleted, or its drive isn't connected.`,
        detail: "Your edits are still open in this window. Use Save As to keep them in another file.",
        buttons: ["Save As…", "Cancel"],
      });
      expect(await dirty()).toBe(true);
      expect(existsSync(path)).toBe(false);
      await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 0; });
      await runCommand(page, "file.save");
      expect(await dirty()).toBe(false);
      expect(readFileSync(path).includes("Later, ")).toBe(true);
    } finally {
      await close(electronApp, page);
    }
  });
}

test("Save offers a copy when the open script's file on disk is half-written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-half-"));
  const path = join(dir, "Night Bus.screenplay"), copy = join(dir, "Night Bus copy.screenplay");
  writeNative(path, "Night Bus", "Rain on the windows.");
  const { electronApp, page } = await launch([path]);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Night Bus");
    const half = readFileSync(path).subarray(0, -60);
    writeFileSync(path, half);
    await typeFirst(page, "Later, ");
    await electronApp.evaluate(({ dialog }, copy) => {
      const g = globalThis as any;
      g.e2eMessageBox = (options: any) => ((g.sheet = options), 0);
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: copy })) as any;
    }, copy);
    await runCommand(page, "file.save");
    expect(await electronApp.evaluate(() => (globalThis as any).sheet.buttons[0])).toBe("Save a Copy…");
    expect(plainText(decodeNative(readFileSync(copy)).doc.paragraphs().at(-1)!.runs)).toBe("Later, Rain on the windows.");
    expect(readFileSync(path).equals(half)).toBe(true);
  } finally {
    await close(electronApp, page);
  }
});

/** Crash a window's page, let its sheet answer Reload, and read what the new page holds. Playwright can't use a crashed page again. */
async function crashAndReload(electronApp: ElectronApplication, title: string) {
  return electronApp.evaluate(async ({ BrowserWindow, dialog }, title) => {
    dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as any;
    const contents = BrowserWindow.getAllWindows().find((w) => w.getTitle().includes(title))!.webContents;
    const loaded = new Promise<void>((done) => contents.once("did-finish-load", () => done()));
    contents.forcefullyCrashRenderer();
    await loaded;
    await new Promise((done) => setTimeout(done, 2000));
    return contents.executeJavaScript(`(() => { const a = window.__app; return {
      path: a.session.path, text: a.session.doc.paragraphs().at(-1).runs.map(r => r.text).join(""),
      offered: (a.ui.modal?.props?.files ?? []).map(f => f.split("/").pop()).sort() }; })()`) as Promise<{ path: string | null; text: string; offered: string[] }>;
  }, title);
}

for (const start of ["opened in its window", "saved from the launch window", "moved to another file with Save As"]) {
  test(`after a crash, Reload brings back a script ${start}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-crash-"));
    const old = join(dir, "Old draft.screenplay"), current = join(dir, "New draft.screenplay");
    writeNative(old, "Old draft", "Old text.");
    const fromLaunch = start === "saved from the launch window";
    const { electronApp, page } = await launch(fromLaunch ? [] : [old]);
    try {
      if (!fromLaunch) await expect(page.locator(".titlebar-name")).toHaveText("Old draft");
      await typeFirst(page, "NEW WORK ");
      await electronApp.evaluate(({ dialog }, path) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any; }, current);
      const opened = start === "opened in its window";
      await runCommand(page, opened ? "file.save" : "file.saveAs");
      await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
      expect(await crashAndReload(electronApp, "draft")).toEqual({ path: opened ? old : current, text: fromLaunch ? "NEW WORK " : "NEW WORK Old text.", offered: [] });
    } finally {
      await quit(electronApp);
    }
  });
}

test("recovery copies stay with the window using them until it crashes, and Reload then offers the newest", async () => {
  const { electronApp, page, userData } = await launch();
  const autosave = join(userData, "autosave");
  const original = "0b5c43a2-5d0e-4c55-9d1f-2f6a4a3c9e11.screenplay";
  mkdirSync(autosave, { recursive: true });
  writeNative(join(autosave, original), "Lost", "Recovered text.");
  // Stands in for the 30-second backup.
  const backUp = (target: Page) => target.evaluate(async () => {
    const s = (window as any).__app.session, name = `${s.id}.screenplay`;
    const dir = await (window as any).desktop.invoke("files:autosave-dir");
    const data = await (window as any).desktop.invoke("files:read", s.recoveredFrom ?? `${dir}/0b5c43a2-5d0e-4c55-9d1f-2f6a4a3c9e11.screenplay`);
    await (window as any).desktop.invoke("files:write", `${dir}/${name}`, data.data);
    return name;
  });
  const listed = (target: Page) => target.evaluate(async () => {
    const files: string[] = await (window as any).desktop.invoke("files:list-all-autosaves");
    return files.map((file) => file.split("/").pop()!).sort();
  });
  try {
    await typeFirst(page, "Launch window. ");
    const [second] = await Promise.all([
      electronApp.waitForEvent("window"),
      page.evaluate((path) => (window as any).desktop.invoke("shell:new-window", path, "recover"), join(autosave, original)),
    ]);
    await expect(second!.locator(".titlebar-name")).toHaveAttribute("title", "Lost (recovered)");
    await typeFirst(second!, "TWO MORE HOURS. ");
    const launchCopy = await backUp(page), newer = await backUp(second!);
    expect(await listed(page)).toEqual([]);
    expect(await listed(second!)).toEqual([]);
    const after = await crashAndReload(electronApp, "Lost");
    expect(after).toMatchObject({ path: null, text: "", offered: [original, newer].sort() });
    expect(await listed(page)).toEqual([original, newer].sort());
    expect(readdirSync(autosave).sort()).toEqual([original, newer, launchCopy].sort());
  } finally {
    await quit(electronApp);
  }
});

test("autosave tries again after a folder was briefly locked", async () => {
  test.setTimeout(150_000);
  const dir = mkdtempSync(join(tmpdir(), "screenplay-retry-"));
  const path = join(dir, "Night Bus.screenplay");
  writeNative(path, "Night Bus", "Rain.");
  const { electronApp, page } = await launch([path]);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Night Bus");
    chmodSync(dir, 0o555);
    await page.evaluate(() => (window as any).__app.setSetting("file.nativeAutosave", true));
    await typeFirst(page, "Later, ");
    const failed = page.getByRole("button", { name: "Autosave failed · review" });
    await expect(failed).toBeVisible({ timeout: 45_000 });
    chmodSync(dir, 0o755);
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty), { timeout: 45_000 }).toBe(false);
    await expect(failed).toHaveCount(0);
    expect(readFileSync(path).includes("Later, ")).toBe(true);
  } finally {
    chmodSync(dir, 0o755);
    await close(electronApp, page);
  }
});

test("a window whose renderer crashed during a close request can close after it reloads", async () => {
  const { electronApp, page } = await launch();
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await page.evaluate(write);
    // The "This window stopped working" sheet answers Reload straight away.
    await electronApp.evaluate(({ dialog }) => { dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as any; });
    // Count renderer-ready calls, so the second close goes through the reloaded page, not the not-loaded-yet path.
    await electronApp.evaluate(({ ipcMain }) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const original = handlers.get("shell:renderer-ready")!;
      g.readyCalls = 0;
      handlers.set("shell:renderer-ready", (...args: unknown[]) => { const result = original(...args); g.readyCalls++; return result; });
    });
    const loaded = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const reloaded = new Promise<void>((done) => window.webContents.once("did-finish-load", () => done()));
      window.close();
      window.webContents.forcefullyCrashRenderer();
      return reloaded.then(() => true);
    });
    expect(loaded).toBe(true);
    // Playwright's page stays crashed after the reload, so ask the main process whether the new page is ready.
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).readyCalls)).toBe(1);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
  } finally {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

for (const [choice, button] of [["Save", 0], ["Don't Save", 1]] as const) {
  test(`closing with ${choice} while a backup is being written waits for it and leaves no recovery copy`, async () => {
    test.setTimeout(120_000);
    const { electronApp, page, userData } = await launch();
    const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const flag = (name: string) => electronApp.evaluate((_electron, key) => (globalThis as any)[key], name);
    const native = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Kitchen.screenplay");
    try {
      await page.evaluate(write);
      // Hold the next backup write open in the main process until the test releases it.
      await electronApp.evaluate(({ dialog, ipcMain }, path) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
        const g = globalThis as any;
        const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
        const original = handlers.get("files:write")!;
        g.backupStarted = false; g.backupDone = false;
        handlers.set("files:write", async (event: unknown, ...args: unknown[]) => {
          if (!String(args[0]).includes("/autosave/")) return original(event, ...args);
          g.backupStarted = true;
          await new Promise<void>((done) => { g.releaseBackup = done; });
          try { return await original(event, ...args); } finally { g.backupDone = true; }
        });
      }, native);
      await expect.poll(() => flag("backupStarted"), { timeout: 45_000 }).toBe(true);
      await electronApp.evaluate((_electron, answer) => { (globalThis as any).e2eMessageBox = () => answer; }, button);
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      if (choice === "Save") await expect.poll(() => existsSync(native)).toBe(true);
      await new Promise((done) => setTimeout(done, 500));
      // The window waits for the write before it removes the copy and closes.
      expect(await windows()).toBe(1);
      await electronApp.evaluate(() => (globalThis as any).releaseBackup());
      await expect.poll(windows).toBe(0);
      await expect.poll(() => flag("backupDone")).toBe(true);
      expect(readdirSync(join(userData, "autosave")).filter((name) => name.endsWith(".screenplay"))).toEqual([]);
    } finally {
      await electronApp.evaluate(() => (globalThis as any).releaseBackup?.());
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
      await electronApp.close();
    }
  });
}

for (const edit of ["typing", "Undo", "turning on Revision Mode"] as const) {
  test(`${edit} after Save is answered but before the window closes keeps the window open`, async () => {
    test.setTimeout(120_000);
    const { electronApp, page } = await launch();
    const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const flag = (name: string) => electronApp.evaluate((_electron, key) => (globalThis as any)[key], name);
    const native = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Kitchen.screenplay");
    try {
      await page.evaluate(write);
      // Hold the next backup write, so the close waits on the backup cleanup while the writer edits.
      await electronApp.evaluate(({ dialog, ipcMain }, path) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
        const g = globalThis as any;
        const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
        const original = handlers.get("files:write")!;
        g.backupStarted = false;
        handlers.set("files:write", async (event: unknown, ...args: unknown[]) => {
          if (!String(args[0]).includes("/autosave/")) return original(event, ...args);
          g.backupStarted = true;
          await new Promise<void>((done) => { g.releaseBackup = done; });
          return original(event, ...args);
        });
      }, native);
      await expect.poll(() => flag("backupStarted"), { timeout: 45_000 }).toBe(true);
      await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 0; });
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await expect.poll(() => existsSync(native)).toBe(true);
      await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
      if (edit === "typing") {
        await page.evaluate(() => (window as any).__app.editor.focus());
        await page.keyboard.press("Meta+ArrowDown");
        await page.keyboard.type(" Late");
      } else if (edit === "Undo") {
        // Undo's transactions come from the undo manager, not this window's edit origin.
        await page.evaluate(() => (window as any).__app.session.undo.undo());
      } else {
        // A production setting saves with the script under its own origin, which is neither typing nor Undo.
        await page.evaluate(() => (window as any).__app.runCommand("revisions.mode"));
      }
      await electronApp.evaluate(() => (globalThis as any).releaseBackup());
      await new Promise((done) => setTimeout(done, 1000));
      expect(await windows()).toBe(1);
      expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
      // Even once the change is saved (autosave can do it without the writer), the next close asks again, and
      // Don't Save closes it.
      await page.evaluate(() => (window as any).__app.runCommand("file.save"));
      expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
      await electronApp.evaluate(() => { const g = globalThis as any; g.asked = 0; g.e2eMessageBox = () => (g.asked++, 1); });
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await expect.poll(windows).toBe(0);
      expect(await electronApp.evaluate(() => (globalThis as any).asked)).toBe(1);
    } finally {
      await electronApp.evaluate(() => (globalThis as any).releaseBackup?.());
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
      await electronApp.close();
    }
  });
}

test("typing while the close's own Save writes keeps the window open, and the next close asks even after autosave", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const native = join(dir, "Kitchen.screenplay");
  const { electronApp, page } = await launch();
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ dialog }, path) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any; }, native);
    await page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
    await expect.poll(() => existsSync(native)).toBe(true);
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, "Later, "));
    });
    // Hold the close's own Save after it has taken the script's contents.
    await electronApp.evaluate(({ ipcMain }, path) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const original = handlers.get("files:write")!;
      g.held = false;
      handlers.set("files:write", async (event: unknown, ...args: unknown[]) => {
        if (args[0] !== path || g.held) return original(event, ...args);
        g.held = true;
        await new Promise<void>((done) => { g.releaseSave = done; });
        return original(event, ...args);
      });
      g.e2eMessageBox = () => 0;
    }, native);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).held)).toBe(true);
    await page.evaluate(() => (window as any).__app.editor.focus());
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type(" Late");
    await electronApp.evaluate(() => (globalThis as any).releaseSave());
    await page.waitForTimeout(1000);
    // The typing missed the write, so the script is still unsaved and the window stays.
    expect(await windows()).toBe(1);
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
    // Autosave (a plain Save here) saves that typing; the writer still saw the window stay open, so the next close asks.
    await page.evaluate(() => (window as any).__app.runCommand("file.save"));
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.asked = 0;
      g.e2eMessageBox = () => (g.asked++, 1);
    });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
    expect(await electronApp.evaluate(() => (globalThis as any).asked)).toBe(1);
  } finally {
    await electronApp.evaluate(() => (globalThis as any).releaseSave?.()).catch(() => undefined);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy())).catch(() => undefined);
    await electronApp.close();
  }
});

for (const next of ["succeeds", "fails"] as const) {
test(`typing while an earlier save holds the queue, after Save is answered, keeps the window open and the next close asks (its Save ${next})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const native = join(dir, "Kitchen.screenplay");
  const { electronApp, page } = await launch();
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ dialog }, path) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any; }, native);
    await page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
    await expect.poll(() => existsSync(native)).toBe(true);
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, "Later, "));
    });
    // Hold the next save of the script, so the close's Save waits in the queue behind it.
    await electronApp.evaluate(({ ipcMain }, path) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const original = handlers.get("files:write")!;
      g.held = false;
      handlers.set("files:write", async (event: unknown, ...args: unknown[]) => {
        if (args[0] === path && g.failWrites) throw new Error("EROFS: read-only file system");
        if (args[0] !== path || g.held) return original(event, ...args);
        g.held = true;
        await new Promise<void>((done) => { g.releaseSave = done; });
        return original(event, ...args);
      });
    }, native);
    await page.evaluate(() => void (window as any).__app.runCommand("file.save"));
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).held)).toBe(true);
    await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 0; });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await page.waitForTimeout(300);
    await page.evaluate(() => (window as any).__app.editor.focus());
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.type(" Late");
    await electronApp.evaluate(() => (globalThis as any).releaseSave());
    await page.waitForTimeout(1000);
    expect(await windows()).toBe(1);
    // The late typing went into that save, so nothing is unsaved, but the writer saw the window stay open: the
    // next close asks again rather than closing on its own.
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.asked = 0;
      // Cancel the sheet about a failed save.
      g.e2eMessageBox = (options: { detail?: string; buttons: string[] }) => options.buttons[0] === "Save As…" ? (g.failed = true, 1) : (g.asked++, g.detail = options.detail, 0);
    });
    if (next === "fails") {
      // The writer answers Save and the write fails: the window stays, and the close after that still asks.
      await electronApp.evaluate(() => { (globalThis as any).failWrites = true; });
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).failed)).toBe(true);
      expect(await windows()).toBe(1);
      expect(await electronApp.evaluate(() => (globalThis as any).asked)).toBe(1);
      await electronApp.evaluate(() => {
        const g = globalThis as any;
        g.failWrites = false;
        g.e2eMessageBox = (options: { detail?: string }) => (g.asked++, g.detail = options?.detail, 1);
      });
    }
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
    expect(await electronApp.evaluate(() => (globalThis as any).asked)).toBe(next === "fails" ? 2 : 1);
    // Nothing is unsaved, so the sheet doesn't say changes will be lost.
    expect(await electronApp.evaluate(() => (globalThis as any).detail)).toBe("The script changed while the window was closing. That change is already saved.");
  } finally {
    await electronApp.evaluate(() => (globalThis as any).releaseSave?.());
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});
}

test("a composition confirmed just before closing is saved by the close's Save", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const original = join(dir, "Cafe.fountain");
  writeFileSync(original, "INT. CAFE - DAY\n\nCaf\n");
  const { electronApp, page } = await launch([original]);
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Cafe");
    // Hold the editor's 40 ms composition commit, so only the close itself can commit the composed letter.
    await page.evaluate(() => {
      const real = window.setTimeout.bind(window);
      (window as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => ms === 40 ? -1 : real(fn, ms, ...rest);
      const app = (window as any).__app, id = app.session.doc.paragraphs().find((p: any) => p.type === "action").id;
      app.editor.focus();
      app.editor.setSelection({ paragraphId: id, offset: 3 }, { paragraphId: id, offset: 3 });
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "´", selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.insertText", { text: "é" });
    expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 0; });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
    expect(readFileSync(original, "utf8")).toContain("Café");
  } finally {
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

test("a recovered script keeps its title, and Save clears the recovery status", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const native = join(dir, "Kitchen.screenplay");
  const first = await launch();
  try {
    await first.page.evaluate(write);
    // The 30-second backup runs first, so the status has an old "saved" entry for Save to clear.
    await expect(first.page.locator('.save-state[data-backup="saved"]')).toBeVisible({ timeout: 45_000 });
    await first.electronApp.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
    }, native);
    await first.page.evaluate(() => {
      const s = (window as any).__app.session;
      s.name = "Night Kitchen";
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, "Earlier, "));
    });
    await first.page.locator(".save-state").click();
    await expect.poll(() => first.page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    await first.page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.toScript().paragraphs[1].id, 0, "Later, "));
    });
    await expect(first.page.locator('.save-state[data-backup="waiting"]')).toHaveText("Save changes");
  } finally {
    await close(first.electronApp, first.page);
  }
  // A backup is named by session ID; the saved file has the same header a backup would.
  copyFileSync(native, join(first.userData, "autosave", "0b5c43a2-5d0e-4c55-9d1f-2f6a4a3c9e11.screenplay"));
  const second = await launch([], first.userData);
  try {
    await second.page.getByRole("dialog", { name: "Recover Unsaved Scripts" }).getByRole("button", { name: /Night Kitchen/ }).click();
    await expect(second.page.locator(".titlebar-name")).toHaveAttribute("title", "Night Kitchen (recovered)");
  } finally {
    await close(second.electronApp, second.page);
  }
});

test("an opened script shows its proofreading marks before any edit, and keeps them while typing elsewhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const path = join(dir, "Marks.fountain");
  writeFileSync(path, "INT. ROOM - DAY\n\nNell sees the the dog.\n\nRain falls.\n");
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => (window as any).__app.togglePanel("proofread", true));
    await electronApp.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as any;
    }, path);
    await page.evaluate(() => (window as any).__app.runCommand("file.open"));
    await expect(page.locator(".titlebar-name")).toHaveText("Marks");
    await expect(page.locator(".proofread-item")).toHaveCount(1);
    await expect(page.locator(".editor-pm .proofread-mark")).toHaveText(["the the"]);
    // An edit to another paragraph finds the same thing; the mark stays.
    await page.evaluate(() => {
      const session = (window as any).__app.session;
      const last = session.script().paragraphs.at(-1).id;
      session.edit(() => session.doc.insertText(last, 0, "Cold "));
    });
    await page.waitForTimeout(800);
    await expect(page.locator(".editor-pm .proofread-mark")).toHaveText(["the the"]);
  } finally {
    await close(electronApp, page);
  }
});

test("typing goes on in the script after a click on Save, a sidebar button or the Write tab", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Typed.screenplay");
  const { electronApp, page } = await launch();
  try {
    const heading = page.locator(".editor-p").first();
    await heading.click();
    await page.keyboard.type("INT. A");
    await electronApp.evaluate(({ dialog }) => { dialog.showSaveDialog = (async () => ({ canceled: true })) as any; });
    await page.locator(".save-state").click();
    await page.keyboard.type("B");
    await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any; }, path);
    await page.locator(".save-state").click();
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.path)).toBe(path);
    await page.keyboard.type("C");
    for (const [name, letters] of [["Toggle left sidebar", "DE"], ["Toggle right sidebar", "FG"]] as const) {
      for (const letter of letters) {
        await page.getByRole("button", { name }).click();
        await page.keyboard.type(letter);
      }
    }
    await page.getByRole("navigation", { name: "Writing workspace" }).getByRole("button", { name: "Write" }).click();
    await page.keyboard.type("H");
    await expect(heading).toHaveText("INT. ABCDEFGH");
  } finally { await close(electronApp, page); }
});

test("New gives a blank page over an untouched template, in the same window", async () => {
  const { electronApp, page } = await launch();
  try {
    const run = (id: string) => page.evaluate((command) => (window as any).__app.runCommand(command), id);
    await run("template.new");
    await page.getByRole("button", { name: /^One-hour TV drama/ }).click();
    await expect(page.locator(".editor-p").first()).toHaveText("TEASER");
    await run("file.new");
    await expect(page.locator(".editor-p")).toHaveCount(1);
    expect(await page.evaluate(() => (window as any).__app.session.script().fdx)).toBeUndefined();
    await page.keyboard.type("INT. ROOM");
    await expect(page.locator(".editor-p")).toHaveText("INT. ROOM");
    expect(electronApp.windows()).toHaveLength(1);
  } finally { await close(electronApp, page); }
});

test("New with a dialog open keeps the words typed in the dialog, and opens its own window", async () => {
  const { electronApp, page } = await launch();
  try {
    const run = (id: string) => page.evaluate((command) => (window as any).__app.runCommand(command), id);
    await run("template.new");
    await page.getByRole("button", { name: /^One-hour TV drama/ }).click();
    await run("title-page.edit");
    await page.getByRole("dialog").getByRole("textbox", { name: "Title", exact: true }).fill("Night Kitchen");
    const [second] = await Promise.all([electronApp.waitForEvent("window"), run("file.new")]);
    await expect(second!.locator(".editor-p")).toHaveCount(1);
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify((window as any).__app.session.script().titlePage))).toContain("Night Kitchen");
    await expect(page.locator(".editor-p").first()).toHaveText("TEASER");
  } finally { await quit(electronApp); }
});

test("opening a file with a dialog open keeps the words typed in the dialog, and gives the file its own window", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Harbor.fountain");
  writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n");
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(() => (window as any).__app.runCommand("title-page.edit"));
    await page.getByRole("dialog").getByRole("textbox", { name: "Title", exact: true }).fill("Night Kitchen");
    const [second] = await Promise.all([electronApp.waitForEvent("window"),
      electronApp.evaluate(({ app }, file) => { app.emit("open-file", { preventDefault() {} } as any, file); }, path)]);
    await expect(second!.locator(".titlebar-name")).toHaveText("Harbor");
    await expect(page.getByRole("dialog").getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Night Kitchen");
    await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
    expect(await page.evaluate(() => JSON.stringify((window as any).__app.session.script().titlePage))).toContain("Night Kitchen");
  } finally { await quit(electronApp); }
});

test("a script opened at launch or into a second window has the caret ready", async () => {
  const folder = mkdtempSync(join(tmpdir(), "screenplay-file-")), one = join(folder, "Harbor.fountain"), two = join(folder, "Kitchen.fountain");
  for (const path of [one, two]) writeFileSync(path, "INT. ROOM - DAY\n\nMaya waits.\n");
  const { electronApp, page } = await launch([one]);
  const typesFirst = async (window: typeof page) => {
    await expect(window.locator(".editor-p").first()).toHaveText("INT. ROOM - DAY");
    await expect(window.locator(".editor-pm")).toBeFocused();
    await window.keyboard.type("q");
    await expect(window.locator(".editor-p").first()).toHaveText("QINT. ROOM - DAY");
  };
  try {
    await typesFirst(page);
    await electronApp.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as any; }, two);
    const [second] = await Promise.all([electronApp.waitForEvent("window"), page.evaluate(() => (window as any).__app.runCommand("file.open"))]);
    await expect(second!.locator(".titlebar-name")).toHaveText("Kitchen");
    await typesFirst(second!);
  } finally { await quit(electronApp); }
});

test("cancelling an import closes the window it opened, and never one the writer had", async () => {
  test.setTimeout(90_000);
  const broken = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Broken.highland");
  writeFileSync(broken, "not a project");
  const { electronApp, page } = await launch();
  const pick = async () => {
    await electronApp.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as any; }, broken);
    await page.evaluate(() => (window as any).__app.runCommand("file.importEditor"));
  };
  try {
    // On the blank page the app starts with, Cancel only closes the dialog.
    await pick();
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText("damaged");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(electronApp.windows()).toHaveLength(1);
    await page.evaluate(write);
    for (const dismiss of [(p: typeof page) => p.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click(), (p: typeof page) => p.keyboard.press("Escape")]) {
      const [second] = await Promise.all([electronApp.waitForEvent("window"), pick()]);
      await expect(second!.getByRole("dialog").getByRole("alert")).toContainText("damaged");
      await dismiss(second!).catch(() => undefined);
      await expect.poll(() => electronApp.windows().length).toBe(1);
      await expect(page.locator(".ProseMirror")).toContainText("Maya stands at the sink.");
    }
  } finally { await quit(electronApp); }
});

test("a blank script's sidebar lists recent scripts under their own heading, and the tabs come back with writing", async () => {
  test.setTimeout(120_000);
  const script = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Chosen.fountain");
  writeFileSync(script, "INT. ROOM - DAY\n\nMaya waits.\n");
  const first = await launch();
  const tabs = (page: import("@playwright/test").Page) => page.getByRole("tablist", { name: "left panels" });
  const recent = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Recent scripts" });
  try {
    // Nothing opened yet: only the buttons, with no heading over an empty list.
    await expect(first.page.locator(".start-actions")).toBeVisible();
    await expect(recent(first.page)).toHaveCount(0);
    await expect(tabs(first.page)).toHaveCount(0);
    await first.electronApp.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as any;
    }, script);
    await first.page.evaluate(() => (window as any).__app.runCommand("file.open"));
    await expect(first.page.locator(".titlebar-name")).toHaveText("Chosen");
    await expect(tabs(first.page).getByRole("tab")).toHaveText(["Scenes", "Characters"]);
  } finally { await close(first.electronApp, first.page); }

  const { electronApp, page } = await launch([], first.userData);
  try {
    await page.evaluate(() => (window as any).__app.runCommand("file.new"));
    await expect(recent(page).getByRole("button")).toContainText(["Chosen"]);
    await expect(tabs(page)).toHaveCount(0);
    // View > Left Sidebar > Characters still opens that panel, tabs and all.
    await page.evaluate(() => (window as any).__app.togglePanel("characters", true));
    await tabs(page).getByRole("tab", { name: "Scenes" }).click();
    await expect(recent(page)).toBeVisible();
    await page.locator(".editor-pm").click();
    await page.keyboard.type("int. kitchen - day");
    await expect(tabs(page).getByRole("tab")).toHaveText(["Scenes", "Characters"]);
    await expect(recent(page)).toHaveCount(0);
  } finally { await close(electronApp, page); }
});

test("Open Recent reaches a chosen script after a restart, and a page cannot add a file it was never given", async () => {
  // Two launches of the app in one test: on a loaded Mac they alone can pass the default minute.
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const userData = mkdtempSync(join(tmpdir(), "screenplay-e2e-"));
  const script = join(dir, "Chosen.fountain");
  const secret = join(dir, "Private.fountain");
  writeFileSync(script, "INT. ROOM - DAY\n\nMaya waits.\n");
  writeFileSync(secret, "INT. VAULT - NIGHT\n\nNot for the page.\n");
  const start = async () => {
    const electronApp = await electron.launch({
      args: [join(import.meta.dirname, ".."), `--user-data-dir=${userData}`],
      env: { ...process.env, SCREENPLAY_E2E: "1" },
    });
    const page = await electronApp.firstWindow();
    await page.waitForSelector(".shell");
    return { electronApp, page };
  };
  const invoke = (page: import("@playwright/test").Page, channel: string, ...args: unknown[]) =>
    page.evaluate(([c, a]) => (window as any).desktop.invoke(c, ...(a as unknown[])).then((value: unknown) => ({ value }), (error: Error) => ({ error: String(error.message ?? error) })), [channel, args] as const);

  let run = await start();
  try {
    await run.electronApp.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as any;
    }, script);
    await run.page.evaluate(() => (window as any).__app.runCommand("file.open"));
    await expect(run.page.locator(".titlebar-name")).toHaveText("Chosen");
    expect((await invoke(run.page, "files:add-recent", secret)).error).toMatch(/not opened through the app/);
    expect((await invoke(run.page, "files:recent")).value).toEqual([script]);
  } finally {
    await close(run.electronApp, run.page);
  }

  run = await start();
  try {
    expect((await invoke(run.page, "files:recent")).value).toEqual([script]);
    expect((await invoke(run.page, "files:read", secret)).error).toMatch(/not opened through the app/);
    const opened = await invoke(run.page, "files:read", script);
    expect((opened.value as { name: string }).name).toBe("Chosen.fountain");
  } finally {
    await close(run.electronApp, run.page);
  }
});

test("external edits are protected: Save does not overwrite them and Save Copy keeps both versions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
  const original = join(dir, "Shared.fountain");
  const copy = join(dir, "My version.fountain");
  writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
  const { electronApp, page } = await launch([original]);
  await expect(page.locator(".titlebar-name")).toHaveText("Shared");
  await page.evaluate(() => {
    const s = (window as any).__app.session;
    s.edit(() => {
      const p = s.doc.paragraphs().find((p: any) => p.type === "action");
      s.doc.insertText(p.id, 0, "Writer's change. ");
    });
  });
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
  // Simulate a second editor (or cloud-synced replacement) changing the on-disk bytes.
  writeFileSync(original, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
  await electronApp.evaluate(() => {
    (globalThis as any).conflictPrompts = 0;
    (globalThis as any).e2eMessageBox = () => { (globalThis as any).conflictPrompts++; return 2; };
  });
  await page.evaluate(() => (window as any).__app.runCommand("file.save"));
  expect(readFileSync(original, "utf8")).toContain("External revision.");
  expect(readFileSync(original, "utf8")).not.toContain("Writer's change.");
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(true);
  expect(await electronApp.evaluate(() => (globalThis as any).conflictPrompts)).toBe(1);
  await electronApp.evaluate(({ dialog }, path) => {
    (globalThis as any).e2eMessageBox = () => 0;
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
  }, copy);
  await page.evaluate(() => (window as any).__app.runCommand("file.save"));
  await expect.poll(() => existsSync(copy)).toBe(true);
  expect(readFileSync(copy, "utf8")).toContain("Writer's change.");
  expect(readFileSync(original, "utf8")).toContain("External revision.");
  await close(electronApp, page);
});

for (const flow of ["Revert to Saved", "Reload disk version"] as const) {
  test(`${flow} leaves alone a script the writer moved to while the file was read`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
    const original = join(dir, "Shared.fountain");
    writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
    const { electronApp, page } = await launch([original]);
    try {
      await expect(page.locator(".titlebar-name")).toHaveText("Shared");
      await page.evaluate(() => {
        const s = (window as any).__app.session;
        s.edit(() => s.doc.insertText(s.doc.paragraphs().find((p: any) => p.type === "action").id, 0, "Writer's change. "));
      });
      if (flow === "Reload disk version") writeFileSync(original, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
      // Hold the read of the script, and answer the sheets: Revert, or Reload disk version and then confirm it.
      await electronApp.evaluate(({ ipcMain }, path) => {
        const g = globalThis as any;
        const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
        const original = handlers.get("files:read")!;
        g.readStarted = false;
        handlers.set("files:read", async (event: unknown, ...args: unknown[]) => {
          if (args[0] !== path) return original(event, ...args);
          g.readStarted = true;
          await new Promise<void>((done) => { g.releaseRead = done; });
          return original(event, ...args);
        });
        g.e2eMessageBox = (options: { buttons?: string[] }) => options.buttons?.[0] === "Keep My Draft" ? 1 : options.buttons?.[0] === "Revert" ? 0 : 1;
      }, original);
      await page.evaluate((command) => void (window as any).__app.runCommand(command), flow === "Revert to Saved" ? "file.revert" : "file.save");
      await expect.poll(() => electronApp.evaluate(() => (globalThis as any).readStarted)).toBe(true);
      // The writer moves to a new script before the read finishes.
      const moved = await page.evaluate(() => {
        const app = (window as any).__app;
        app.setSession(app.session.constructor.untitled());
        return app.session.id;
      });
      await electronApp.evaluate(() => (globalThis as any).releaseRead());
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => (window as any).__app.session.id)).toBe(moved);
    } finally {
      await electronApp.evaluate(() => (globalThis as any).releaseRead?.());
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
      await electronApp.close();
    }
  });
}

test("a Revert still reading the file when the window starts closing leaves the draft the close saves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
  const original = join(dir, "Shared.fountain");
  writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
  const { electronApp, page } = await launch([original]);
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Shared");
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.paragraphs().find((p: any) => p.type === "action").id, 0, "Writer's change. "));
    });
    // Hold Revert's read of the script, answer Revert at once, and hold the close's "Save changes?" sheet.
    await electronApp.evaluate(({ ipcMain }, path) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const read = handlers.get("files:read")!;
      g.readStarted = false; g.askUp = false;
      handlers.set("files:read", async (event: unknown, ...args: unknown[]) => {
        if (args[0] !== path || g.readStarted) return read(event, ...args);
        g.readStarted = true;
        await new Promise<void>((done) => { g.releaseRead = done; });
        return read(event, ...args);
      });
      handlers.set("shell:message-box", async (_event: unknown, options: { message: string; buttons?: string[]; cancelId?: number }) => {
        if (options.buttons?.[0] === "Revert") return { response: 0, checkboxChecked: false };
        if (!options.message.startsWith("Save changes")) return { response: options.cancelId ?? 0, checkboxChecked: false };
        g.askUp = true;
        await new Promise<void>((done) => { g.answerAsk = done; });
        return { response: 0, checkboxChecked: false };
      });
    }, original);
    await page.evaluate(() => void (window as any).__app.runCommand("file.revert"));
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).readStarted)).toBe(true);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).askUp)).toBe(true);
    // The read finishes while the writer is deciding, then the writer chooses Save.
    await electronApp.evaluate(() => (globalThis as any).releaseRead());
    await page.waitForTimeout(500);
    await electronApp.evaluate(() => (globalThis as any).answerAsk());
    await expect.poll(windows).toBe(0);
    expect(readFileSync(original, "utf8")).toContain("Writer's change. Original text.");
  } finally {
    await electronApp.evaluate(() => { const g = globalThis as any; g.releaseRead?.(); g.answerAsk?.(); });
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

test("Save As while Reload disk version reads the old file keeps the draft at its new path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
  const original = join(dir, "Original.fountain"), moved = join(dir, "New.screenplay");
  writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
  const { electronApp, page } = await launch([original]);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Original");
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.paragraphs().find((p: any) => p.type === "action").id, 0, "Writer's change. "));
      // As if this script had been saved natively before, so Save As writes nothing new into the document.
      s.historyId = crypto.randomUUID();
    });
    writeFileSync(original, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
    // Save, choose Reload disk version and confirm it; hold the reload's read of the old file.
    await electronApp.evaluate(({ dialog, ipcMain }, [path, target]) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const read = handlers.get("files:read")!;
      g.readStarted = false;
      handlers.set("files:read", async (event: unknown, ...args: unknown[]) => {
        if (args[0] !== path || g.readStarted) return read(event, ...args);
        g.readStarted = true;
        await new Promise<void>((done) => { g.releaseRead = done; });
        return read(event, ...args);
      });
      g.e2eMessageBox = (options: { buttons?: string[] }) =>
        options.buttons?.[0] === "Save a Copy…" || options.buttons?.[0] === "Keep My Draft" ? 1 : 0;
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as any;
    }, [original, moved]);
    await page.evaluate(() => void (window as any).__app.runCommand("file.save"));
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).readStarted)).toBe(true);
    // While the old file is read, the writer saves the draft somewhere else.
    await page.evaluate(() => (window as any).__app.runCommand("file.saveAs"));
    await expect.poll(() => existsSync(moved)).toBe(true);
    await electronApp.evaluate(() => (globalThis as any).releaseRead());
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as any).__app.session.path)).toBe(moved);
    const text = await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")).join("\n"));
    expect(text).toContain("Writer's change.");
    expect(text).not.toContain("External revision.");
  } finally {
    await electronApp.evaluate(() => (globalThis as any).releaseRead?.());
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

for (const change of ["typing", "turning on Revision Mode"] as const) {
test(`${change} while Reload disk version reads the file during a close keeps the draft and the window`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
  const original = join(dir, "Shared.fountain");
  writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
  const { electronApp, page } = await launch([original]);
  const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Shared");
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.paragraphs().find((p: any) => p.type === "action").id, 0, "Writer's change. "));
    });
    writeFileSync(original, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
    // Close, answer Save, then Reload disk version in the conflict sheet and confirm it; hold the reload's read.
    await electronApp.evaluate(({ ipcMain }, path) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      const read = handlers.get("files:read")!;
      g.readStarted = false;
      handlers.set("files:read", async (event: unknown, ...args: unknown[]) => {
        if (args[0] !== path || g.readStarted) return read(event, ...args);
        g.readStarted = true;
        await new Promise<void>((done) => { g.releaseRead = done; });
        return read(event, ...args);
      });
      g.e2eMessageBox = (options: { buttons?: string[] }) =>
        options.buttons?.[0] === "Save a Copy…" || options.buttons?.[0] === "Keep My Draft" ? 1 : 0;
    }, original);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).readStarted)).toBe(true);
    if (change === "typing") {
      await page.evaluate(() => (window as any).__app.editor.focus());
      await page.keyboard.press("Meta+ArrowDown");
      await page.keyboard.type(" Late");
    } else {
      // A production setting: it saves with the script, but is not typing and Undo leaves it alone.
      await page.evaluate(() => (window as any).__app.runCommand("revisions.mode"));
    }
    await electronApp.evaluate(() => (globalThis as any).releaseRead());
    await new Promise((done) => setTimeout(done, 1000));
    expect(await windows()).toBe(1);
    const text = await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.runs.map((r: any) => r.text).join("")).join("\n"));
    expect(text).toContain("Writer's change.");
    if (change === "typing") expect(text).toContain("Late");
    else await expect(page.locator(".revisions-status")).toContainText("Rev.");
    // Without typing, the same answers reload the disk version, and that is what closes.
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await expect.poll(windows).toBe(0);
    expect(readFileSync(original, "utf8")).toContain("External revision.");
  } finally {
    await electronApp.evaluate(() => (globalThis as any).releaseRead?.());
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});
}

test("a read-only script closes at once, with or without a co-writer's unsaved changes", async () => {
  for (const changed of [false, true]) {
    const { electronApp, page } = await launch();
    const windows = () => electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    try {
      await page.evaluate((changed) => {
        const s = (window as any).__app.session;
        if (changed) s.doc.ydoc.transact(() => s.doc.insertText(s.doc.paragraphs()[0].id, 0, "INT. HALL - DAY"), "peer");
        s.setReadOnly(true);
      }, changed);
      await electronApp.evaluate(() => { (globalThis as any).e2eMessageBox = () => 1; });
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await expect.poll(windows).toBe(0);
    } finally {
      await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
      await electronApp.close();
    }
  }
});

test("moving to another script while the conflict sheet is up asks nothing more", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-conflict-"));
  const original = join(dir, "Shared.fountain");
  writeFileSync(original, "INT. ROOM - DAY\n\nOriginal text.\n");
  const { electronApp, page } = await launch([original]);
  try {
    await expect(page.locator(".titlebar-name")).toHaveText("Shared");
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      s.edit(() => s.doc.insertText(s.doc.paragraphs().find((p: any) => p.type === "action").id, 0, "Writer's change. "));
    });
    writeFileSync(original, "EXT. ROAD - NIGHT\n\nExternal revision.\n");
    // Hold the conflict sheet until the test answers it with Reload disk version; count any later sheet.
    await electronApp.evaluate(({ ipcMain }) => {
      const g = globalThis as any;
      const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
      g.sheetUp = false; g.laterSheets = 0;
      handlers.set("shell:message-box", async (_event: unknown, options: { buttons?: string[] }) => {
        if (options.buttons?.[0] !== "Save a Copy…") { g.laterSheets++; return { response: 1, checkboxChecked: false }; }
        g.sheetUp = true;
        await new Promise<void>((done) => { g.answerSheet = done; });
        return { response: 1, checkboxChecked: false };
      });
    });
    await page.evaluate(() => void (window as any).__app.runCommand("file.save"));
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).sheetUp)).toBe(true);
    const moved = await page.evaluate(() => {
      const app = (window as any).__app;
      app.setSession(app.session.constructor.untitled());
      return app.session.id;
    });
    await electronApp.evaluate(() => (globalThis as any).answerSheet());
    await page.waitForTimeout(500);
    expect(await electronApp.evaluate(() => (globalThis as any).laterSheets)).toBe(0);
    expect(await page.evaluate(() => (window as any).__app.session.id)).toBe(moved);
  } finally {
    await electronApp.evaluate(() => (globalThis as any).answerSheet?.());
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()));
    await electronApp.close();
  }
});

test("the scene number lock survives FDX export and reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-lock-"));
  const { electronApp, page } = await launch();
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.load({ titlePage: [], paragraphs: [
      { id: "h1", type: "sceneHeading", sceneNumber: "1", runs: [{ text: "INT. KITCHEN - NIGHT" }] },
      { id: "h2", type: "sceneHeading", sceneNumber: "2", runs: [{ text: "EXT. YARD - DAY" }] },
    ] }));
    app.session.undo.clear();
  });
  await page.evaluate(() => (window as any).__app.runCommand("revisions.lockScenes"));

  const fdx = join(dir, "Locked.fdx");
  await electronApp.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as any;
  }, fdx);
  await page.evaluate(() => (window as any).__app.runCommand("file.exportFdx"));
  await expect.poll(() => existsSync(fdx)).toBe(true);
  const xml = readFileSync(fdx, "utf8");
  expect(xml).toContain('ColdOpenSceneNumbersLocked="Yes"');
  expect(xml).toContain("ColdOpenLockedScenes=\"[[&quot;h1&quot;,&quot;1&quot;]");
  await electronApp.close();

  // Reopened, the draft is still locked: Remove Scene Numbers refuses.
  const second = await launch([fdx]);
  await expect(second.page.locator(".titlebar-name")).toHaveText("Locked");
  await second.page.evaluate(() => (window as any).__app.runCommand("structure.removeSceneNumbers"));
  await expect(second.page.locator(".toast", { hasText: "Scene numbers are locked. Unlock them first." })).toHaveCount(1);
  await second.electronApp.close();
});

test("wrong-shaped values in the shared document do not blank the editor or stop Save and Export", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(write);
    // What a co-writer with the write key, or a sent .screenplay file, can put in the synced metadata.
    await page.evaluate(() => {
      const doc = (window as any).__app.session.doc;
      doc.ydoc.transact(() => {
        doc.meta.set("fdx", { rootAttrs: [], contentAttrs: [], before: 7, after: [{ name: "a b=\"x\"><Evil/", attrs: [], children: [] }] });
        doc.meta.set("revisions", { sets: 5 });
        doc.meta.set("pageLocks", { pages: "x" });
        doc.meta.set("titlePage", "not a list");
        doc.meta.set("sceneNumbersLocked", { yes: 1 });
      }, "a co-writer");
    });
    // The editor still shows the script and still takes typing.
    await expect(page.locator(".ProseMirror")).toContainText("Maya stands at the sink.");
    await page.evaluate(() => {
      const s = (window as any).__app.session;
      const last = s.doc.toScript().paragraphs.at(-1).id;
      s.edit(() => s.doc.insertText(last, 0, "Later, "));
    });
    await expect(page.locator(".ProseMirror")).toContainText("Later, Maya stands at the sink.");

    for (const [command, name, expected] of [
      ["file.saveAs", "Kitchen.screenplay", null], ["file.exportFdx", "Kitchen.fdx", "Later, Maya stands at the sink."],
      ["file.exportFountain", "Kitchen.fountain", "Later, Maya stands at the sink."],
    ] as const) {
      const path = join(dir, name);
      await electronApp.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as any;
      }, path);
      await page.evaluate((id) => (window as any).__app.runCommand(id), command);
      await expect.poll(() => existsSync(path), { message: name }).toBe(true);
      if (expected) expect(readFileSync(path, "utf8")).toContain(expected);
    }
    expect(readFileSync(join(dir, "Kitchen.fdx"), "utf8")).not.toContain("Evil");
    await expect(page.locator(".toast.toast-error")).toHaveCount(0);
  } finally {
    await close(electronApp, page);
  }
});

test("keys pressed while a launch file opens stay out of it and don't send it to another window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const script = join(dir, "Lantern.fountain");
  writeFileSync(script, "INT. LANTERN ROOM - NIGHT\n\nA lantern flickers beside the door.\n");
  const userData = mkdtempSync(join(tmpdir(), "screenplay-e2e-"));
  const electronApp = await electron.launch({
    args: [join(import.meta.dirname, ".."), `--user-data-dir=${userData}`, script],
    env: { ...process.env, SCREENPLAY_E2E: "1" },
  });
  // Hold the file read until the test has typed, as a cold disk or a long script would. ipcMain keeps handlers in
  // an internal map. The page is reloaded once the hold is in place, so the launch read always goes through it.
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers as Map<string, (...args: unknown[]) => unknown>;
    const read = handlers.get("files:read")!;
    const g = globalThis as any;
    g.heldReads = 0;
    g.released = new Promise<void>((done) => { g.releaseRead = done; });
    handlers.set("files:read", async (...args: unknown[]) => { g.heldReads++; await g.released; return read(...args); });
  });
  const page = await electronApp.firstWindow();
  await page.reload();
  await expect.poll(() => electronApp.evaluate(() => (globalThis as any).heldReads)).toBeGreaterThan(0);
  await page.locator(".editor-pm").click();
  await page.keyboard.insertText("stray keys");
  await expect.soft(page.locator(".editor-banner", { hasText: "Opening Lantern.fountain…" })).toBeVisible();
  await electronApp.evaluate(() => (globalThis as any).releaseRead());
  await expect(page.locator(".editor-pm")).toContainText("A lantern flickers beside the door.");
  await expect(page.locator(".titlebar-name")).toHaveText("Lantern");
  expect((await page.locator(".editor-pm").innerText()).toLowerCase()).not.toContain("stray keys");
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
  expect(electronApp.windows()).toHaveLength(1);
  await close(electronApp, page);
});

test("a failed open leaves no empty Untitled window or tab and keeps the error visible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-file-"));
  const broken = join(dir, "broken.fdx");
  writeFileSync(broken, "<FinalDraft><Content><Paragraph>unclosed");
  const { electronApp, page } = await launch();
  try {
    await page.evaluate(write);
    await electronApp.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as any;
    }, broken);

    // File > Open while another script is open: no empty tab or window is created, and the writer's window shows the error.
    await page.evaluate(() => (window as any).__app.runCommand("file.open"));
    await expect(page.locator(".toast.toast-error", { hasText: "Couldn't open broken.fdx:" })).toHaveCount(1);
    expect(electronApp.windows()).toHaveLength(1);
    await expect(page.locator(".ProseMirror")).toContainText("Maya stands at the sink.");

    // Dismiss the first toast, then open the damaged file directly in a new ?open= tab (as Project Search or a direct tab open does).
    await page.locator(".toast-close").click();
    await expect(page.locator(".toast.toast-error")).toHaveCount(0);
    await page.evaluate((path) => (window as any).desktop.invoke("shell:new-tab", path), broken);
    await expect(page.locator(".toast.toast-error", {
      hasText: "Couldn't open broken.fdx. It may be damaged, or not a script Cold Open can read.",
    })).toHaveCount(1);
    await expect.poll(() => electronApp.windows().length).toBe(1);
    await expect(page.locator(".ProseMirror")).toContainText("Maya stands at the sink.");

    // A window holding the writer's work refuses to close even if shell:open-failed is called on it.
    expect(await page.evaluate(() => (window as any).desktop.invoke("shell:open-failed", "fabricated warning"))).toBe(false);
    expect(electronApp.windows()).toHaveLength(1);

    // When the damaged file is the only window (for example, Finder open-file with no windows open), the blank window
    // closes and the error is shown in a dialog instead of leaving an Untitled window behind.
    await electronApp.evaluate(() => {
      const g = globalThis as any;
      g.openErrors = [];
      g.e2eMessageBox = (options: any) => { g.openErrors.push(options.message); return 0; };
    });
    await page.evaluate(() => { (window as any).__app.session.dirty = false; });
    await page.evaluate(() => (window as any).desktop.invoke("shell:close-allowed"));
    await expect.poll(() => electronApp.windows().length).toBe(0);
    await electronApp.evaluate(({ app }, path) => {
      app.emit("open-file", { preventDefault() {} } as any, path);
    }, broken);
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).openErrors)).toEqual([
      "Couldn't open broken.fdx. It may be damaged, or not a script Cold Open can read.",
    ]);
    await expect.poll(() => electronApp.windows().length).toBe(0);

    // Opening two damaged files when no windows are open reports both errors and leaves no blank windows behind.
    const brokenTwo = join(dir, "broken2.fdx");
    writeFileSync(brokenTwo, "<FinalDraft><Content><Paragraph>also unclosed");
    await electronApp.evaluate(({ dialog, Menu }, paths: string[]) => {
      (globalThis as any).openErrors = [];
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as any;
      const fileMenu = Menu.getApplicationMenu()?.items.find((item) => item.label === "File");
      const openItem = fileMenu?.submenu?.items.find((item) => item.label === "Open…");
      openItem?.click(undefined as any, undefined as any, {} as any);
    }, [broken, brokenTwo]);
    await expect.poll(() => electronApp.evaluate(() => (globalThis as any).openErrors.length)).toBe(2);
    const both = await electronApp.evaluate(() => (globalThis as any).openErrors as string[]);
    expect(both.some((m) => m === "Couldn't open broken.fdx. It may be damaged, or not a script Cold Open can read.")).toBe(true);
    expect(both.some((m) => m === "Couldn't open broken2.fdx. It may be damaged, or not a script Cold Open can read.")).toBe(true);
    await expect.poll(() => electronApp.windows().length).toBe(0);
  } finally {
    await electronApp.close();
  }
});

test("an older Windows text file opens with its accents, says so, and saves what is on the page with its comments", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "screenplay-file-")), "Cafe.txt");
  writeFileSync(path, Buffer.from("INT. CAF\xc9 - DAY\n\n/* fix */ Jos\xe9 waits. It\x92s \x93fine\x94. /*\n\nINT. CUT - DAY\n*/\n\nHe sits.\n", "latin1"));
  const { electronApp, page } = await launch([path]);
  try {
    await expect(page.locator(".toast", { hasText: "Opened as Windows text. Check accents and quotes. Saving changes the file to UTF-8." })).toBeVisible();
    const lines = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs().map((p: any) => `${p.type}: ${p.runs.map((r: any) => r.text).join("")}`));
    expect(await lines()).toEqual(["sceneHeading: INT. CAFÉ - DAY", "note:  fix ", "action: José waits. It’s “fine”.", "note: \nINT. CUT - DAY", "action: He sits."]);
    await page.evaluate(() => {
      const app = (window as any).__app, { session } = app, last = session.doc.paragraphs().at(-1);
      session.edit(() => session.doc.insertText(last.id, 0, "Then "));
      return app.runCommand("file.save");
    });
    await expect.poll(() => readFileSync(path, "utf8")).toBe(
      "INT. CAFÉ - DAY\n\n/*\n fix \n*/\n\nJosé waits. It’s “fine”.\n\n/*\n\nINT. CUT - DAY\n*/\n\nThen He sits.\n");
  } finally {
    await close(electronApp, page);
  }
});

test("after Revert to Saved, the script's own new recovery copy is not offered as a lost draft", async () => {
  const { electronApp, page } = await launch();
  const file = join(mkdtempSync(join(tmpdir(), "revert-recovery-")), "Ferry.fountain");
  writeFileSync(file, "INT. FERRY - DAY\n\nRain.\n");
  try {
    await electronApp.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as unknown as typeof dialog.showOpenDialog; }, file);
    await runCommand(page, "file.open");
    await expect(page.locator(".editor-pm")).toContainText("FERRY");
    const id = () => page.evaluate(() => (window as any).__app.session.id as string);
    const first = await id();
    await page.evaluate(() => { const { session } = (window as any).__app; session.edit(() => session.doc.insertText(session.doc.paragraphs()[1].id, 0, "Wet. ")); });
    await electronApp.evaluate(() => { (globalThis as { e2eMessageBox?: unknown }).e2eMessageBox = (options: { buttons?: string[] }) => Math.max(0, options.buttons?.indexOf("Revert") ?? 0); });
    await runCommand(page, "file.revert");
    await expect.poll(id).not.toBe(first);
    const listed = await page.evaluate(async () => {
      const { desktop, __app: { session } } = window as any;
      await new Promise((resolve) => setTimeout(resolve, 300));
      const copy = `${await desktop.invoke("files:autosave-dir")}/${session.id}.screenplay`;
      await desktop.invoke("files:write", copy, new Uint8Array([1]));
      return desktop.invoke("files:list-all-autosaves");
    });
    expect(listed).toEqual([]);
  } finally { await close(electronApp, page); }
});
