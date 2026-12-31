// The script editor, driven through the built app with its window hidden. Typing goes through the real
// keyboard path; clipboard tests use synthetic clipboard events so the system clipboard is never touched.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";

import { launch } from "./helpers.ts";
import { measureTyping } from "./typing.ts";

type Row = [string, string];

async function rows(page: Page): Promise<Row[]> {
  return page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => [p.type, p.runs.map((r: any) => r.text).join("")]));
}

async function ids(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.id));
}

/** Replace the document with Fountain-like rows, as a fresh undo history. */
async function load(page: Page, paragraphs: Row[], extra: Record<number, object> = {}): Promise<string[]> {
  return page.evaluate(({ paragraphs, extra }) => {
    const app = (window as any).__app;
    const list = paragraphs.map(([type, text], i) => ({ id: `p${i}-${Math.random().toString(36).slice(2)}`, type, runs: text ? [{ text }] : [], ...(extra[i] ?? {}) }));
    app.session.doc.load({ titlePage: [], paragraphs: list });
    app.session.undo.clear();
    return list.map((p) => p.id);
  }, { paragraphs, extra });
}

async function select(page: Page, anchor: [string, number], head: [string, number] = anchor): Promise<void> {
  await page.evaluate(({ anchor, head }) => {
    const editor = (window as any).__app.editor;
    editor.focus();
    editor.setSelection({ paragraphId: anchor[0], offset: anchor[1] }, { paragraphId: head[0], offset: head[1] });
  }, { anchor, head });
}

async function selection(page: Page): Promise<{ anchor: { paragraphId: string; offset: number }; head: { paragraphId: string; offset: number } }> {
  return page.evaluate(() => (window as any).__app.editor.getSelection());
}

async function waitForSkippedText(page: Page) {
  await page.waitForFunction(() => {
    const first = document.querySelector(".editor-group .editor-p");
    return first && !first.checkVisibility({ contentVisibilityAuto: true }) && !document.querySelector(".editor-group:not(.editor-measured)");
  });
}

async function command(page: Page, id: string): Promise<void> {
  await page.evaluate((commandId) => (window as any).__app.runCommand(commandId), id);
}

/**
 * Quit without the unsaved-changes sheet. The sheet attaches to the hidden window and shows it, so an
 * edited document must never be closed normally. Destroying the windows skips their close handlers, and
 * this runs even when the test failed.
 */
async function quit(electronApp: ElectronApplication | undefined): Promise<void> {
  if (!electronApp) return;
  await electronApp.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  }).catch(() => undefined);
  await electronApp.close();
}

async function anyWindowVisible(electronApp: ElectronApplication): Promise<boolean> {
  return electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
}

let electronApp: ElectronApplication | undefined;
let page: Page;
let errors: string[];

test.beforeEach(async () => {
  electronApp = undefined;
  ({ electronApp, page } = await launch());
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.locator(".editor-pm").waitFor();
});

test.afterEach(async () => {
  try {
    expect(errors).toEqual([]);
    if (electronApp) expect(await anyWindowVisible(electronApp), "test windows stay hidden").toBe(false);
  } finally {
    await quit(electronApp);
  }
});

test("Return follows the document's FDX rule without reading a complete script", async () => {
  const [id] = await load(page, [["action", "She stops."]]);
  await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    const behavior = { name: "Behavior", attrs: [["ReturnKey", "Character"]], children: [] };
    const settings = { name: "ElementSettings", attrs: [["Type", "Action"]], children: [behavior] };
    doc.meta.set("fdx", { rootAttrs: [], contentAttrs: [], before: [], after: [settings] });
  });
  await select(page, [id!, 10]);
  const reads = await page.evaluate(() => {
    const session = (window as any).__app.session, script = session.script;
    let count = 0;
    session.script = () => { count++; return script.call(session); };
    try {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      return count;
    } finally { session.script = script; }
  });
  expect(await rows(page)).toEqual([["action", "She stops."], ["character", ""]]);
  expect(reads).toBe(0);
});

test("typing a short scene with Enter and Tab gives Final Draft's elements", async () => {
  await page.evaluate(() => (window as any).__app.editor.focus());
  await page.keyboard.type("int. kitchen - night");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Mara opens the fridge.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Meta+3");
  await page.keyboard.type("mara");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Nothing here.");
  await page.keyboard.press("Tab");
  await page.keyboard.type("beat");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Okay.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("She leaves.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.type("cut to:");
  expect(await rows(page)).toEqual([
    ["sceneHeading", "INT. KITCHEN - NIGHT"],
    ["action", "Mara opens the fridge."],
    ["character", "MARA"],
    ["dialogue", "Nothing here."],
    ["parenthetical", "(beat)"],
    ["dialogue", "Okay."],
    ["action", "She leaves."],
    ["transition", "CUT TO:"],
  ]);
  // The drawing matches: one paragraph per element, styled by type, in caps where the element is.
  await expect(page.locator(".editor-pm > .editor-p")).toHaveCount(8);
  await expect(page.locator(".editor-t-parenthetical")).toHaveText("(beat)");
  await expect(page.locator(".editor-element-picker")).toHaveValue("transition");

  // Enter on an empty character becomes action; Backspace at the start joins paragraphs.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  expect((await rows(page)).at(-1)).toEqual(["action", ""]);
  await page.keyboard.press("Backspace");
  expect((await rows(page)).length).toBe(8);
  expect(await selection(page)).toMatchObject({ head: { offset: "CUT TO:".length } });
});

test("SmartType completes character names and scene headings", async () => {
  const [, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", "Hi."]]);
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["MARA"]);
  // Return finishes the name and starts the speech.
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-smarttype")).toHaveCount(0);
  await page.keyboard.type("Again.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("e");
  await page.keyboard.press("Enter");
  await page.keyboard.type("k");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["KITCHEN - "]);
  await page.keyboard.press("Tab");
  await expect(page.locator(".editor-smarttype li").first()).toHaveText("DAY");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", "Again."], ["sceneHeading", "EXT. KITCHEN - NIGHT"], ["action", ""]]);
});

test("Return on a finishing suggestion completes the line and goes on in one Undo step, and Tab only completes it", async () => {
  const [, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", "Hi."]]);
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Again.");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", "Again."]]);
  await command(page, "editor.undo");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", ""]]);
  await command(page, "editor.undo");
  expect((await rows(page)).slice(3)).toEqual([["character", "MA"]]);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("a");
  // A second Return right after, from habit, leaves the new line alone. The one after that works as usual.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", ""]]);
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["action", ""]]);
  await command(page, "editor.undo");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", ""]]);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("ma");
  await page.keyboard.press("Tab");
  await expect(page.locator(".editor-smarttype")).toHaveCount(0);
  expect((await rows(page)).at(-1)).toEqual(["character", "MARA"]);
  await command(page, "editor.element.transition");
  await page.keyboard.press("Meta+Shift+ArrowLeft");
  await page.keyboard.type("cu");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(-2)).toEqual([["transition", "CUT TO:"], ["sceneHeading", ""]]);
});

test("Return on the line a suggestion began works as usual once the writer has been elsewhere", async () => {
  const [heading, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", "Hi."]]);
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["dialogue", ""]]);
  await page.locator(`.editor-pm [data-id="${heading}"]`).click();
  await expect.poll(async () => (await selection(page)).head.paragraphId).toBe(heading);
  await page.locator(".editor-pm .editor-t-dialogue").last().click();
  await expect.poll(async () => (await selection(page)).head.paragraphId).not.toBe(heading);
  await page.keyboard.press("Enter");
  await page.keyboard.type("She runs.");
  expect((await rows(page)).slice(3)).toEqual([["character", "MARA"], ["action", "She runs."]]);
  // And once the menu has changed the line.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(700);
  await command(page, "editor.element.action");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(5)).toEqual([["character", "MARA"], ["action", ""], ["action", ""]]);
});

test("an opening parenthesis on an empty dialogue line starts a parenthetical", async () => {
  const [, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", ""]]);
  await select(page, [last!, 0]);
  await page.keyboard.type("(");
  expect((await rows(page)).at(-1)).toEqual(["parenthetical", "()"]);
  await command(page, "editor.undo");
  expect((await rows(page)).at(-1)).toEqual(["dialogue", ""]);
  await page.keyboard.type("(not looking up)");
  expect((await rows(page)).at(-1)).toEqual(["parenthetical", "(not looking up)"]);
  await page.keyboard.press("Enter");
  // With words on the line it is only a parenthesis.
  await page.keyboard.type("I did (twice).");
  expect((await rows(page)).slice(2)).toEqual([["parenthetical", "(not looking up)"], ["dialogue", "I did (twice)."]]);
  await page.keyboard.press("Enter");
  await command(page, "editor.element.dialogue");
  await page.evaluate(() => (window as any).__app.editor.pasteData(undefined, "("));
  expect((await rows(page)).at(-1)).toEqual(["dialogue", "("]);
});

test("Bold turned on with nothing selected is for the next letters there, not after the caret moves away", async () => {
  const [, first, second] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["action", "One."], ["action", "Two."]]);
  const bold = () => page.evaluate(() => (window as any).__app.session.script().paragraphs.flatMap((p: any) => p.runs.filter((r: any) => r.bold).map((r: any) => r.text)));
  await select(page, [first!, 4]);
  await command(page, "editor.bold");
  await page.keyboard.type(" Bold.");
  expect(await bold()).toEqual([" Bold."]);
  await select(page, [second!, 4]);
  await command(page, "editor.bold");
  await page.evaluate((id) => (window as any).__app.editor.setSelection({ paragraphId: id, offset: 1 }), first);
  expect(await page.evaluate(() => (window as any).__app.editor.activeMarks())).toEqual({});
  await page.keyboard.type("x");
  await select(page, [first!, 1]);
  await command(page, "editor.italic");
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await selection(page)).head.paragraphId).toBe(second);
  await page.keyboard.type("y");
  expect(await bold()).toEqual([" Bold."]);
  expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs.some((p: any) => p.runs.some((r: any) => r.italic)))).toBe(false);
});

test("undo closes the SmartType list, so it cannot replace text that is no longer there", async () => {
  const [, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", "Hi."]]);
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["MARA"]);
  await command(page, "editor.undo");
  await expect(page.locator(".editor-smarttype")).toHaveCount(0);
});

test("a co-writer's change on another line leaves the SmartType list open; one on its own line closes it", async () => {
  const [, , last] = await load(page, [["sceneHeading", "INT. KITCHEN - NIGHT"], ["character", "MARA"], ["dialogue", "Hi."]]);
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["MARA"]);
  // A change that does not come from this editor, as a co-writer's does.
  const remote = (id: string, offset: number) => page.evaluate(([paragraph, at]) => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.insertText(paragraph, at, "!"), "remote");
  }, [id, offset] as const);
  await remote(last!, 3);
  await expect(page.locator(".editor-smarttype li")).toHaveText(["MARA"]);
  const cue = await page.evaluate(() => (window as any).__app.session.script().paragraphs.at(-1).id);
  await remote(cue, 0);
  await expect(page.locator(".editor-smarttype")).toHaveCount(0);
});

test("plain text pasted inside a note stays in the note", async () => {
  const [first] = await load(page, [["action", ""]], { 0: { runs: [{ text: "See " }, { text: "check this", note: true }, { text: " later." }] } });
  await select(page, [first!, "See check".length]);
  await page.evaluate(() => (window as any).__app.editor.pasteData(undefined, " twice"));
  const runs = await page.evaluate((id) => (window as any).__app.session.script().paragraphs.find((p: any) => p.id === id).runs, first);
  expect(runs).toEqual([{ text: "See " }, { text: "check twice this", note: true }, { text: " later." }]);
});

test("text with Final Draft extras pasted inside a note keeps them and stays in the script", async () => {
  const [first, second] = await load(page, [["action", ""], ["action", ""]], {
    0: { runs: [{ text: "knife", fdx: { RevisionID: "2" } }] },
    1: { runs: [{ text: "check this", note: true }] },
  });
  await select(page, [first!, 0], [first!, 5]);
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { text: data.getData("text/plain"), json: data.getData("application/x-screenplay+json") };
  });
  await select(page, [second!, 5]);
  await page.evaluate(({ text, json }) => (window as any).__app.editor.pasteData(json, text), copied);
  const runs = await page.evaluate((id) => (window as any).__app.session.script().paragraphs.find((p: any) => p.id === id).runs, second);
  expect(runs).toEqual([{ text: "check", note: true }, { text: "knife", fdx: { RevisionID: "2" } }, { text: " this", note: true }]);
});

test("a parenthetical with spaces around it loses its own parentheses when it becomes dialogue", async () => {
  const [first] = await load(page, [["parenthetical", " (beat) "]]);
  // Selected from just before "(" to just after ")".
  await select(page, [first!, 1], [first!, 7]);
  await page.evaluate(() => (window as any).__app.editor.setElementType("dialogue"));
  expect(await rows(page)).toEqual([["dialogue", " beat "]]);
  // The selection still covers the same word: only the parentheses before each end move it.
  const selection = await page.evaluate(() => (window as any).__app.editor.getSelection());
  expect([selection.anchor.offset, selection.head.offset]).toEqual([1, 5]);
});

test("a Bold turned on with nothing typed yet does not carry into the script that replaces it", async () => {
  const [first] = await load(page, [["action", "Old."]]);
  await select(page, [first!, 4]);
  await page.evaluate(() => (window as any).__app.editor.toggleMark("bold"));
  // Revert to Saved and Open put a new session in the window the same way.
  const next = await page.evaluate(() => {
    const app = (window as any).__app;
    const session = app.session.constructor.untitled();
    session.doc.load({ titlePage: [], paragraphs: [{ id: "fresh", type: "action", runs: [{ text: "New." }] }] });
    session.undo.clear();
    app.setSession(session);
    return "fresh";
  });
  await select(page, [next, 4]);
  await page.keyboard.type("x");
  const runs = await page.evaluate(() => (window as any).__app.session.doc.paragraph("fresh").runs);
  expect(runs).toEqual([{ text: "New.x" }]);
});

test("undo and redo step through the shared document and put the caret back", async () => {
  const [first] = await load(page, [["action", ""]]);
  await select(page, [first!, 0]);
  await page.keyboard.type("Hello");
  await page.waitForTimeout(700);
  await page.keyboard.type(" world");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second.");
  expect(await rows(page)).toEqual([["action", "Hello world"], ["action", "Second."]]);
  // Return starts a new step, and so does a pause.
  await page.keyboard.press("Meta+z");
  expect(await rows(page)).toEqual([["action", "Hello world"]]);
  expect(await selection(page)).toEqual({ anchor: { paragraphId: first, offset: 11 }, head: { paragraphId: first, offset: 11 } });
  await page.keyboard.press("Meta+z");
  expect(await rows(page)).toEqual([["action", "Hello"]]);
  expect(await selection(page)).toEqual({ anchor: { paragraphId: first, offset: 5 }, head: { paragraphId: first, offset: 5 } });
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual([["action", ""]]);
  await command(page, "editor.redo");
  await command(page, "editor.redo");
  await command(page, "editor.redo");
  expect(await rows(page)).toEqual([["action", "Hello world"], ["action", "Second."]]);
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["Hello world", "Second."]);
});

test("a selection and a caret stay on their words while a co-writer types before, in and after them", async () => {
  const [first, line] = await load(page, [["action", "Before."], ["action", "The cat sleeps."]]);
  type Letter = [paragraphId: string, offset: number, text: string];
  const peer = (...letters: Letter[]) => page.evaluate((letters) => {
    const { doc } = (window as any).__app.session;
    for (const letter of letters) doc.ydoc.transact(() => doc.insertText(...letter), "peer");
  }, letters);
  // Presses a key once for each letter, which arrives as a message during it: the browser can have moved its caret
  // without the editor having heard of it.
  const press = async (key: string, ...letters: Letter[]) => {
    await page.evaluate((letters) => {
      window.addEventListener("keydown", function next() {
        const letter = letters.shift()!, { port1, port2 } = new MessageChannel(), { doc } = (window as any).__app.session;
        port1.onmessage = () => doc.ydoc.transact(() => doc.insertText(...letter), "peer");
        port2.postMessage(0);
        if (!letters.length) window.removeEventListener("keydown", next, true);
      }, true);
    }, letters);
    for (const _ of letters) await page.keyboard.press(key);
  };
  const place = (offset: number) => ({ paragraphId: line!, offset });

  await select(page, [line!, 7]);
  await press("Shift+ArrowLeft", [first!, 0, "a"], [line!, 0, "b"], [line!, 8, "c"]);
  await expect.poll(async () => [await rows(page), await selection(page)])
    .toEqual([[["action", "aBefore."], ["action", "bThe catc sleeps."]], { anchor: place(8), head: place(5) }]);
  await peer([line!, 5, "d"], [line!, 8, "e"]);
  expect([(await rows(page))[1]![1], await selection(page)]).toEqual(["bThe dcaetc sleeps.", { anchor: place(10), head: place(6) }]);
  await page.keyboard.type("dog");
  expect((await rows(page))[1]![1]).toBe("bThe ddogc sleeps.");

  await press("ArrowLeft", [first!, 0, "f"], [line!, 0, "g"]);
  await expect.poll(async () => [(await rows(page))[1]![1], await selection(page)]).toEqual(["gbThe ddogc sleeps.", { anchor: place(8), head: place(8) }]);
  await peer([line!, 6, "h"], [line!, 9, "i"]);
  await page.keyboard.type("Z");
  expect(await rows(page)).toEqual([["action", "faBefore."], ["action", "gbThe hddZiogc sleeps."]]);
});

test("a selection across paragraphs is deleted, or typed over, with engine operations", async () => {
  const list = await load(page, [["sceneHeading", "INT. HALL - DAY"], ["action", "One two three."], ["character", "NELL"], ["dialogue", "Four five."], ["action", "Six."]]);
  await select(page, [list[1]!, 4], [list[3]!, 5]);
  await page.keyboard.press("Backspace");
  expect(await rows(page)).toEqual([["sceneHeading", "INT. HALL - DAY"], ["action", "One five."], ["action", "Six."]]);
  expect(await ids(page)).toEqual([list[0], list[1], list[4]]);
  // Backwards selection, typed over.
  await select(page, [list[4]!, 3], [list[1]!, 3]);
  await page.keyboard.type("!");
  expect(await rows(page)).toEqual([["sceneHeading", "INT. HALL - DAY"], ["action", "One!."]]);
  await command(page, "editor.undo");
  await command(page, "editor.undo");
  expect(await rows(page)).toHaveLength(5);
});

test("paste reads multi-line Fountain, the app's own paragraphs, and single lines", async () => {
  const list = await load(page, [["sceneHeading", "INT. HALL - DAY"], ["action", "Before after."], ["shot", "ANGLE ON THE DOOR"]]);
  const paste = (text: string, json?: string) => page.evaluate(({ text, json }) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    if (json) data.setData("application/x-screenplay+json", json);
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, { text, json });
  await select(page, [list[1]!, 7]);
  await paste("EXT. ROOF - NIGHT\n\nWind.\n\nNELL\n(shouting)\nHold on!\n");
  expect(await rows(page)).toEqual([
    ["sceneHeading", "INT. HALL - DAY"], ["action", "Before "], ["sceneHeading", "EXT. ROOF - NIGHT"], ["action", "Wind."],
    ["character", "NELL"], ["parenthetical", "(shouting)"], ["dialogue", "Hold on!"], ["action", "after."], ["shot", "ANGLE ON THE DOOR"],
  ]);
  expect(await selection(page)).toMatchObject({ head: { offset: "Hold on!".length } });

  // Copy keeps element types the plain text cannot (a shot), and pastes them back.
  await select(page, [list[1]!, 0], [list[2]!, "ANGLE ON THE DOOR".length]);
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { text: data.getData("text/plain"), json: data.getData("application/x-screenplay+json") };
  });
  expect(copied.text).toContain("NELL\n(shouting)\nHold on!");
  expect(JSON.parse(copied.json).paragraphs.at(-1).type).toBe("shot");
  const last = (await ids(page)).at(-1)!;
  await select(page, [last, "ANGLE ON THE DOOR".length]);
  await paste(copied.text, copied.json);
  const after = await rows(page);
  expect(after).toHaveLength(17);
  expect(after.at(-1)).toEqual(["shot", "ANGLE ON THE DOOR"]);
  expect(new Set(await ids(page)).size).toBe(17);

  // A single line goes into the paragraph, in caps for a caps element.
  await select(page, [list[0]!, 5]);
  await paste("big ");
  expect((await rows(page))[0]).toEqual(["sceneHeading", "INT. BIG HALL - DAY"]);
});

test("a copy and paste inside one paragraph keeps notes, marks and Final Draft extras", async () => {
  const [first, second] = await load(page, [["action", ""], ["action", "Target."]], {
    0: { runs: [{ text: "Plain " }, { text: "noted", note: true }, { text: " struck", strikeout: true, fdx: { RevisionID: "2" } }] },
  });
  await select(page, [first!, 0], [first!, "Plain noted struck".length]);
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { text: data.getData("text/plain"), json: data.getData("application/x-screenplay+json") };
  });
  await select(page, [second!, 0]);
  await page.evaluate(({ text, json }) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    data.setData("application/x-screenplay+json", json);
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, copied);
  const runs = await page.evaluate((id) => (window as any).__app.session.script().paragraphs.find((p: any) => p.id === id).runs, second);
  expect(runs).toEqual([
    { text: "Plain " }, { text: "noted", note: true }, { text: " struck", strikeout: true, fdx: { RevisionID: "2" } }, { text: "Target." },
  ]);
});

test("find highlights matches and Replace All is one undo step", async () => {
  await load(page, [["action", "Mara sees Mara."], ["character", "MARA"], ["dialogue", "Marathon."]]);
  await command(page, "editor.find");
  const input = page.getByLabel("Find", { exact: true });
  await input.fill("mara");
  await expect(page.locator(".editor-find-count")).toHaveText("4 matches");
  await expect(page.locator(".editor-find-match")).toHaveCount(4);
  await page.getByLabel("Whole word").check();
  await expect(page.locator(".editor-find-count")).toHaveText("3 matches");
  await command(page, "editor.findNext");
  await expect(page.locator(".editor-find-count")).toHaveText("1 of 3");
  await expect(page.locator(".editor-find-current")).toHaveText("Mara");
  await command(page, "editor.findNext");
  expect(await selection(page)).toMatchObject({ anchor: { offset: 10 }, head: { offset: 14 } });
  await command(page, "editor.findPrevious");
  expect(await selection(page)).toMatchObject({ anchor: { offset: 0 }, head: { offset: 4 } });

  await command(page, "editor.replace");
  await page.getByLabel("Replace with").fill("Nell");
  await page.getByRole("button", { name: "Replace all" }).dispatchEvent("click");
  // The character cue stores the replacement in caps, as typing would.
  expect(await rows(page)).toEqual([["action", "Nell sees Nell."], ["character", "NELL"], ["dialogue", "Marathon."]]);
  await expect(page.locator(".editor-find-count")).toHaveText("0 matches");
  // Undo takes back the replacement, as the message says, and leaves the keyboard in the bar.
  await page.getByLabel("Replace with").focus();
  await page.keyboard.press("Meta+z");
  await expect(page.getByLabel("Replace with")).toBeFocused();
  await expect(page.getByLabel("Replace with")).toHaveValue("Nell");
  expect(await rows(page)).toEqual([["action", "Mara sees Mara."], ["character", "MARA"], ["dialogue", "Marathon."]]);
  await input.press("Escape");
  await expect(page.locator(".editor-find")).toHaveCount(0);
  await expect(page.locator(".editor-find-match")).toHaveCount(0);
});

test("Make Dual Dialogue sets two speeches side by side and back", async () => {
  const list = await load(page, [["action", "They argue."], ["character", "MARA"], ["dialogue", "No."], ["character", "NELL"], ["parenthetical", "(firm)"], ["dialogue", "Yes."]]);
  await select(page, [list[2]!, 1]);
  await command(page, "editor.dualDialogue");
  const duals = await page.evaluate(() => (window as any).__app.session.script().paragraphs.map((p: any) => p.dual?.side ?? 0));
  expect(duals).toEqual([0, 1, 1, 2, 2, 2]);
  await expect(page.locator(".editor-dual .editor-column-1 .editor-p")).toHaveText(["MARA", "No."]);
  await expect(page.locator(".editor-dual .editor-column-2 .editor-p")).toHaveText(["NELL", "(firm)", "Yes."]);
  // Typing in the right column stays there.
  await select(page, [list[5]!, 4]);
  await page.keyboard.type(" Now.");
  await expect(page.locator(".editor-column-2 .editor-t-dialogue")).toHaveText("Yes. Now.");
  await command(page, "editor.dualDialogue");
  await expect(page.locator(".editor-dual")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs.every((p: any) => !p.dual))).toBe(true);
});

test("element commands, marks, a co-writer's edit, and the drawing channels", async () => {
  const list = await load(page, [["sceneHeading", "INT. HALL - DAY"], ["action", "Nell waits by the door."]], { 0: { sceneNumber: "12" } });
  await select(page, [list[1]!, 5]);
  await command(page, "editor.element.parenthetical");
  expect((await rows(page))[1]).toEqual(["parenthetical", "(Nell waits by the door.)"]);
  await command(page, "editor.element.action");
  expect((await rows(page))[1]).toEqual(["action", "Nell waits by the door."]);
  expect(await selection(page)).toMatchObject({ head: { paragraphId: list[1], offset: 5 } });

  await select(page, [list[1]!, 0], [list[1]!, 4]);
  await command(page, "editor.bold");
  await expect(page.locator(".editor-t-action strong")).toHaveText("Nell");

  // A co-writer types before the caret: the caret follows the text it was in.
  await select(page, [list[1]!, 5]);
  await page.evaluate((id) => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.insertText(id, 0, "Still, "), "peer");
  }, list[1]!);
  expect(await selection(page)).toMatchObject({ head: { paragraphId: list[1], offset: 12 } });
  await expect(page.locator(".editor-t-action")).toHaveText("Still, Nell waits by the door.");

  // So it does after a change from another panel that Track Changes records.
  await page.evaluate((id) => {
    const { session } = (window as any).__app;
    session.doc.meta.set("trackChanges.enabled", true);
    session.edit(() => session.doc.insertText(id, 0, "Now "));
  }, list[1]!);
  expect(await selection(page)).toMatchObject({ head: { paragraphId: list[1], offset: 16 } });
  await page.evaluate(() => {
    const { session } = (window as any).__app;
    session.undo.undo();
    session.doc.meta.set("trackChanges.enabled", false);
  });

  // Scene numbers in both margins, page breaks, remote cursors and decorations with click handlers.
  const sceneNumber = await page.locator(".editor-t-sceneHeading").evaluate((el) => [getComputedStyle(el, "::before").content, getComputedStyle(el, "::after").content]);
  expect(sceneNumber).toEqual(['"12"', '"12"']);
  await page.evaluate(([heading, action]) => {
    const app = (window as any).__app;
    app.editor.setPageBreaks([{ paragraphId: action, offset: 0, pageNumber: "2" }, { paragraphId: action, offset: 18, pageNumber: "3", more: true, contd: "NELL (CONT'D)" }]);
    app.editor.setRemoteCursors([{ clientId: 7, name: "Sam", color: "#2f6fdf", anchor: { paragraphId: heading, offset: 0 }, head: { paragraphId: heading, offset: 4 } }]);
    (window as any).clicked = 0;
    app.editor.setDecorations("test", [{ paragraphId: action, from: 7, to: 11, className: "test-mark", title: "A note", onClick: () => (window as any).clicked++ }]);
  }, [list[0]!, list[1]!]);
  await expect(page.locator(".editor-pagebreak-number")).toHaveText(["2.", "3."]);
  await expect(page.locator(".editor-pagebreak-more")).toHaveText("(MORE)");
  await expect(page.locator(".editor-pagebreak-contd")).toHaveText("NELL (CONT'D)");
  await expect(page.locator(".editor-remote-label")).toHaveText("Sam");
  await expect(page.locator(".editor-remote-selection")).toHaveText("INT.");
  await expect(page.locator(".test-mark")).toHaveText("Nell");
  await expect(page.locator(".test-mark")).toHaveAttribute("title", "A note");
  const box = (await page.locator(".test-mark").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  expect(await page.evaluate(() => (window as any).clicked)).toBe(1);
  // Typing elsewhere keeps the drawings in place.
  await select(page, [list[0]!, 15]);
  await page.keyboard.type("!");
  await expect(page.locator(".test-mark")).toHaveText("Nell");
  await page.evaluate(() => (window as any).__app.editor.setDecorations("test", []));
  await expect(page.locator(".test-mark")).toHaveCount(0);

  // Zoom is a setting the sheet follows.
  const zoom = () => page.evaluate(() => Number(document.querySelector<HTMLElement>(".editor-view")!.style.getPropertyValue("--editor-zoom")));
  await command(page, "editor.zoomReset");
  await command(page, "editor.zoomIn");
  expect(await page.evaluate(() => (window as any).__app.setting("editor.zoom", 1))).toBe(1.1);
  // From Fit width, a step starts at the size on screen.
  for (const [step, sign] of [["editor.zoomIn", 1], ["editor.zoomOut", -1]] as const) {
    await command(page, "editor.zoomFit");
    await expect.poll(zoom).not.toBe(1.1);
    const fit = await zoom();
    await command(page, step);
    await expect.poll(async () => Math.sign(await zoom() - fit)).toBe(sign);
  }
  await command(page, "editor.zoomReset");
  expect(await page.evaluate(() => (window as any).__app.setting("editor.zoom", 1))).toBe(1);
  // Another view doesn't show the sheet, so the zoom leaves it alone.
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await command(page, "editor.zoomIn");
  expect(await page.evaluate(() => (window as any).__app.setting("editor.zoom", 1))).toBe(1);
});

test("a page break deleted with its text comes back when Undo restores the text", async () => {
  const [, action] = await load(page, [["sceneHeading", "INT. HALL - NIGHT"], ["action", "Nell waits by the door and listens."]]);
  // One synchronous run, so live pagination cannot redraw the breaks in between.
  const counts = await page.evaluate((id) => {
    const app = (window as any).__app, s = app.session;
    const breaks = [{ paragraphId: id, offset: 18, pageNumber: "3", more: true, contd: "NELL (CONT'D)" }];
    const count = () => document.querySelectorAll(".editor-pagebreak-more").length;
    app.editor.setPageBreaks(breaks);
    const before = count();
    s.edit(() => s.doc.deleteText(id, 10, 15));
    const deleted = count();
    s.undo.undo();
    // Pagination reports the same break as before the delete.
    app.editor.setPageBreaks(breaks);
    return [before, deleted, count()];
  }, action!);
  expect(counts).toEqual([1, 0, 1]);
});

for (const size of [3000, 8000]) {
  const label = size.toLocaleString("en-US");
  test(`typing near the end of ${label} paragraphs stays fast per keystroke`, { tag: "@alone" }, async () => {
    const types = ["sceneHeading", "action", "character", "dialogue", "character", "parenthetical", "dialogue", "action"];
    const list = await load(page, Array.from({ length: size }, (_, i): Row => [types[i % types.length]!, `Line ${i} of a long script, with enough words to wrap across the page like real action does.`]));
    const line = size - 499;
    await select(page, [list[line]!, 4]);
    const text = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz";
    await measureTyping(page, `${label} paragraphs`, text);
    expect((await rows(page))[line]![1].startsWith("Line" + text)).toBe(true);
  });
}

test("background underlines yield to typing, follow Undo and stop when replaced", async () => {
  const ids = await load(page, Array.from({ length: 1200 }, (): Row => ["action", "My coat is wet."]));
  await select(page, [ids.at(-1)!, 0]);
  const immediate = await page.evaluate(ids => {
    const { editor, session } = (window as any).__app;
    const marks = ids.map(paragraphId => ({ paragraphId, from: 3, to: 7, className: "coat" }));
    editor.setDecorations("test", marks, "gradual");
    const now = document.querySelectorAll(".coat").length;
    session.edit(() => session.doc.insertText(ids.at(-1), 0, "Look! "));
    session.undo.undo();
    session.edit(() => session.doc.insertText(ids.at(-1), 0, "Oh! "));
    return now;
  }, ids);
  expect(immediate).toBeLessThan(ids.length);
  await expect(page.locator(".coat")).toHaveCount(ids.length);
  await expect(page.locator(".coat").last()).toHaveText("coat");
  await expect(page.locator(".editor-p").last()).toHaveText("Oh! My coat is wet.");

  await page.evaluate(ids => {
    const { editor } = (window as any).__app;
    editor.setDecorations("test", [], "gradual");
    editor.setDecorations("test", [{ paragraphId: ids[0], from: 0, to: 2, className: "mine" }], "gradual");
    editor.setDecorations("other", [{ paragraphId: ids[0], from: 11, to: 14, className: "wet" }]);
  }, ids);
  await expect(page.locator(".coat")).toHaveCount(0);
  await expect(page.locator(".mine")).toHaveText("My");
  await expect(page.locator(".wet")).toHaveText("wet");
});

test("opening another script cancels unfinished marks from the previous script", async () => {
  const ids = await load(page, Array.from({ length: 600 }, (): Row => ["action", "Another line."]));
  await page.evaluate(ids => {
    const app = (window as any).__app;
    const marks = (className: string) => ids.map(paragraphId => ({ paragraphId, from: 0, to: 7, className }));
    app.editor.setDecorations("old", marks("previous-mark"), "gradual");
    // Give both documents the same positions so stale marks would still fit.
    const { doc, constructor: Session } = app.session;
    app.setSession(new Session(doc.constructor.fromScript(doc.toScript())));
    app.editor.setDecorations("new", marks("new-mark"), "gradual");
  }, ids);
  await expect(page.locator(".new-mark")).toHaveCount(ids.length);
  await expect(page.locator(".previous-mark")).toHaveCount(0);
});

test("page breaks that stay on screen release earlier selections after repagination", async () => {
  const list = await load(page, Array.from({ length: 600 }, (): Row => ["action", "The ferry heads for the other shore."]));
  await select(page, [list[0]!, 2]);
  const count = await page.evaluate(async list => {
    const w = window as any, editor = w.__app.editor;
    const breaks = Array.from({ length: 24 }, (_, i) => ({ paragraphId: list[20 + i * 20], offset: 0, pageNumber: String(i + 2) }));
    const selections = [];
    for (let i = 0; i < breaks.length; i++) {
      editor.setSelection({ paragraphId: list[0], offset: i + 1 });
      selections.push(new WeakRef(editor.view.state.selection));
      breaks[i] = { ...breaks[i]!, offset: 4 };
      editor.setPageBreaks(breaks);
    }
    // Keep the page widgets even if the worker sends another layout during collection.
    w.breaks = editor.decorations.find(undefined, undefined, (spec: any) => spec.source === "editor:pages");
    w.oldSelections = selections.slice(0, -1);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return w.breaks.length;
  }, list);
  expect(count).toBe(24);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.collectGarbage");
    const kept = await page.evaluate(() => (window as any).oldSelections.filter((r: WeakRef<object>) => r.deref()).length);
    expect(kept).toBe(0);
  } finally { await cdp.detach(); }
});

test("returning from the outline keeps the visible group measured while hidden lines can still grow", async () => {
  const list = await load(page, Array.from({ length: 800 }, (_, i): Row => ["action", `Line ${i}.`]));
  const target = list[765]!;
  await page.evaluate(id => (window as any).__app.editor.revealParagraph(id, { select: true, offset: 4 }), target);
  const line = page.locator(`.editor-p[data-id="${target}"]`);
  await expect(line).toBeInViewport();
  await page.evaluate(() => (window as any).__app.setView("outline"));
  await expect(page.locator(".editor-pm")).toHaveCount(0);
  // The first pagination can finish while the writer is looking at the outline.
  await expect(page.locator(".print-status")).toHaveText(/^\d+ pages$/);
  await page.evaluate(() => (window as any).__app.setView("script"));
  await expect(page.locator(".editor-pagebreak").first()).toBeAttached();
  await expect(line).toBeInViewport();
  await waitForSkippedText(page);

  // A visible group grows naturally. Removing its measurement forces a style pass on every letter.
  const kept = await line.evaluate((element, id) => {
    const { session } = (window as any).__app;
    session.edit(() => session.doc.insertText(id, 4, "s"));
    return element.closest(".editor-group")!.classList.contains("editor-measured");
  }, target);
  expect(kept).toBe(true);
  await expect(line).toHaveText("Lines 765.");
  const first = page.locator(".editor-group").first();
  const height = await first.evaluate(group => group.getBoundingClientRect().height);
  await page.evaluate(id => {
    const { doc } = (window as any).__app.session;
    doc.ydoc.transact(() => doc.insertText(id, 0, "The tide turned. ".repeat(100)), "peer");
  }, list[1]!);
  await expect.poll(() => first.evaluate(group => group.getBoundingClientRect().height)).toBeGreaterThan(height);

  // Scrolling away from the caret deliberately must also survive a view change.
  await page.locator(".editor-scroll").evaluate(scroll => { scroll.scrollTop = 0; });
  await expect(line).not.toBeInViewport();
  await page.evaluate(() => (window as any).__app.setView("outline"));
  await expect(page.locator(".editor-pm")).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.setView("script"));
  await expect(page.locator(`.editor-p[data-id="${list[0]}"]`)).toBeInViewport();
  expect((await selection(page)).head.paragraphId).toBe(target);
});

test("adding revision colors and margin marks keeps offscreen paragraph heights", async () => {
  const list = await load(page, Array.from({ length: 1200 }, (_, i): Row =>
    ["action", (i % 2 ? "The ferry rolls. " : "تقترب السفينة. ").repeat(6)]));
  const target = list[1000]!;
  await select(page, [target, 4]);
  await page.waitForFunction(() => document.querySelector(".editor-pagebreak"));
  await waitForSkippedText(page);
  const result = await page.evaluate(async list => {
    const editor = (window as any).__app.editor;
    const root = editor.view.dom as HTMLElement;
    const groups = [...root.querySelectorAll(".editor-group")];
    const heights = () => groups.map(group => group.getBoundingClientRect().height);
    const before = heights();
    let resets = 0;
    const watch = new MutationObserver(entries => { resets += entries.length; });
    for (const group of groups) watch.observe(group, { attributeFilter: ["class"] });

    editor.setDecorations("test", list.flatMap(paragraphId => [
      { paragraphId, className: "rev-para" },
      { paragraphId, from: 1, to: 5, className: "rev-line rev-text" },
    ]), "gradual");
    const deadline = performance.now() + 5000;
    while (root.querySelectorAll(".rev-para").length < list.length && performance.now() < deadline) {
      await new Promise(requestAnimationFrame);
    }
    watch.disconnect();
    const style = document.createElement("style");
    style.textContent = ".editor-group { content-visibility: visible !important }";
    document.head.append(style);
    const full = heights();
    style.remove();
    return { resets, before, full, colored: root.querySelectorAll(".rev-para").length };
  }, list);
  expect(result.colored).toBe(list.length);
  expect(result.full).toEqual(result.before);
  expect(result.resets).toBe(0);
  expect((await selection(page)).head).toEqual({ paragraphId: target, offset: 4 });
});

test("a remote batch restores the caret and measures all changed groups before a jump", async () => {
  const list = await load(page, Array.from({ length: 1200 }, (_, i): Row => ["action", `Line ${i}.`]));
  const target = list[1000]!;
  await select(page, [target, 4]);
  await waitForSkippedText(page);
  const result = await page.evaluate(list => {
    const { editor, session } = (window as any).__app;
    const root = editor.view.dom as HTMLElement;
    const before = root.getBoundingClientRect().height;
    session.doc.ydoc.transact(() => {
      for (let i = 0; i < list.length; i += 4) session.doc.insertText(list[i], 0, "Rain overtakes the ferry. ".repeat(9));
    }, "peer");
    const head = editor.getSelection().head;
    const drawn = root.getBoundingClientRect().height;
    const style = document.createElement("style");
    style.textContent = ".editor-group { content-visibility: visible !important }";
    document.head.append(style);
    const full = root.getBoundingClientRect().height;
    style.remove();
    return { before, drawn, full, head };
  }, list);
  expect(result.head).toMatchObject({ paragraphId: target, offset: 4 + "Rain overtakes the ferry. ".length * 9 });
  expect(result.drawn).toBeGreaterThan(result.before);
  expect(result.drawn).toBe(result.full);
  await page.keyboard.press("x");
  await expect(page.locator(`.editor-p[data-id="${target}"]`)).toContainText("Linex 1000.");
  await page.evaluate(id => (window as any).__app.editor.revealParagraph(id, { select: true }), list[32]!);
  await expect(page.locator(`.editor-p[data-id="${list[32]}"]`)).toBeInViewport();
});

test("page breaks in a long draft stay with their paragraphs after a distant edit or zoom", async () => {
  const list = await load(page, Array.from({ length: 600 }, (_, i): Row => ["action", `Line ${i}.`]), {
    310: { type: "dialogue", dual: { block: "duet", side: 1 } },
    311: { type: "dialogue", dual: { block: "duet", side: 2 } },
  });
  await select(page, [list[550]!, 3]);
  const height = () => page.evaluate(() => {
    const root = document.querySelector<HTMLElement>(".editor-pm")!;
    if (!root.querySelector(".editor-measured") || root.querySelector(".editor-group:not(.editor-measured)")) return null;
    const drawn = root.getBoundingClientRect().height;
    const style = document.createElement("style");
    style.textContent = ".editor-group { content-visibility: visible !important }";
    document.head.append(style);
    const full = root.getBoundingClientRect().height;
    style.remove();
    return { drawn, full };
  });
  await expect.poll(height).not.toBeNull();
  const before = (await height())!;
  expect(before.drawn).toBe(before.full);
  await page.evaluate(async id => {
    const app = (window as any).__app;
    const doc = app.session.doc;
    doc.ydoc.transact(() => doc.insertText(id, 0, "The tide turned. ".repeat(100)), "peer");
    await app.setSetting("editor.zoomMode", "fixed");
    await app.setSetting("editor.zoom", 1.25);
  }, list[1]!);
  await expect.poll(async () => {
    const now = await height();
    return !!now && now.drawn > before.drawn && now.drawn === now.full;
  }).toBe(true);

  const anchors = await page.evaluate(([line, dual]) => {
    const editor = (window as any).__app.editor;
    editor.setPageBreaks([{ paragraphId: line, offset: 0, pageNumber: "2" }, { paragraphId: dual, offset: 0, pageNumber: "3" }]);
    return [...document.querySelectorAll(".editor-pagebreak")].map(breakEl => {
      const next = breakEl.nextElementSibling!;
      return next.matches(".editor-dual") ? [...next.querySelectorAll(".editor-p")].map(p => p.getAttribute("data-id"))
        : [next.getAttribute("data-id")];
    });
  }, [list[220]!, list[311]!]);
  expect(anchors).toEqual([[list[220]], [list[310], list[311]]]);
});

test("simultaneous edits in the two columns of dual dialogue keep both lines in their columns", async () => {
  const ids = await load(page, [["action", "They turn."], ["dialogue", "Wait"], ["dialogue", "Go"], ["action", "Silence."]], {
    1: { dual: { block: "duet", side: 1 } },
    2: { dual: { block: "duet", side: 2 } },
  });
  await select(page, [ids[2]!, 1]);
  await page.evaluate(ids => {
    const { doc } = (window as any).__app.session;
    doc.ydoc.transact(() => {
      doc.insertText(ids[1], 4, "!");
      doc.insertText(ids[2], 2, "?");
    }, "peer");
  }, ids);
  await expect(page.locator(".editor-column .editor-p")).toHaveText(["Wait!", "Go?"]);
  await page.keyboard.press("o");
  await expect(page.locator(".editor-column .editor-p")).toHaveText(["Wait!", "Goo?"]);
  expect((await rows(page))[2]).toEqual(["dialogue", "Goo?"]);
});

test("one co-writer update at both ends leaves the page break and underline between them in place", async () => {
  const ids = await load(page, Array.from({ length: 700 }, (_, i): Row => ["action", `Line ${i}.`]), {
    310: { type: "dialogue", dual: { block: "duet", side: 1 } },
    311: { type: "dialogue", dual: { block: "duet", side: 2 } },
  });
  await select(page, [ids[311]!, 3]);
  const middle = await page.evaluate(ids => {
    const { editor, session } = (window as any).__app;
    const { doc } = session;
    const peer = doc.constructor.fromUpdate(doc.encodeState());
    peer.ydoc.transact(() => {
      peer.insertText(ids[2], 0, "Morning. ");
      peer.insertText(ids[693], 0, "Night. ");
    });
    editor.setDecorations("test", [{ paragraphId: ids[311], from: 5, to: 8, className: "middle-line" }]);
    editor.setPageBreaks([{ paragraphId: ids[311], offset: 0, pageNumber: "12" }]);
    const pageBreak = document.querySelector(".editor-pagebreak");
    const line = document.querySelector(".middle-line");
    doc.applyUpdate(peer.encodeState(), "peer");
    peer.ydoc.destroy();
    return { pageBreak: pageBreak?.isConnected, underline: line?.isConnected, text: document.querySelector(".middle-line")?.textContent };
  }, ids);
  expect(middle).toEqual({ pageBreak: true, underline: true, text: "311" });
  expect((await selection(page)).head).toEqual({ paragraphId: ids[311], offset: 3 });
  await expect(page.locator(".editor-p").nth(2)).toHaveText("Morning. Line 2.");
  await expect(page.locator(".editor-p").nth(693)).toHaveText("Night. Line 693.");
});

test("the next group leaves the bottom of the previous line clickable", async () => {
  const text = "Maya closes the locker door. A horn sounds across the river. She puts the ticket in her pocket.";
  await load(page, Array.from({ length: 300 }, (): Row => ["action", text]));
  await page.evaluate(async () => {
    const app = (window as any).__app;
    await app.setSetting("editor.zoomMode", "fixed");
    await app.setSetting("editor.zoom", 1.25);
    document.querySelector(".editor-group")!.lastElementChild!.scrollIntoView({ block: "center" });
    await document.fonts.ready;
  });
  await expect(page.locator(".editor-group").nth(1)).toHaveClass(/editor-measured/);
  const hits = await page.evaluate(() => {
    const last = document.querySelector(".editor-group")!.lastElementChild!;
    const { left, bottom } = last.getBoundingClientRect();
    const atEdge = () => [-1, 0, 0.5, 1].map(dy =>
      document.elementFromPoint(left + 50, bottom + dy)?.closest(".editor-p")?.getAttribute("data-id"));
    const grouped = atEdge();
    const style = document.createElement("style");
    style.textContent = ".editor-group { content-visibility: visible !important; pointer-events: auto !important }";
    document.head.append(style);
    const full = atEdge();
    style.remove();
    return { grouped, full, id: last.getAttribute("data-id") };
  });
  expect(hits.full[0]).toBe(hits.id);
  expect(hits.grouped).toEqual(hits.full);
});

test("joining, undoing and replacing a selection across two groups of paragraphs", async () => {
  const draft = Array.from({ length: 400 }, (_, i): Row => ["action", `Line ${i}.`]);
  const list = await load(page, draft);
  const boundary = await page.locator(".editor-group").first().locator(".editor-p").count();
  expect(boundary).toBeGreaterThan(1);
  const left = list[boundary - 1]!, right = list[boundary]!, last = draft[boundary - 1]![1];
  await select(page, [left, last.length]);
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await selection(page)).head).toEqual({ paragraphId: right, offset: 0 });
  await page.keyboard.press("Backspace");
  expect((await rows(page))[boundary - 1]![1]).toBe(last + draft[boundary]![1]);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual(draft);
  await select(page, [left, 4], [right, 4]);
  await page.keyboard.type("s");
  expect((await rows(page))[boundary - 1]![1]).toBe(`Lines ${boundary}.`);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual(draft);

  await page.keyboard.press("ControlOrMeta+a");
  await expect.poll(async () => (await selection(page)).head.paragraphId).toBe(list.at(-1));
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return JSON.parse(data.getData("application/x-screenplay+json")).paragraphs.map((p: any) => p.runs[0].text);
  });
  expect(copied).toEqual(draft.map(([, text]) => text));
  await page.keyboard.type("New draft");
  expect(await rows(page)).toEqual([["action", "New draft"]]);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual(draft);
});

test("typing before a deletion mark, composing over a letter and undoing after a co-writer's edit in a long draft", async () => {
  const list = await load(page, Array.from({ length: 400 }, (): Row => ["action", "abcdef"]));
  const id = list[350]!;
  await command(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toContainText("Rev");
  await select(page, [id, 5]);
  await page.keyboard.press("Backspace");
  await select(page, [id, 2]);
  await page.evaluate(() => {
    const log: string[] = [];
    (window as any).letters = log;
    document.addEventListener("beforeinput", event => {
      if (event.inputType === "insertText" && event.defaultPrevented && event.data) log.push(event.data);
    });
  });
  await page.keyboard.type("xy");
  expect(await page.evaluate(() => (window as any).letters)).toEqual(["x", "y"]);
  expect((await rows(page))[350]![1]).toBe("abxycdf");
  const mark = await page.evaluate(id => {
    const { doc, undo } = (window as any).__app.session;
    undo.stopCapturing();
    return doc.paragraph(id).fdx.after.find((node: any) => node.name === "DeletedTextLocation").attrs;
  }, id);
  expect(mark).toContainEqual(["Offset", "6"]);

  await select(page, [id, 4], [id, 5]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(id => {
    const { doc } = (window as any).__app.session;
    const peer = doc.constructor.fromUpdate(doc.encodeState());
    peer.insertText(id, 0, "R ");
    doc.applyUpdate(peer.encodeState(), "remote");
    peer.ydoc.destroy();
  }, id);
  await cdp.send("Input.insertText", { text: "é" });
  await cdp.detach();
  const line = page.locator(`.editor-p[data-id="${id}"]`);
  await expect(line).toHaveText("R abxyédf");
  expect((await selection(page)).head).toEqual({ paragraphId: id, offset: 7 });
  await command(page, "editor.undo");
  await expect(line).toHaveText("R abxycdf");
  await command(page, "editor.redo");
  await expect(line).toHaveText("R abxyédf");
  expect((await rows(page))[350]![1]).toBe("R abxyédf");
});

test("Return, Backspace and Tab in a 3,000-paragraph production draft", { tag: "@alone" }, async () => {
  const list = await load(page, Array.from({ length: 3000 }, (_, i): Row => i % 24 === 0
    ? ["sceneHeading", `INT. ROOM ${i} - NIGHT`] : ["action", `Line ${i}. Jim hears the ferry docking across the river.`]));
  await command(page, "revisions.lockScenes");
  await command(page, "revisions.lockPages");
  await command(page, "revisions.mode");
  await expect(page.locator(".revisions-status")).toContainText("Rev");
  expect(await page.evaluate(() => {
    const meta = (window as any).__app.session.doc.meta;
    return Boolean(meta.get("sceneNumbersLocked") && meta.get("pageLocks"));
  })).toBe(true);
  await select(page, [list[2501]!, 4]);
  await page.waitForTimeout(1000);
  await measureTyping(page, "Revisions and locks", "abcdefghijklmnopqrstuvwxyz");
  await measureTyping(page, "Split and rejoin", Array.from({ length: 24 }, () => ["Enter", "Backspace"]).flat());
  const script = await rows(page);
  expect(script).toHaveLength(3000);
  expect(script[2501]![1]).toBe("Lineabcdefghijklmnopqrstuvwxyz 2501. Jim hears the ferry docking across the river.");
  // Revisiting a cut moves its deletion mark with every letter, a second transaction per key.
  await select(page, [list[2501]!, 16]);
  await page.keyboard.press("Backspace");
  await select(page, [list[2501]!, 4]);
  const revision = "dana takes another step back";
  await measureTyping(page, "Typing before an existing cut", revision);
  const line = (await rows(page))[2501]![1];
  const original = script[2501]![1];
  expect(line).toBe("Line" + revision + original.slice(4, 15) + original.slice(16));
  const cut = 4 + revision.length;
  await select(page, [list[2501]!, cut]);
  await measureTyping(page, "Erasing on both sides of the caret", Array.from({ length: 12 }, () => ["Backspace", "Delete"]).flat());
  const shortened = line.slice(0, cut - 12) + line.slice(cut + 12);
  expect((await rows(page))[2501]![1]).toBe(shortened);
  expect((await selection(page)).head).toEqual({ paragraphId: list[2501], offset: cut - 12 });
  await select(page, [list[2501]!, shortened.length]);
  await page.keyboard.press("Enter");
  await measureTyping(page, "Cycle line type", Array(24).fill("Tab"));
});

test("typing and undoing before a cut after six co-writers made 18,000 replacements", { tag: "@alone" }, async () => {
  const text = "Dana takes the last train home.";
  const draft = Array.from({ length: 3000 }, (): Row => ["action", text]);
  const list = await load(page, draft);
  // Keep the words and layout fixed while each writer leaves more history between the letters.
  await page.evaluate(({ list, text }) => {
    const { doc } = (window as any).__app.session;
    for (const offset of [1, 5, 9, 13, 17, 21]) {
      const peer = doc.constructor.fromUpdate(doc.encodeState());
      peer.ydoc.transact(() => {
        for (const id of list) peer.replaceText(id, offset, offset + 1, text[offset]);
      });
      doc.applyUpdate(peer.encodeState(), "remote");
      peer.ydoc.destroy();
    }
  }, { list, text });
  expect(await rows(page)).toEqual(draft);
  await command(page, "revisions.mode");
  const id = list[2800]!;
  await select(page, [id, text.length]);
  await page.keyboard.press("Backspace");
  await page.evaluate(() => (window as any).__app.session.undo.stopCapturing());
  await select(page, [id, 5]);
  await page.waitForTimeout(1000);
  const words = "turns around and ";
  await measureTyping(page, "Revising after 18,000 replacements", words);
  const line = page.locator(`.editor-p[data-id="${id}"]`);
  await expect(line).toHaveText("Dana turns around and takes the last train home");
  expect((await selection(page)).head).toEqual({ paragraphId: id, offset: 5 + words.length });
  await command(page, "editor.undo");
  await expect(line).toHaveText(text.slice(0, -1));
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual(draft);
});

test("the open script releases the old editor after a trip to the outline", async () => {
  // Opening a file in the existing window starts the session while the editor is already present.
  await page.evaluate(() => {
    const { __app: app } = window as any;
    const Session = app.session.constructor, Doc = app.session.doc.constructor;
    app.setSession(new Session(Doc.fromScript({ titlePage: [], paragraphs: [
      { id: "pier", type: "action", runs: [{ text: "The ferry turns." }] },
    ] })));
  });
  const line = page.locator('.editor-p[data-id="pier"]');
  await expect(line).toHaveText("The ferry turns.");
  await select(page, ["pier", 16]);
  await page.keyboard.type(" Fog.");
  await page.evaluate(() => {
    const w = window as any, editor = w.__app.editor;
    w.oldView = [new WeakRef(editor), new WeakRef(editor.view.dom)];
    w.__app.setView("outline");
  });
  await expect(page.locator(".editor-pm")).toHaveCount(0);
  await page.evaluate(() => (window as any).__app.setView("script"));
  await expect(line).toHaveText("The ferry turns. Fog.");
  await command(page, "editor.undo");
  await expect(line).toHaveText("The ferry turns.");

  const cdp = await page.context().newCDPSession(page);
  try {
    await expect.poll(async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      return page.evaluate(() => (window as any).oldView.map((ref: WeakRef<object>) => !!ref.deref()));
    }).toEqual([false, false]);
  } finally { await cdp.detach(); }
});

test("an opened document replaces the one in the editor", async () => {
  await page.keyboard.type("old");
  await page.evaluate(() => {
    const app = (window as any).__app;
    const Session = app.session.constructor, Doc = app.session.doc.constructor;
    const doc = Doc.fromScript({ titlePage: [], paragraphs: [{ id: "n1", type: "sceneHeading", runs: [{ text: "EXT. FIELD - DAY" }] }, { id: "n2", type: "action", runs: [{ text: "Grass." }] }] });
    app.setSession(new Session(doc));
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["EXT. FIELD - DAY", "Grass."]);
  await select(page, ["n2", 6]);
  await page.keyboard.type(" Wind.");
  expect(await rows(page)).toEqual([["sceneHeading", "EXT. FIELD - DAY"], ["action", "Grass. Wind."]]);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual([["sceneHeading", "EXT. FIELD - DAY"], ["action", "Grass."]]);
});

test("composed characters (dead keys, input methods) reach the document when composition ends", async () => {
  const [first] = await load(page, [["action", "Caf"]]);
  await select(page, [first!, 3]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "\u00b4", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "\u00e9" });
  await page.keyboard.type(" au lait");
  await expect.poll(() => rows(page)).toEqual([["action", "Caf\u00e9 au lait"]]);
  await expect(page.locator(".editor-t-action")).toHaveText("Caf\u00e9 au lait");
});

test("a composition confirmed just before the script view closes reaches the document", async () => {
  const [first] = await load(page, [["action", "Caf"]]);
  await select(page, [first!, 3]);
  // Hold the editor's 40 ms commit timer, so only the view's teardown can commit the composed letter.
  await page.evaluate(() => {
    const real = window.setTimeout.bind(window);
    (window as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => ms === 40 ? -1 : real(fn, ms, ...rest);
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "´", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "é" });
  expect(await rows(page)).toEqual([["action", "Caf"]]);
  await page.evaluate(() => (window as any).__app.setView("cards"));
  await expect(page.locator(".editor-pm")).toHaveCount(0);
  expect(await rows(page)).toEqual([["action", "Café"]]);
  expect(errors).toEqual([]);
});

test("the input event for Undo leaves a read-only script alone", async () => {
  const [first] = await load(page, [["action", "Nell waits."]]);
  const text = await page.evaluate((id) => {
    const s = (window as any).__app.session;
    s.edit(() => s.doc.insertText(id, 0, "Still, "));
    s.setReadOnly(true);
    document.querySelector(".editor-pm")!.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, cancelable: true }));
    const result = s.script().paragraphs[0].runs.map((r: any) => r.text).join("");
    s.setReadOnly(false);
    return result;
  }, first!);
  expect(text).toBe("Still, Nell waits.");
});

test("dragging text to another paragraph moves only that text and keeps every paragraph ID", async () => {
  const list = await load(page, [["action", "Take this word away."], ["action", "Middle one."], ["action", "Middle two."], ["action", "Put it here:"]]);
  await select(page, [list[0]!, 5], [list[0]!, 15]);
  const point = await page.locator(".editor-p").nth(3).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { x: box.right - 2, y: box.top + box.height / 2 };
  });
  await page.evaluate((point) => {
    const view = (window as any).__app.editor.view;
    view.dragging = { slice: view.state.selection.content(), move: true };
    view.dom.dispatchEvent(new DragEvent("drop", { dataTransfer: new DataTransfer(), clientX: point.x, clientY: point.y, bubbles: true, cancelable: true }));
  }, point);
  expect(await rows(page)).toEqual([["action", "Take away."], ["action", "Middle one."], ["action", "Middle two."], ["action", "Put it here:this word "]]);
  expect(await ids(page)).toEqual(list);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual([["action", "Take this word away."], ["action", "Middle one."], ["action", "Middle two."], ["action", "Put it here:"]]);
});

// Pastes and drops of whole paragraphs into a dual-dialogue block go after the block (pasteTarget), so the
// block is never split. These check what that move touches: the block's own lines, the caret, Undo and drags.
const DUAL_BLOCK: Row[] = [["action", "Before."], ["character", "MARA"], ["dialogue", "No."], ["character", "NELL"], ["dialogue", "Yes."], ["action", "After."]];
const DUAL_SIDES = { 1: { dual: { block: "d1", side: 1 } }, 2: { dual: { block: "d1", side: 1 } }, 3: { dual: { block: "d1", side: 2 } }, 4: { dual: { block: "d1", side: 2 } } };
const PASTED = JSON.stringify({ version: 1, paragraphs: [
  { id: "x1", type: "action", runs: [{ text: "Door opens." }] },
  { id: "x2", type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] },
] });

/** Rows with their dual side, blocks lettered in order of appearance ("a1" is block a, left). */
async function dualRows(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const blocks: string[] = [];
    return (window as any).__app.session.script().paragraphs.map((p: any) => {
      const text = p.runs.map((r: any) => r.text).join("");
      if (!p.dual) return `${p.type}: ${text}`;
      if (!blocks.includes(p.dual.block)) blocks.push(p.dual.block);
      return `${p.type}: ${text} [${"abcdef"[blocks.indexOf(p.dual.block)]}${p.dual.side}]`;
    });
  });
}

async function pasteParagraphs(page: Page): Promise<void> {
  await page.evaluate((json) => (window as any).__app.editor.pasteData(json, "Door opens.\n\nINT. HALL - DAY"), PASTED);
}

/** Drag the selection from `from` to `to` and drop it at `target`, as a move within the editor. */
async function drag(page: Page, from: [string, number], to: [string, number], target: [string, number]): Promise<void> {
  await page.evaluate(({ from, to, target }) => {
    const editor = (window as any).__app.editor, view = editor.view;
    editor.focus();
    editor.setSelection({ paragraphId: target[0], offset: target[1] });
    const box = view.coordsAtPos(view.state.selection.head);
    editor.setSelection({ paragraphId: from[0], offset: from[1] }, { paragraphId: to[0], offset: to[1] });
    view.dragging = { slice: view.state.selection.content(), move: true };
    const point = { clientX: box.left + 0.5, clientY: (box.top + box.bottom) / 2 };
    view.dom.dispatchEvent(new DragEvent("drop", { dataTransfer: new DataTransfer(), ...point, bubbles: true, cancelable: true }));
  }, { from, to, target });
}

test("a paste moved out of a dual block leaves the block's empty last line alone and puts the caret after it", async () => {
  const rows0: Row[] = DUAL_BLOCK.map(([type, text], i) => [type, i === 4 ? "" : text]);
  const list = await load(page, rows0, DUAL_SIDES);
  const before = await dualRows(page);
  await select(page, [list[2]!, 1]);
  await pasteParagraphs(page);
  expect(await dualRows(page)).toEqual([
    "action: Before.", "character: MARA [a1]", "dialogue: No. [a1]", "character: NELL [a2]", "dialogue:  [a2]",
    "action: Door opens.", "sceneHeading: INT. HALL - DAY", "action: After.",
  ]);
  const after = await ids(page);
  expect(list.every((id) => after.includes(id))).toBe(true);
  expect(await selection(page)).toEqual({ anchor: { paragraphId: after[6], offset: 15 }, head: { paragraphId: after[6], offset: 15 } });
  await command(page, "editor.undo");
  expect(await dualRows(page)).toEqual(before);
  expect(await ids(page)).toEqual(list);
});

test("a paste moved out of a dual block at the end of the script goes below its empty last line", async () => {
  const list = await load(page, DUAL_BLOCK.slice(0, 5).map(([type, text], i) => [type, i === 4 ? "" : text]), DUAL_SIDES);
  await select(page, [list[3]!, 2]);
  await pasteParagraphs(page);
  expect(await dualRows(page)).toEqual([
    "action: Before.", "character: MARA [a1]", "dialogue: No. [a1]", "character: NELL [a2]", "dialogue:  [a2]",
    "action: Door opens.", "sceneHeading: INT. HALL - DAY",
  ]);
  const after = await ids(page);
  expect(after.slice(0, 5)).toEqual(list);
  expect((await selection(page)).head).toEqual({ paragraphId: after[6], offset: 15 });
  await command(page, "editor.undo");
  expect(await ids(page)).toEqual(list);
});

test("a paste on the empty last line of a dual block fills that line", async () => {
  const list = await load(page, DUAL_BLOCK.map(([type, text], i) => [type, i === 4 ? "" : text]), DUAL_SIDES);
  await select(page, [list[4]!, 0]);
  await pasteParagraphs(page);
  expect(await dualRows(page)).toEqual([
    "action: Before.", "character: MARA [a1]", "dialogue: No. [a1]", "character: NELL [a2]",
    "action: Door opens.", "sceneHeading: INT. HALL - DAY", "action: After.",
  ]);
  const after = await ids(page);
  expect(after[4]).toBe(list[4]);
  expect((await selection(page)).head).toEqual({ paragraphId: after[5], offset: 15 });
});

test("a paste replacing a selection inside a dual block goes after the block; one running out of it stays in place", async () => {
  let list = await load(page, DUAL_BLOCK, DUAL_SIDES);
  await select(page, [list[2]!, 1], [list[4]!, 1]);
  await pasteParagraphs(page);
  expect(await dualRows(page)).toEqual([
    "action: Before.", "character: MARA [a1]", "dialogue: Nes. [a1]", "action: Door opens.", "sceneHeading: INT. HALL - DAY", "action: After.",
  ]);
  expect((await selection(page)).head).toEqual({ paragraphId: (await ids(page))[4], offset: 15 });
  await command(page, "editor.undo");
  expect(await ids(page)).toEqual(list);

  // Within one line of the block: the rest of that line is the block's own, so the paste still goes after the block.
  list = await load(page, DUAL_BLOCK, DUAL_SIDES);
  await select(page, [list[2]!, 1], [list[2]!, 2]);
  await pasteParagraphs(page);
  expect(await dualRows(page)).toEqual([
    "action: Before.", "character: MARA [a1]", "dialogue: N. [a1]", "character: NELL [a2]", "dialogue: Yes. [a2]",
    "action: Door opens.", "sceneHeading: INT. HALL - DAY", "action: After.",
  ]);

  // From inside the block to past its end: the text after the selection came from outside the block, so it stays
  // after the pasted paragraphs, as with any replaced selection.
  list = await load(page, DUAL_BLOCK, DUAL_SIDES);
  await select(page, [list[2]!, 1], [list[5]!, 2]);
  await pasteParagraphs(page);
  const texts = (await rows(page)).map(([, text]) => text);
  expect(texts).toEqual(["Before.", "MARA", "N", "Door opens.", "INT. HALL - DAY", "ter."]);
  expect((await selection(page)).head).toEqual({ paragraphId: (await ids(page))[4], offset: 15 });
  await command(page, "editor.undo");
  expect(await ids(page)).toEqual(list);
  expect(await rows(page)).toEqual(DUAL_BLOCK);
});

test("dragging paragraphs onto a dual block or its edges moves them after or before it, with nothing lost, in one Undo", async () => {
  const script: Row[] = [...DUAL_BLOCK, ["sceneHeading", "INT. HALL - DAY"], ["action", "Later."]];
  for (const [label, target, expected] of [
    ["middle of a speech", (l: string[]) => [l[2]!, 1], [
      "action: Before.", "character: MARA [a1]", "dialogue: No. [a1]", "character: NELL [a2]", "dialogue: Yes. [a2]",
      "action: After.", "sceneHeading: INT. HALL - DAY", "action: ", "action: Later."]],
    ["end of the block, next to the dragged text", (l: string[]) => [l[4]!, 4], [
      "action: Before.", "character: MARA [a1]", "dialogue: No. [a1]", "character: NELL [a2]", "dialogue: Yes. [a2]",
      "action: After.", "sceneHeading: INT. HALL - DAY", "action: ", "action: Later."]],
    ["start of the block", (l: string[]) => [l[1]!, 0], [
      "action: Before.", "action: After.", "sceneHeading: INT. HALL - DAY", "character: MARA [a1]", "dialogue: No. [a1]",
      "character: NELL [a2]", "dialogue: Yes. [a2]", "action: ", "action: Later."]],
  ] as const) {
    const list = await load(page, script, DUAL_SIDES);
    const before = await dualRows(page);
    await drag(page, [list[5]!, 0], [list[6]!, 15], target(list) as [string, number]);
    expect(await dualRows(page), label).toEqual(expected);
    await command(page, "editor.undo");
    expect(await dualRows(page), `${label}: one Undo`).toEqual(before);
    expect(await ids(page), label).toEqual(list);
  }
});

test("dragging dual lines out of their block, or to its end, keeps every word once, in one Undo", async () => {
  for (const [label, target, expected] of [
    ["out of the block", (l: string[]) => [l[5]!, 6], [
      "action: Before.", "character: MARA [a1]", "dialogue: Ns. [a1]", "action: After.",
      "dialogue: o. [b1]", "character: NELL [b2]", "dialogue: Ye [b2]"]],
    ["to the end of the same block", (l: string[]) => [l[1]!, 2], [
      "action: Before.", "character: MARA [a1]", "dialogue: Ns. [a1]",
      "dialogue: o. [b1]", "character: NELL [b2]", "dialogue: Ye [b2]", "action: After."]],
  ] as const) {
    const list = await load(page, DUAL_BLOCK, DUAL_SIDES);
    const before = await dualRows(page);
    await drag(page, [list[2]!, 1], [list[4]!, 2], target(list) as [string, number]);
    expect(await dualRows(page), label).toEqual(expected);
    await command(page, "editor.undo");
    expect(await dualRows(page), `${label}: one Undo`).toEqual(before);
  }

  // A move running out of the block joins "ter." onto "No"; dropped earlier on that line, the text goes where it
  // was dropped, ahead of "ter.", rather than after the block.
  const list = await load(page, DUAL_BLOCK, DUAL_SIDES);
  const before = await dualRows(page);
  await drag(page, [list[2]!, 2], [list[5]!, 2], [list[2]!, 1]);
  expect((await rows(page)).map(([, text]) => text)).toEqual(["Before.", "MARA", "N", ".", "NELL", "Yes.", "Af", "oter."]);
  await command(page, "editor.undo");
  expect(await dualRows(page)).toEqual(before);
});

test("undo takes back Bold and Make Dual Dialogue, which only change formatting", async () => {
  const list = await load(page, [["action", "Nell waits."], ["character", "MARA"], ["dialogue", "No."], ["character", "NELL"], ["dialogue", "Yes."]]);
  await select(page, [list[0]!, 0], [list[0]!, 4]);
  await page.keyboard.press("Meta+b");
  await expect(page.locator(".editor-t-action strong")).toHaveText("Nell");
  await page.keyboard.press("Meta+z");
  await expect(page.locator(".editor-t-action strong")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs[0].runs)).toEqual([{ text: "Nell waits." }]);
  await page.keyboard.press("Meta+Shift+z");
  await expect(page.locator(".editor-t-action strong")).toHaveText("Nell");

  await select(page, [list[2]!, 1]);
  await command(page, "editor.dualDialogue");
  await expect(page.locator(".editor-dual")).toHaveCount(1);
  await command(page, "editor.undo");
  await expect(page.locator(".editor-dual")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__app.session.script().paragraphs.some((p: any) => p.dual))).toBe(false);
});

test("Enter in a parenthetical moves on to dialogue and keeps the parentheses together", async () => {
  const list = await load(page, [["character", "MARA"], ["dialogue", "No."]]);
  await select(page, [list[1]!, 3]);
  await page.keyboard.press("Tab");
  await page.keyboard.type("beat");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Fine.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("nell");
  await page.keyboard.press("Enter");
  // Tab opens "()", and Enter on it with nothing typed gives the dialogue back.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Go.");
  expect(await rows(page)).toEqual([
    ["character", "MARA"], ["dialogue", "No."], ["parenthetical", "(beat)"], ["dialogue", "Fine."], ["character", "NELL"], ["dialogue", "Go."],
  ]);
});

test("a paste with malformed screenplay JSON inserts only what is valid", async () => {
  const [first] = await load(page, [["action", "Hi."]]);
  await select(page, [first!, 3]);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "ignored");
    data.setData("application/x-screenplay+json", JSON.stringify({ paragraphs: [{ type: "action", runs: [{ text: 5 }] }, { type: "bogus", runs: [] }, { type: "shot", runs: [{ text: "ON THE DOOR" }] }, { type: "action", runs: [{ text: "Still." }] }] }));
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  expect(await rows(page)).toEqual([["action", "Hi."], ["shot", "ON THE DOOR"], ["action", "Still."]]);
});

test("typing with the find bar open on a 3,000-paragraph script stays fast, and Find Next sees the edit", { tag: "@alone" }, async () => {
  const types = ["sceneHeading", "action", "character", "dialogue", "character", "parenthetical", "dialogue", "action"];
  const list = await load(page, Array.from({ length: 3000 }, (_, i): Row => [types[i % types.length]!, `Line ${i} by the door, with enough words to wrap like real action.`]));
  await command(page, "editor.find");
  await page.getByLabel("Find", { exact: true }).fill("door");
  await expect(page.locator(".editor-find-count")).toHaveText("3000 matches");
  await select(page, [list[2500]!, 0]);
  await measureTyping(page, "3,000 matches with Find open", "x".repeat(30));
  // Type a new match and go straight to Find Previous: the search catches up first, so it finds the new one.
  await page.keyboard.type(" door");
  await command(page, "editor.findPrevious");
  expect(await selection(page)).toEqual({ anchor: { paragraphId: list[2500], offset: 31 }, head: { paragraphId: list[2500], offset: 35 } });
  await expect(page.locator(".editor-find-count")).toHaveText("2501 of 3001");
});

test("typing on 3,000 paragraphs with the proofread and scenes panels open stays fast, with no long task after", { tag: "@alone" }, async () => {
  // Long, varied lines with a typo every 40 paragraphs or so, like a real draft.
  const words = ["crosses", "the", "kitchen,", "kettle", "screams", "Bob's", "coat", "hangs", "by", "door", "rain", "beats", "on", "glass", "somewhere", "a", "dog", "barks", "twice"];
  const line = (i: number) => ["Nell", ...Array.from({ length: 36 }, (_, k) => (i % 40 === 1 && k === 5 ? "teh" : words[(i * 7 + k * 3) % words.length]))].join(" ");
  const types = ["sceneHeading", "action", "character", "dialogue", "character", "parenthetical", "dialogue", "action"];
  const text = (type: string, i: number) => type === "sceneHeading" ? `INT. ROOM ${i} - DAY` : type === "character" ? (i % 3 ? "NELL" : "BOB") : type === "parenthetical" ? "(quietly)" : `${line(i)} ${i}.`;
  const list = await load(page, Array.from({ length: 3000 }, (_, i): Row => [types[i % types.length]!, text(types[i % types.length]!, i)]));
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.togglePanel("proofread", true);
    app.togglePanel("navigator", true);
  });
  await expect(page.locator(".proofread-summary")).toContainText("suggestion", { timeout: 15_000 });
  await select(page, [list[2497]!, 4]);
  // Warm the editor and let first-open scans, pagination and panel mounting settle before measuring
  // steady-state typing.
  await page.keyboard.type("warmup");
  await page.keyboard.press("Meta+z");
  await select(page, [list[2497]!, 4]);
  await page.waitForTimeout(1100);
  await measureTyping(page, "Proofreading and scenes open", "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz", 1500);
});

test("a composition that commits after a co-writer's edit replaces the text it was typed over", async () => {
  const [first, second] = await load(page, [["action", "abcdef"], ["action", "Second."]]);
  await select(page, [first!, 3], [first!, 4]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
  // While the input method is open, a co-writer types before the composition and in the next paragraph.
  await page.evaluate(([a, b]) => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.insertText(a, 0, "REMOTE "), "peer");
    doc.ydoc.transact(() => doc.insertText(b, 0, "Then a "), "peer");
  }, [first!, second!]);
  expect(await page.evaluate(() => (window as any).__app.editor.view.composing)).toBe(true);
  await cdp.send("Input.insertText", { text: "é" });
  await expect.poll(() => rows(page)).toEqual([["action", "REMOTE abcéef"], ["action", "Then a Second."]]);
  await expect(page.locator(".editor-t-action")).toHaveText(["REMOTE abcéef", "Then a Second."]);
  // The caret is after the committed text.
  await page.keyboard.type("!");
  expect((await rows(page))[0]).toEqual(["action", "REMOTE abcé!ef"]);
});

test("an empty read-only script is drawn as one line and never written to", async () => {
  const count = () => page.evaluate(() => (window as any).__app.session.doc.paragraphs().length);
  await page.evaluate(() => {
    const app = (window as any).__app;
    const session = new app.session.constructor(new app.session.doc.constructor());
    session.setReadOnly(true);
    app.setSession(session);
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveCount(1);
  await page.waitForTimeout(100);
  expect(await count()).toBe(0);
  // The host's script arrives, then the host empties it: still nothing written here.
  await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.insertParagraph(0, { type: "action", runs: [{ text: "From the host." }] }), "peer");
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["From the host."]);
  await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.body.delete(0, doc.body.length), "peer");
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText([""]);
  await page.waitForTimeout(100);
  expect(await count()).toBe(0);
  // Writable again: the script gets its first line.
  await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
  await expect.poll(count).toBe(1);
  await page.evaluate(() => (window as any).__app.editor.focus());
  await page.keyboard.type("Typed.");
  expect(await rows(page)).toEqual([["action", "Typed."]]);
});

test("Undo in a text field outside the script leaves the script alone", async () => {
  const [first] = await load(page, [["action", "Nell waits."]]);
  await select(page, [first!, 11]);
  await page.keyboard.type(" Rain.");
  await command(page, "editor.find");
  const input = page.getByLabel("Find", { exact: true });
  await input.fill("rain");
  await input.press("Meta+z");
  expect(await rows(page)).toEqual([["action", "Nell waits. Rain."]]);
  // Edit > Undo from the menu, with the field still focused, does nothing either.
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual([["action", "Nell waits. Rain."]]);
  await expect(input).toBeFocused();
  // Back in the script, Undo takes the typing back.
  await page.evaluate(() => (window as any).__app.editor.focus());
  await page.keyboard.press("Meta+z");
  expect(await rows(page)).toEqual([["action", "Nell waits."]]);
});

test("the page is drawn with the script's own layout and the chosen paper", async () => {
  await page.evaluate(() => {
    const app = (window as any).__app;
    const spec = (name: string, attrs: [string, string][]) => ({ name, attrs, children: [] });
    app.session.doc.load({
      titlePage: [],
      paragraphs: [{ id: "h", type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] }, { id: "a", type: "action", runs: [{ text: "Nell waits." }] }],
      fdx: {
        rootAttrs: [], contentAttrs: [], before: [],
        after: [
          { name: "ElementSettings", attrs: [["Type", "Action"]], children: [spec("ParagraphSpec", [["LeftIndent", "2.00"], ["RightIndent", "7.00"], ["SpaceBefore", "24"]])] },
          spec("PageLayout", [["TopMargin", "108"], ["BottomMargin", "72"]]),
        ],
      },
    });
  });
  const measure = () => page.evaluate(() => {
    const zoom = Number(getComputedStyle(document.querySelector(".editor-view")!).getPropertyValue("--editor-zoom"));
    const inch = 96 * zoom;
    const action = getComputedStyle(document.querySelector(".editor-t-action")!);
    const sheet = getComputedStyle(document.querySelector(".editor-sheet")!);
    const round = (px: string) => Math.round((parseFloat(px) / inch) * 100) / 100;
    return { left: round(action.marginLeft), width: round(action.width), above: Math.round(parseFloat(action.marginTop) / (16 * zoom)), top: round(sheet.paddingTop), paper: round(sheet.width) };
  });
  expect(await measure()).toEqual({ left: 2, width: 5, above: 2, top: 1.5, paper: 8.5 });
  await page.evaluate(() => (window as any).__app.setSetting("print.paper", "a4"));
  await expect.poll(async () => (await measure()).paper).toBe(8.27);
  await page.evaluate(() => (window as any).__app.setSetting("print.paper", "letter"));
});

test("a note's highlight reaches out sideways only, never over the line below", async () => {
  await load(page, [["note", "Boneyard idea."], ["lyrics", "La la la."]]);
  const shadow = await page.locator(".editor-t-note").evaluate((element) => getComputedStyle(element).boxShadow);
  const lengths = [...shadow.matchAll(/(-?[\d.]+)px/g)].map((match) => Number(match[1]));
  expect(lengths.length % 4).toBe(0);
  for (let i = 0; i < lengths.length; i += 4) {
    expect(lengths[i + 1], "vertical offset").toBe(0);
    expect(lengths[i + 3], "spread").toBe(0);
  }
});

test("a fix applied through the editor keeps the replaced text's formatting", async () => {
  const [first] = await load(page, [["action", ""]]);
  await page.evaluate((id) => {
    const app = (window as any).__app;
    app.session.edit(() => app.session.doc.insertText(id, 0, "Teh dog.", { bold: true }));
    app.editor.replaceText(id, 0, 3, "The");
  }, first!);
  expect(await page.evaluate((id) => (window as any).__app.session.doc.paragraph(id).runs, first!)).toEqual([{ text: "The dog.", bold: true }]);
  await expect(page.locator(".editor-t-action strong")).toHaveText("The dog.");
});

test("a composition commits in the right place when a co-writer deletes, splits or types around it", async () => {
  // [co-writer's change during the composition, the rows after "é" commits over "d" (or at the caret)]
  const cases: { name: string; collapsed?: boolean; peer: string; expected: Row[] }[] = [
    { name: "deletes before", peer: "doc.deleteText(a, 0, 2)", expected: [["action", "céef"], ["action", "Second."]] },
    { name: "splits before", peer: "doc.splitParagraph(a, 1)", expected: [["action", "a"], ["action", "bcéef"], ["action", "Second."]] },
    { name: "types after", peer: "doc.insertText(a, 5, \"X\")", expected: [["action", "abcéeXf"], ["action", "Second."]] },
    { name: "deletes the replaced letter", peer: "doc.deleteText(a, 3, 1)", expected: [["action", "abcéef"], ["action", "Second."]] },
    { name: "deletes the paragraph before", peer: "doc.mergeWithPrevious(b)", expected: [["action", "abcéefSecond."]] },
    { name: "deletes after a caret", collapsed: true, peer: "doc.deleteText(a, 3, 2)", expected: [["action", "abcéf"], ["action", "Second."]] },
  ];
  for (const { name, collapsed, peer, expected } of cases) {
    const [first, second] = await load(page, [["action", "abcdef"], ["action", "Second."]]);
    await select(page, [first!, 3], [first!, collapsed ? 3 : 4]);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
    await page.evaluate(([a, b, change]) => {
      const doc = (window as any).__app.session.doc;
      doc.ydoc.transact(() => new Function("doc", "a", "b", change!)(doc, a, b), "peer");
    }, [first!, second!, peer]);
    await cdp.send("Input.insertText", { text: "é" });
    await expect.poll(() => rows(page), name).toEqual(expected);
    await expect(page.locator(".editor-pm > .editor-p"), name).toHaveText(expected.map(([, text]) => text));
    await cdp.detach();
  }
});

test("a composition replaces the drawn letters when one co-writer's deletion before it is split by another's typing", async () => {
  const [first] = await load(page, [["action", "abcdef"], ["action", "Second."]]);
  await select(page, [first!, 2], [first!, 4]);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
    await page.evaluate((a) => {
      const doc = (window as any).__app.session.doc;
      const peer = (client: number) => {
        const ydoc = new doc.ydoc.constructor();
        ydoc.clientID = client;
        const copy = new doc.constructor(ydoc, { repair: false });
        copy.applyUpdate(doc.encodeState());
        return copy;
      };
      // One co-writer deletes "ab"; another, before hearing of it, types Z between a and b. The deleted letters
      // arrive first and are then split around Z.
      const deleter = peer(9001), typer = peer(9002);
      typer.body.insert(typer.range(a).start + 1, "Z");
      deleter.body.delete(deleter.range(a).start, 2);
      doc.applyUpdate(deleter.encodeState(), "peer");
      doc.applyUpdate(typer.encodeState(), "peer");
    }, first!);
    expect(await page.evaluate(() => (window as any).__app.editor.view.composing)).toBe(true);
    await cdp.send("Input.insertText", { text: "é" });
    await expect.poll(() => rows(page)).toEqual([["action", "Zéef"], ["action", "Second."]]);
    await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["Zéef", "Second."]);
  } finally {
    await cdp.detach();
  }
});

test("a repeated paragraph keeps its text with a new ID, the writer is told, and a read-only window leaves it to its writers", async () => {
  const [first] = await load(page, [["sceneHeading", "INT. ONE - DAY"], ["action", "Two."]]);
  const problems = () => page.evaluate(() => (window as any).__app.session.doc.validate().length);
  const copy = (id: string, text: string) => page.evaluate(([id, text]) => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.insertParagraph(2, { id, type: "sceneHeading", sceneId: id, runs: [{ text }] }), "peer");
  }, [id, text]);
  // A writer's window gives the later copy new IDs at once, keeps its text and says so.
  await copy(first!, "INT. ONE - DAY");
  expect(await problems()).toBe(0);
  expect(await rows(page)).toEqual([["sceneHeading", "INT. ONE - DAY"], ["action", "Two."], ["sceneHeading", "INT. ONE - DAY"]]);
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["INT. ONE - DAY", "Two.", "INT. ONE - DAY"]);
  await expect(page.getByText(/Co-writers moved "INT. ONE - DAY" at the same time/)).toBeVisible();
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  await copy(first!, "INT. AGAIN - DAY");
  expect(await problems()).toBe(1);
  // Writable again: it repairs, and every copy is still there.
  await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
  expect(await problems()).toBe(0);
  expect((await rows(page)).map(([, text]) => text)).toEqual(["INT. ONE - DAY", "Two.", "INT. AGAIN - DAY", "INT. ONE - DAY"]);
});

test("a read-only window shows a line that lost its ID, and Find can search for its text", async () => {
  // A writer's undo can put back a line break whose ID did not come back; a read-only window draws it until a
  // writer's repair arrives, and the caret there asks for the paragraph by its empty ID.
  await load(page, [["action", "One."], ["action", "Two."]]);
  await page.evaluate(() => (window as any).__app.session.setReadOnly(true));
  await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.body.insert(doc.body.length, "\nLoose."), "peer");
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText(["One.", "Two.", "Loose."]);
  // Find takes its search from the selection there.
  await select(page, ["", 0], ["", 5]);
  await command(page, "editor.find");
  await expect(page.getByLabel("Find", { exact: true })).toHaveValue("Loose");
  expect(await page.evaluate(() => (window as any).__app.session.doc.validate().length)).toBe(1);
  // Writable again: the line gets an ID and keeps its text.
  await page.evaluate(() => (window as any).__app.session.setReadOnly(false));
  expect(await page.evaluate(() => (window as any).__app.session.doc.validate().length)).toBe(0);
  expect((await rows(page)).map(([, text]) => text)).toEqual(["One.", "Two.", "Loose."]);
});

test("a composition keeps a co-writer's text typed inside the range it replaces", async () => {
  // Sol's case: "cd" is composed over while a co-writer types REMOTE between c and d.
  // [replaced from, to, where REMOTE goes, the result]
  for (const [from, to, at, expected] of [[2, 4, 3, "abéREMOTEef"], [1, 5, 3, "aéREMOTEf"]] as const) {
    const [first] = await load(page, [["action", "abcdef"], ["action", "Second."]]);
    await select(page, [first!, from], [first!, to]);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
      await page.evaluate(([a, at]) => {
        const doc = (window as any).__app.session.doc;
        doc.ydoc.transact(() => doc.insertText(a, at, "REMOTE"), "peer");
      }, [first!, at] as const);
      expect(await page.evaluate(() => (window as any).__app.editor.view.composing)).toBe(true);
      await cdp.send("Input.insertText", { text: "é" });
      await expect.poll(() => rows(page)).toEqual([["action", expected], ["action", "Second."]]);
      await expect(page.locator(".editor-pm > .editor-p")).toHaveText([expected, "Second."]);
      // The caret is right after the committed text, before the co-writer's.
      await page.keyboard.type("!");
      expect((await rows(page))[0]![1]).toBe(expected.replace("é", "é!"));
    } finally {
      await cdp.detach();
    }
  }
});

/** Leave `text` as the whole script with no line break, as a co-writer deleting every paragraph while this writer typed does; returns the ID it is read with. */
async function loadOpen(page: Page, text: string): Promise<string> {
  await load(page, [["action", text]]);
  await page.evaluate(() => {
    const doc = (window as any).__app.session.doc;
    doc.ydoc.transact(() => doc.body.delete(0, 1), "peer");
  });
  await expect(page.locator(".editor-pm > .editor-p")).toHaveText([text]);
  expect(await page.evaluate(() => (window as any).__app.session.doc.body.toString())).toBe(text);
  return (await ids(page))[0]!;
}

test("typing and a composition as the first edit of text with no line break land where they are drawn", async () => {
  // Typing: the line break the first edit adds must not shift where the letter goes.
  for (const [at, expected] of [[0, "!abcd"], [2, "ab!cd"], [4, "abcd!"]] as const) {
    const id = await loadOpen(page, "abcd");
    await select(page, [id, at]);
    await page.keyboard.type("!");
    await expect.poll(() => rows(page), `typing at ${at}`).toEqual([["general", expected]]);
    await expect(page.locator(".editor-pm > .editor-p")).toHaveText([expected]);
    expect(await ids(page), `typing at ${at}`).toEqual([id]);
    await page.keyboard.type("?");
    expect((await rows(page))[0]![1], `typing at ${at}`).toBe(expected.replace("!", "!?"));
    // Undo takes the typing back and leaves the line break and the ID.
    await page.evaluate(() => (window as any).__app.session.undo.undo());
    expect(await rows(page), `undo at ${at}`).toEqual([["general", "abcd"]]);
    expect(await ids(page), `undo at ${at}`).toEqual([id]);
  }
  // Sol's case: "bc" is composed over while a co-writer types X between b and c. The replaced letters are deleted
  // in two ranges, and the first deletion is this text's first edit.
  // [replaced from, to, where X goes in the body, the result]
  for (const [from, to, at, expected] of [[1, 3, 2, "aéXd"], [0, 4, 2, "éX"], [2, 2, 1, "aXbécd"]] as const) {
    const name = `${from}-${to} X at ${at}`;
    const id = await loadOpen(page, "abcd");
    await select(page, [id, from], [id, to]);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
      await page.evaluate((at) => {
        const doc = (window as any).__app.session.doc;
        doc.ydoc.transact(() => doc.body.insert(at, "X"), "peer");
      }, at);
      expect(await page.evaluate(() => (window as any).__app.editor.view.composing), name).toBe(true);
      await cdp.send("Input.insertText", { text: "é" });
      await expect.poll(() => rows(page), name).toEqual([["general", expected]]);
      await expect(page.locator(".editor-pm > .editor-p"), name).toHaveText([expected]);
      expect(await ids(page), name).toEqual([id]);
      await page.keyboard.type("!");
      expect((await rows(page))[0]![1], name).toBe(expected.replace("é", "é!"));
    } finally {
      await cdp.detach();
    }
  }
});

test("a composition in a first paragraph with a co-writer's text before its line break commits where it is drawn", async () => {
  // A co-writer's typing can be left before the first paragraph's line break (a scene moved away while they typed in
  // it). It is drawn as the start of that paragraph, and composed text lands where it is drawn.
  const shown = "NEW INT. A - DAY";
  // [replaced from, to, a co-writer's change during the composition, the first row after "é" commits]
  const cases: [number, number, string, string][] = [
    [2, 2, "", "NEéW INT. A - DAY"],
    [4, 4, "", "NEW éINT. A - DAY"],
    [8, 8, "", "NEW INT.é A - DAY"],
    [2, 6, "", "NEéT. A - DAY"],
    [0, 16, "", "é"],
    [2, 6, "doc.insertText(a, 0, \"R \")", "R NEéT. A - DAY"],
    [9, 10, "doc.insertText(a, 1, \"R\")", "NREW INT. é - DAY"],
  ];
  for (const [from, to, peer, expected] of cases) {
    const name = `${from}-${to} ${peer}`;
    const [first, second] = await load(page, [["action", "INT. A - DAY"], ["action", "Two."]]);
    await page.evaluate(() => {
      const doc = (window as any).__app.session.doc;
      doc.ydoc.transact(() => doc.body.insert(0, "NEW "), "peer");
    });
    await expect(page.locator(".editor-pm > .editor-p"), name).toHaveText([shown, "Two."]);
    await select(page, [first!, from], [first!, to]);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
      if (peer) {
        await page.evaluate(([a, b, change]) => {
          const doc = (window as any).__app.session.doc;
          doc.ydoc.transact(() => new Function("doc", "a", "b", change!)(doc, a, b), "peer");
        }, [first!, second!, peer]);
      }
      await cdp.send("Input.insertText", { text: "é" });
      await expect.poll(() => rows(page), name).toEqual([["action", expected], ["action", "Two."]]);
      await expect(page.locator(".editor-pm > .editor-p"), name).toHaveText([expected, "Two."]);
      // The caret is right after the committed text.
      await page.keyboard.type("!");
      expect((await rows(page))[0]![1], name).toBe(expected.replace("é", "é!"));
      expect(await ids(page), name).toEqual([first, second]);
    } finally {
      await cdp.detach();
    }
  }
});

test("a co-writer's edit that arrives just after the input method confirms its text keeps the composed text", async () => {
  // The composed text is confirmed (compositionend) but reaches the engine only a moment later (40 ms). A co-writer's
  // change in that window, in the other paragraph or the same one, must not redraw it away. The page applies the
  // change itself, a set time after compositionend, so it always lands inside the window.
  const cases = [
    ["other", 0, ["abcé", "R Second."]],
    ["same", 0, ["R abcé", "Second."]],
    ["same", 30, ["R abcé", "Second."]],
  ] as const;
  for (const [target, delay, expected] of cases) {
    const name = `${target} after ${delay} ms`;
    const [first, second] = await load(page, [["action", "abc"], ["action", "Second."]]);
    await select(page, [first!, 3]);
    await page.evaluate(([a, b, target, delay]) => {
      const doc = (window as any).__app.session.doc;
      const peer = () => doc.ydoc.transact(() => doc.insertText(target === "same" ? a : b, 0, "R "), "peer");
      window.addEventListener("compositionend", () => setTimeout(peer, delay), { once: true, capture: true });
    }, [first!, second!, target, delay] as const);
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.imeSetComposition", { text: "é", selectionStart: 1, selectionEnd: 1 });
      await cdp.send("Input.insertText", { text: "é" });
      await expect.poll(() => rows(page), name).toEqual(expected.map((text) => ["action", text]));
      await expect(page.locator(".editor-pm > .editor-p"), name).toHaveText([...expected]);
      // Undo takes back the composed text only; the co-writer's text stays.
      await page.keyboard.press("Meta+z");
      await expect.poll(() => rows(page), name).toEqual(expected.map((text) => ["action", text.replace("é", "")]));
      await page.keyboard.press("Meta+Shift+z");
      await expect.poll(() => rows(page), name).toEqual(expected.map((text) => ["action", text]));
      // Typing goes on after the composed text.
      await select(page, [first!, expected[0].length]);
      await page.keyboard.type("Z");
      expect((await rows(page))[0]![1], name).toBe(`${expected[0]}Z`);
    } finally {
      await cdp.detach();
    }
  }
});

test("Option+Delete and Command+Delete remove a word or a line, forward and back, as one Undo each", async () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", accent = "cafe\u0301";
  /** [text, caret, key, text after, caret after] */
  const cases: [string, number, string, string, number][] = [
    ["She sits down beside him", 24, "Alt+Backspace", "She sits down beside ", 21],
    ["She sits down beside him", 13, "Alt+Backspace", "She sits  beside him", 9],
    ["She sits down beside him", 24, "Meta+Backspace", "", 0],
    ["She sits down beside him", 9, "Meta+Backspace", "down beside him", 0],
    ["She sits down beside him", 4, "Alt+Delete", "She  down beside him", 4],
    ["She sits down beside him", 9, "Control+k", "She sits ", 9],
    [`A ${family}`, 2 + family.length, "Alt+Backspace", "A ", 2],
    [`${family} waits`, 0, "Alt+Delete", " waits", 0],
    [`One ${accent}`, 4 + accent.length, "Alt+Backspace", "One ", 4],
    [`One ${accent} ${family}`, 4, "Control+k", "One ", 4],
  ];
  for (const revising of [false, true]) {
    if (revising) await command(page, "revisions.mode");
    for (const [text, caret, key, after, at] of cases) {
      const label = `${key} at ${caret} in "${text}"${revising ? ", Revision Mode" : ""}`;
      const [, id] = await load(page, [["action", "Above."], ["action", text]]);
      await select(page, [id!, caret]);
      await page.keyboard.press(key);
      expect(await rows(page), label).toEqual([["action", "Above."], ["action", after]]);
      expect((await selection(page)).head, label).toEqual({ paragraphId: id, offset: at });
      const marks = await page.evaluate((id) => ((window as any).__app.session.doc.paragraph(id).fdx?.after ?? []).map((node: any) => node.attrs[0][1]), id!);
      expect(marks, label).toEqual(revising ? [String(at)] : []);
      await command(page, "editor.undo");
      expect((await rows(page))[1], label).toEqual(["action", text]);
    }
  }

  // The word before the caret goes, not the same word after it: the deletion mark shows which.
  const [first, line, last] = await load(page, [["action", "One two."], ["action", "go go now"], ["action", "Three four."]]);
  await select(page, [line!, 3]);
  await page.keyboard.press("Alt+Backspace");
  const deleted = () => page.evaluate((id) => (window as any).__app.session.doc.paragraph(id).fdx.after.map((node: any) => node.attrs[0][1]), line!);
  expect([(await rows(page))[1], await deleted()]).toEqual([["action", "go now"], ["0"]]);
  // Right beside a deletion mark.
  await expect(page.locator(".editor-pm .rev-del")).toHaveCount(1);
  await page.keyboard.press("Alt+Delete");
  expect([(await rows(page))[1], await deleted()]).toEqual([["action", " now"], ["0"]]);

  // Over a selection the key deletes the selection, and at the edge of a line it joins two lines.
  await select(page, [first!, 4], [line!, 1]);
  await page.keyboard.press("Alt+Backspace");
  expect(await rows(page)).toEqual([["action", "One now"], ["action", "Three four."]]);
  await select(page, [last!, 0]);
  await page.keyboard.press("Meta+Backspace");
  expect(await rows(page)).toEqual([["action", "One nowThree four."]]);
  for (const [key, at] of [["Alt+Delete", 8], ["Control+k", 8], ["Alt+Backspace", 0]] as const) {
    const lines = await load(page, [["action", "One two."], ["action", "Three."]]);
    await select(page, [lines[at ? 0 : 1]!, at]);
    await page.keyboard.press(key);
    expect(await rows(page), key).toEqual([["action", "One two.Three."]]);
    await select(page, [lines[0]!, 4], [lines[0]!, 7]);
    await page.keyboard.press(key);
    expect(await rows(page), `${key} over a selection`).toEqual([["action", "One .Three."]]);
  }
});

test("Return keeps a name, location or time that is complete, though a longer one starts with it", async () => {
  const [, , , , , last] = await load(page, [
    ["sceneHeading", "INT. KITCHEN - DAY TWO"], ["character", "MAYA'S MOTHER"], ["dialogue", "Hi."],
    ["sceneHeading", "INT. KITCHEN HALLWAY - DAY"], ["character", "MAYA"], ["dialogue", "Hi."],
  ]);
  const editor = page.locator(".editor-pm");
  await select(page, [last!, 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("maya");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["MAYA'S MOTHER"]);
  await expect(page.locator(".editor-smarttype li.on")).toHaveCount(0);
  await expect(editor).not.toHaveAttribute("aria-activedescendant");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Line");
  expect((await rows(page)).slice(6)).toEqual([["character", "MAYA"], ["dialogue", "Line"]]);
  // The arrows still reach the longer one.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("maya");
  await page.keyboard.press("ArrowUp");
  await expect(editor).toHaveAttribute("aria-activedescendant", "editor-smarttype-item-0");
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(-2)).toEqual([["character", "MAYA'S MOTHER"], ["dialogue", ""]]);
  // An unfinished name still takes the first suggestion, though the line itself now reads as one.
  await page.evaluate(() => (window as any).__app.editor.setElementType("sceneHeading"));
  await page.keyboard.type("int. kitchen - day");
  await expect(page.locator(".editor-smarttype li")).toHaveText(["DAY TWO"]);
  await page.keyboard.press("Enter");
  expect((await rows(page)).slice(-2)).toEqual([["sceneHeading", "INT. KITCHEN - DAY"], ["action", ""]]);
});

test("the SmartType list opens above a line at the bottom of the window and follows it as the page scrolls", async () => {
  const names = ["MARA", "MARCUS", "MARGE", "MARLON", "MARTIN"];
  const list = await load(page, [...Array.from({ length: 12 }, () => names.map((name): Row => ["character", name])).flat(), ["action", "End."]]);
  await select(page, [list.at(-1)!, 4]);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("ma");
  const places = () => page.evaluate(() => {
    const editor = (window as any).__app.editor, caret = editor.view.coordsAtPos(editor.view.state.selection.head);
    const popup = document.querySelector(".editor-smarttype")!.getBoundingClientRect(), area = document.querySelector(".editor-scroll")!.getBoundingClientRect();
    return { above: Math.floor(caret.top - popup.bottom), inside: popup.top >= area.top && popup.bottom <= area.bottom && popup.right <= innerWidth };
  });
  await expect(page.locator(".editor-smarttype li")).toHaveCount(5);
  expect(await places()).toEqual({ above: expect.closeTo(4, 0), inside: true });
  await page.locator(".editor-scroll").evaluate((scroll) => { scroll.scrollTop += 20; });
  await expect.poll(async () => (await places()).above).toBeCloseTo(4, 0);
  // Out of sight, the list closes, so Return cannot pick a name nobody sees.
  await page.locator(".editor-scroll").evaluate((scroll) => { scroll.scrollTop = 0; });
  await expect(page.locator(".editor-smarttype")).toHaveCount(0);
});

test("Find and Replace take one row each beside the sidebar in a small window", async () => {
  await load(page, [["action", "Maya waits. Maya sits."]]);
  await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 700));
  try {
    await page.evaluate(() => (window as any).__app.togglePanel("navigator", true));
    await command(page, "editor.replace");
    await page.getByLabel("Find", { exact: true }).fill("maya");
    await expect(page.locator(".editor-find-count")).toHaveText("2 matches");
    const rows = page.locator(".editor-find-row");
    await expect.poll(() => rows.evaluateAll((all) => all.map((row) => {
      const middles = [...row.children].filter((el) => el.checkVisibility() && el.getBoundingClientRect().width).map((el) => { const box = el.getBoundingClientRect(); return box.top + box.height / 2; });
      return Math.max(...middles) - Math.min(...middles) < 8;
    }))).toEqual([true, true]);
    await page.keyboard.press("Escape");
  } finally { await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 860)); }
});

test("after the last match is replaced the keyboard stays in the Find bar, and Escape closes it from any control", async () => {
  await load(page, [["action", "Maya waits. Maya sits."]]);
  const bar = page.locator(".editor-find");
  await command(page, "editor.replace");
  await page.getByLabel("Find", { exact: true }).fill("maya");
  await expect(page.locator(".editor-find-count")).toHaveText("2 matches");
  await page.getByLabel("Replace with").fill("Nora");
  await page.getByRole("button", { name: "Replace all" }).click();
  await expect(page.getByLabel("Replace with")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
  await page.keyboard.type("Z");
  expect((await rows(page))[0]![1]).toContain("Z");

  await command(page, "editor.replace");
  await page.getByLabel("Find", { exact: true }).fill("waits");
  await expect(page.locator(".editor-find-count")).toHaveText("1 match");
  await command(page, "editor.findNext");
  await bar.locator(".button", { hasText: /^Replace$/ }).click();
  await expect(page.getByLabel("Replace with")).toBeFocused();
  await page.getByLabel("Match case").focus();
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
});

test("typing in Find marks the matches once it pauses, and Return searches at once", async () => {
  await load(page, [["action", "the light the"]]);
  await command(page, "editor.find");
  await page.getByLabel("Find", { exact: true }).focus();
  const drawn = await page.evaluate(async () => {
    const editor = (window as any).__app.editor, draw = editor.setDecorations.bind(editor), counts: number[] = [];
    editor.setDecorations = (source: string, list: unknown[], ...rest: unknown[]) => { if (source === "find") counts.push(list.length); draw(source, list, ...rest); };
    const input = document.activeElement as HTMLInputElement, set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const query of ["t", "th", "the"]) {
      set.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const waiting = [...counts];
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { waiting, counts };
  });
  expect(drawn).toEqual({ waiting: [], counts: [2] });
  await page.keyboard.press("End");
  await page.keyboard.type(" l");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-find-count")).toHaveText("1 of 1");
});

test("when a co-writer removes the caret's line, typing starts a new line and leaves the one above alone", async () => {
  // A real update from another copy of the script, as a co-writer's arrives.
  const peer = (change: string, ...ids: string[]) => page.evaluate(({ change, ids }) => {
    const { doc } = (window as any).__app.session, copy = doc.constructor.fromUpdate(doc.encodeState());
    new Function("doc", "a", "b", change)(copy, ...ids);
    doc.applyUpdate(copy.encodeState(), "remote");
    copy.ydoc.destroy();
  }, { change, ids });
  const script: Row[] = [["sceneHeading", "INT. ROOM - DAY"], ["action", "She waits."], ["action", "Later."]];
  const start = async (row = 1, offset = 4) => {
    const list = await load(page, script);
    await select(page, [list[row]!, offset]);
    return list;
  };
  const toast = page.locator(".toast", { hasText: "A co-writer removed the line you were on." });

  let [, line] = await start();
  await peer("doc.deleteParagraph(a)", line!);
  await expect(toast).toHaveCount(1);
  expect(await rows(page), "nothing is added before the writer types").toEqual([script[0], script[2]]);
  await page.keyboard.type("lost words");
  expect(await rows(page)).toEqual([script[0], ["action", "lost words"], script[2]]);
  await command(page, "editor.undo");
  expect(await rows(page)).toEqual([script[0], script[2]]);

  // Pasted text, and text from an input method.
  [, line] = await start();
  await peer("doc.deleteParagraph(a)", line!);
  await page.evaluate(() => (window as any).__app.editor.pasteData(undefined, "pasted"));
  expect(await rows(page)).toEqual([script[0], ["action", "pasted"], script[2]]);
  const cdp = await page.context().newCDPSession(page);
  for (const during of [false, true]) {
    [, line] = await start();
    if (!during) await peer("doc.deleteParagraph(a)", line!);
    await cdp.send("Input.imeSetComposition", { text: "e", selectionStart: 1, selectionEnd: 1 });
    if (during) await peer("doc.deleteParagraph(a)", line!);
    await cdp.send("Input.insertText", { text: "é" });
    await expect.poll(() => rows(page), during ? "removed during a composition" : "composed after").toEqual([script[0], ["action", "é"], script[2]]);
  }
  await cdp.detach();

  // The first line of the script.
  const [heading] = await start(0);
  await peer("doc.deleteParagraph(a)", heading!);
  await page.keyboard.type("x");
  expect(await rows(page)).toEqual([["action", "x"], script[1], script[2]]);

  // Omit Scene puts the OMITTED heading where the scene was.
  const [, , last] = await start(2);
  await peer("const at = doc.indexOf(a); doc.deleteParagraph(a); doc.insertParagraph(at, { type: 'sceneHeading', runs: [{ text: 'OMITTED' }] })", last!);
  await page.keyboard.type("y");
  expect((await rows(page)).filter(([, text]) => text !== "y")).toEqual([script[0], script[1], ["sceneHeading", "OMITTED"]]);
  expect(await rows(page)).toContainEqual(["action", "y"]);

  // Delete was meant for the line that went. A caret the writer has moved, and one whose text was only joined onto the line above, type where they are.
  [, line] = await start();
  await peer("doc.deleteParagraph(a)", line!);
  await page.keyboard.press("Backspace");
  expect(await rows(page)).toEqual([script[0], script[2]]);
  await page.keyboard.type("!");
  expect((await rows(page))[0]).toEqual(["sceneHeading", "INT. ROOM - DAY!"]);
  [, line] = await start(1, 10);
  await peer("doc.mergeWithPrevious(a)", line!);
  await page.keyboard.type("!");
  expect(await rows(page)).toEqual([["sceneHeading", "INT. ROOM - DAYShe waits.!"], script[2]]);

  // Without the keyboard in the script, nothing happens to it.
  [, line] = await start();
  await expect(toast).toHaveCount(0, { timeout: 15_000 });
  await command(page, "editor.find");
  await peer("doc.deleteParagraph(a)", line!);
  await page.keyboard.type("q");
  expect(await rows(page)).toEqual([script[0], script[2]]);
  await expect(toast).toHaveCount(0);
});
