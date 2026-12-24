// Write, Print Preview and the exported PDF show the same lines: the same words in the same columns, the same line and
// page ends, the same (MORE) and (CONT'D), and revision marks beside the same lines. Each surface is read as a grid of
// printed characters, from where the characters are drawn, so a space or a line end one of them loses shows up here.
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { paginate } from "@screenplay/engine";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { close, launch, runCommand } from "./helpers.ts";

/** The width of one printed character, in inches (engine layout.ts). */
const PITCH = 7.0225 / 72;
const MARK_COLUMN = 7.75;

type Run = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; note?: boolean; fdx?: Record<string, string> };
const blue = { RevisionID: "1" }, pink = { RevisionID: "2" }, tag = { TagNumber: "4" };
const words = (count: number, word = "Sentence") => Array.from({ length: count }, (_, i) => `${word} ${i} is right here.`).join(" ");

/** Every case that has made the three surfaces differ. */
function script() {
  let n = 0;
  const p = (type: string, runs: string | Run[], extra: object = {}) => ({ id: `p${n++}`, type, runs: typeof runs === "string" ? [{ text: runs }] : runs, ...extra });
  const speech = (cue: string, text: string | Run[]) => [p("character", cue), p("dialogue", text)];
  const dual = (side: 1 | 2) => ({ dual: { block: "b1", side } });
  return [
    p("sceneHeading", "INT. BOAT HOUSE - NIGHT", { sceneNumber: "1" }),
    // Runs that start and end with the space between two words: tags, styles, revisions, a note.
    p("action", [{ text: "Kit swings a " }, { text: "flashlight", fdx: tag }, { text: " at the " }, { text: "canvas bag", bold: true, fdx: tag }, { text: " from " }, { text: "the ", italic: true },
      { text: "ferry", underline: true }, { text: " and " }, { text: "waits", fdx: blue }, { text: " for an answer that " }, { text: "never", bold: true, italic: true }, { text: " comes back over the water." }]),
    p("action", [{ text: "The rope is wet." }, { text: " Check with props.", note: true }]),
    ...speech("Kit", "Is anybody out there?"),
    p("action", "A light moves on the far shore."),
    ...speech("Kit", "I can see you."),
    p("action", "Nothing."),
    ...speech("Kit (V.O.)", "I should have gone home."),
    p("action", "The light goes out."),
    ...speech("Kit (O.S.)", "Hello?"),
    p("action", "The boards creak."),
    ...speech("Kit (CONT'D)", "Who is that?"),
    ...speech("Mara", "Only me."),
    // A lone revised word, three revised lines inside a longer paragraph, two sets on one page, and a deletion.
    p("action", [{ text: "Mara steps in from the rain and shuts the door behind her. She looks at the bag. " },
      { text: "She has carried it across two counties and one river and she is not about to put it down now, not for him and not for the boat that is already late. ", fdx: blue },
      { text: "He knows better than to ask what is in it, so he looks at the floor and at the water moving under the boards." }]),
    ...speech("Mara", [{ text: "You kept the engine running. " }, { text: "I heard it from the road, all the way down.", fdx: pink }]),
    p("action", "The tide has turned while they talked and the boat pulls hard at the line.", { fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "70"], ["RevisionID", "1"]], children: [] }] } }),
    // One character over the width, ending in a hyphen: it prints past the margin.
    p("action", "Kit counts out the money twice under the lamps and there half-heartedly pays."),
    p("character", "Kit", dual(1)), p("dialogue", "We go now or we do not go at all, and you know it as well as I do.", dual(1)),
    p("character", "Mara", dual(2)), p("parenthetical", "(over him, quietly, without looking up)", dual(2)), p("dialogue", [{ text: "Then we wait for the " }, { text: "second", italic: true, fdx: blue }, { text: " boat like we said." }], dual(2)),
    p("action", words(12, "Detail")),
    // Long enough to break across two pages.
    ...speech("Mara", words(70)),
    p("action", "She stops."),
    ...speech("Mara", words(3, "Coda")),
    p("transition", "CUT TO:"),
    p("sceneHeading", "EXT. FERRY - DAWN", { sceneNumber: "2" }),
    ...speech("Mara", "Morning."),
  ];
}

interface Row { text: string; marked: boolean }
interface Glyph { page: number; x: number; y: number; char: string }

/** Rows of text in page order, from where each character is drawn (inches from the paper's left edge, and any y that grows downward). */
function rows(glyphs: Glyph[], lineHeight: number): Row[][] {
  const pages: Glyph[][] = [];
  for (const glyph of glyphs) (pages[glyph.page] ??= []).push(glyph);
  return pages.map((page) => {
    const lines: Glyph[][] = [];
    for (const glyph of page.sort((a, b) => a.y - b.y)) {
      const line = lines.at(-1);
      if (line && glyph.y - line[0]!.y < lineHeight / 2) line.push(glyph);
      else lines.push([glyph]);
    }
    return lines.map((line) => {
      const text: string[] = [];
      let marked = false;
      for (const { x, char } of line) {
        if (Math.abs(x - MARK_COLUMN) < 0.02 && char === "*") marked = true;
        else if (char !== " ") text[Math.round((x - 1.5) / PITCH)] = char;
      }
      return { text: Array.from(text, (char) => char ?? " ").join(""), marked };
    }).filter((row) => row.text);
  });
}

/** Write, read from the characters on the screen. Text a note holds never prints, and an automatic (CONT'D) is a pseudo-element. */
async function writeRows(page: Page): Promise<Row[][]> {
  const { glyphs, height } = await page.evaluate(() => {
    const sheet = document.querySelector(".editor-sheet")!.getBoundingClientRect();
    const inch = sheet.width / 8.5;
    const out: { page: number; x: number; y: number; char: string }[] = [];
    let sheetIndex = 0;
    const walker = document.createTreeWalker(document.querySelector(".editor-pm")!, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof HTMLElement) {
        if (node.classList.contains("editor-pagebreak-gap")) sheetIndex++;
        continue;
      }
      const parent = node.parentElement!, text = node as Text;
      if (parent.closest(".editor-note, .editor-pagebreak-number")) continue;
      const caps = getComputedStyle(parent).textTransform === "uppercase";
      const range = document.createRange();
      let end = 0, y = 0;
      for (let i = 0; i < text.data.length; i++) {
        range.setStart(text, i);
        range.setEnd(text, i + 1);
        const box = range.getClientRects()[0];
        if (!box) continue;
        const char = caps ? text.data[i]!.toUpperCase() : text.data[i]!;
        out.push({ page: sheetIndex, x: (box.left - sheet.left) / inch, y: box.top, char });
        [end, y] = [box.right, box.top];
      }
      const cue = parent.closest<HTMLElement>(".editor-t-character[data-continued]");
      if (cue && !text.nextSibling) {
        const content = JSON.parse(getComputedStyle(cue, "::after").content.replace(/^attr\(.*\)$/, JSON.stringify(cue.dataset.continued)));
        [...content].forEach((char, i) => out.push({ page: sheetIndex, x: (end - sheet.left) / inch + i * (7.0225 / 72), y, char }));
      }
    }
    return { glyphs: out, height: inch / 6 };
  });
  for (const mark of await margins(page)) {
    const nearest = glyphs.reduce((best, glyph) => (Math.abs(glyph.y - mark.y) < Math.abs(best.y - mark.y) ? glyph : best));
    glyphs.push({ page: nearest.page, x: mark.x, y: nearest.y, char: "*" });
  }
  return rows(glyphs, height);
}

/** Where the marks in Write's margin are drawn. They are pseudo-elements, which only the debugger can measure. */
async function margins(page: Page): Promise<{ x: number; y: number }[]> {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
  const ids: number[] = [];
  const visit = (node: any) => {
    const classes = node.attributes?.[node.attributes.indexOf("class") + 1] ?? "";
    if (/\brev-line\b/.test(classes)) for (const pseudo of node.pseudoElements ?? []) if (pseudo.pseudoType === "after") ids.push(pseudo.nodeId);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  const sheet = (await page.locator(".editor-sheet").boundingBox())!;
  const out: { x: number; y: number }[] = [];
  for (const nodeId of ids) {
    const { model } = await cdp.send("DOM.getBoxModel", { nodeId });
    out.push({ x: (model.content[0]! - sheet.x) / (sheet.width / 8.5), y: model.content[1]! });
  }
  await cdp.detach();
  return out;
}

/** Print Preview, read from where the browser draws each character of the SVG. */
async function previewRows(page: Page): Promise<Row[][]> {
  const glyphs = await page.locator(".print-page:not(.print-title) svg").evaluateAll((pages) => pages.flatMap((svg, index) => [...svg.querySelectorAll("text")].flatMap((element) => {
    const text = element.textContent!;
    return Array.from({ length: element.getNumberOfChars() }, (_, i) => {
      const at = element.getStartPositionOfChar(i);
      return { page: index, x: at.x / 72, y: at.y, char: text[i]! };
    });
  })));
  return rows(glyphs.filter((glyph) => glyph.y > 60), 12);
}

/** The exported PDF, read by PDF.js. */
async function pdfRows(path: string): Promise<Row[][]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(readFileSync(path)), verbosity: 0 }), pdf = await task.promise;
  const glyphs: Glyph[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const { items } = await (await pdf.getPage(n)).getTextContent();
    for (const item of items) {
      if (!("str" in item)) continue;
      const y = 792 - item.transform[5];
      if (y > 60) [...item.str].forEach((char, i) => glyphs.push({ page: n - 1, x: item.transform[4] / 72 + i * PITCH, y, char }));
    }
  }
  await task.destroy();
  return rows(glyphs, 12);
}

async function open(page: Page, list: unknown[], settings: Record<string, unknown> = {}): Promise<void> {
  await page.evaluate(({ list, settings }) => {
    const app = (window as any).__app;
    for (const [key, value] of Object.entries(settings)) app.setSetting(key, value);
    const Session = app.session.constructor, Doc = app.session.doc.constructor;
    const doc = Doc.fromScript({ titlePage: [], paragraphs: list });
    const set = (id: string, name: string, color: string) => ({ id, name, color, mark: "*", date: "12/22/26", style: "" });
    doc.meta.set("revisions", { sets: [set("1", "Blue Rev.", "#C6EDFE"), set("2", "Pink Rev.", "#FDCCD4")], currentSetId: "2", tracking: false, showMarks: true });
    app.setSession(new Session(doc));
  }, { list, settings });
}

async function allThree(electronApp: ElectronApplication, page: Page, path: string): Promise<{ write: Row[][]; preview: Row[][]; pdf: Row[][] }> {
  const write = await writeRows(page);
  await electronApp.evaluate(({ dialog }, path) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: path })) as unknown as typeof dialog.showSaveDialog; }, path);
  await runCommand(page, "print.print");
  await expect(page.locator(".print-page svg").first()).toBeVisible();
  const preview = await previewRows(page);
  await page.getByRole("button", { name: "Export PDF…" }).click();
  await expect(page.locator(".print-preview")).toHaveCount(0);
  return { write, preview, pdf: await pdfRows(path) };
}

const lines = (pages: Row[][]) => pages.map((page) => page.map((row) => `${row.marked ? "*" : " "} ${row.text}`));

test("inline notes, paragraph indents and scene continuations keep the printed lines in a narrow window", async () => {
  const { electronApp, page, userData } = await launch();
  try {
    await page.waitForSelector(".editor-pm");
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(900, 700));
    const note = "Is the ferry still running in December?";
    await open(page, [
      { id: "h", type: "sceneHeading", runs: [{ text: "EXT. FERRY - NIGHT" }] },
      { id: "a", type: "action", runs: [{ text: "On the pier " }, { text: note, note: true }, { text: " Kit looks down at the ticket and then out to sea. " + words(5) }],
        fdx: { attrs: [["LeftIndent", "1.75"], ["RightIndent", "7.25"], ["FirstIndent", "0.5"]] } },
      { id: "b", type: "action", runs: [{ text: "She counts €20, then €30, then €40. " + words(4) }] },
      { id: "c", type: "character", runs: [{ text: "KIT" }] },
      { id: "d", type: "dialogue", runs: [{ text: words(76) }] },
    ]);
    await page.evaluate(() => {
      const app = (window as any).__app;
      app.togglePanel("proofread", true);
      app.session.doc.meta.set("fdx", { rootAttrs: [], contentAttrs: [], before: [], after: [
        { name: "SceneBreaks", attrs: [["SceneTopOfNext", "Yes"], ["SceneBottomOfPage", "Yes"], ["SceneBottom", "(CONT.)"], ["SceneTop", "CONT:"]], children: [] },
      ] });
    });
    await expect(page.locator(".editor-scene-top").first()).toHaveText("CONT:");
    await expect(page.locator(".editor-scene-bottom").first()).toHaveText("(CONT.)");
    await expect(page.locator(".editor-pagebreak-more").first()).toHaveText("(MORE)");
    const { write, preview, pdf } = await allThree(electronApp, page, join(userData, "custom.pdf"));
    expect(lines(preview)).toEqual(lines(pdf));
    expect(lines(write)).toEqual(lines(pdf));
    expect(lines(write).flat().join(" ")).not.toContain(note);
    await page.locator(".editor-note-marker").click();
    await expect(page.locator(".editor-note")).toBeVisible();
    await caret(page, "a", 14);
    await page.keyboard.type(" still");
    expect(await cueText(page, "a")).toContain("Is still the ferry");
    await caret(page, "h", 2);
    await expect(page.locator(".editor-note-marker")).toHaveCount(1);
  } finally { await close(electronApp, page); }
});

test("Write, Print Preview and the PDF show the same lines, continuations and revision marks", async () => {
  const { electronApp, page, userData } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await open(page, script(), { "print.sceneNumbers": "none" });
  await expect(page.locator("[data-continued]")).toHaveCount(5);
  await expect(page.locator(".rev-line").first()).toBeAttached();

  const { write, preview, pdf } = await allThree(electronApp, page, join(userData, "lines.pdf"));
  expect(lines(preview)).toEqual(lines(pdf));
  expect(lines(write)).toEqual(lines(pdf));

  // The cases are really there: spaces between runs, each kind of continuation, and marks on some lines only.
  const text = pdf.flat().map((row) => row.text.trim());
  expect(text[1]).toBe("Kit swings a flashlight at the canvas bag from the ferry and");
  expect(text.filter((line) => /^KIT|^MARA/.test(line) && !line.includes("  "))).toEqual([
    "KIT", "KIT (CONT'D)", "KIT (V.O.) (CONT'D)", "KIT (O.S.) (CONT'D)", "KIT (CONT'D)",
    "MARA", "MARA (CONT'D)", "MARA", "MARA (CONT'D)", "MARA (CONT'D)", "MARA",
  ]);
  expect(text).toContain("(MORE)");
  expect(text).toContain("Kit counts out the money twice under the lamps and there half-");
  expect(pdf.length).toBeGreaterThan(2);
  const marked = pdf.flat().filter((row) => row.marked).map((row) => row.text.trim());
  expect(marked).toHaveLength(9);
  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("fallback glyphs end each line at the printed word at different zooms and keep the caret editable", async () => {
  const { electronApp, page } = await launch();
  try {
    await page.waitForSelector(".editor-pm");
    const text = "At the station, " + "駅の時計が午前八時を指している。".repeat(6) + " Seven more stops.\nThe train leaves.";
    const paragraph = { id: "line", type: "action" as const, runs: [{ text }] };
    const expected = paginate({ titlePage: [], paragraphs: [paragraph] }).pages[0]!.lines.map(l => text.slice(l.from, l.to).trim());
    await open(page, [paragraph], { "editor.zoomMode": "fixed" });
    await expect(page.locator(".editor-print-wrap")).toBeVisible();
    for (const zoom of [0.82, 1.1, 1.5]) {
      await page.evaluate(z => (window as any).__app.setSetting("editor.zoom", z), zoom);
      const actual = await page.locator(".editor-print-wrap").evaluate(p => {
        const rows: string[] = [], walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let y = -Infinity;
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          for (let i = 0; i < n.textContent!.length; i++) {
            range.setStart(n, i); range.setEnd(n, i + 1);
            const rect = range.getBoundingClientRect();
            if (Math.abs(rect.y - y) > 8) { rows.push(""); y = rect.y; }
            rows[rows.length - 1] += n.textContent![i];
          }
        }
        return rows.map(r => r.trim());
      });
      expect(actual).toEqual(expected);
    }
    const offset = expected[0]!.length;
    await caret(page, "line", offset);
    await page.keyboard.type("X");
    expect(await cueText(page, "line")).toBe(text.slice(0, offset) + "X" + text.slice(offset));
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => cueText(page, "line")).toBe(text);
  } finally { await close(electronApp, page); }
});

test("the automatic (CONT'D) follows the setting in Write, the preview and the PDF", async () => {
  const { electronApp, page, userData } = await launch();
  await page.waitForSelector(".editor-pm");
  await open(page, script(), { "print.sceneNumbers": "none" });
  await expect(page.locator("[data-continued]")).toHaveCount(5);
  await page.evaluate(() => (window as any).__app.setSetting("print.autoContinueds", false));
  await expect(page.locator("[data-continued]")).toHaveCount(0);
  const { write, preview, pdf } = await allThree(electronApp, page, join(userData, "off.pdf"));
  expect(lines(preview)).toEqual(lines(pdf));
  expect(lines(write)).toEqual(lines(pdf));
  // What is left: the one the writer typed, and the one above the rest of a speech that breaks across pages.
  expect(pdf.flat().map((row) => row.text.trim()).filter((line) => line.includes("(CONT'D)"))).toEqual(["KIT (CONT'D)", "MARA (CONT'D)"]);
  await close(electronApp, page);
});

test("lines end on the same words at every zoom, also right after another script opens", async () => {
  const { electronApp, page } = await launch();
  await page.waitForSelector(".editor-pm");
  await open(page, script());
  await expect(page.locator("[data-continued]")).toHaveCount(5);
  const first = lines(await writeRows(page));
  for (const zoom of [0.67, 1, 1.25]) {
    await page.evaluate((value) => { const app = (window as any).__app; app.setSetting("editor.zoomMode", "fixed"); app.setSetting("editor.zoom", value); }, zoom);
    await expect.poll(() => page.locator(".editor-view").evaluate((view) => (view as HTMLElement).style.getPropertyValue("--editor-zoom"))).toBe(String(zoom));
    expect(lines(await writeRows(page))).toEqual(first);
  }
  // A second script draws its page breaks, marks and continuations without waiting for an edit.
  await open(page, script().slice(2));
  await expect(page.locator("[data-continued]")).toHaveCount(5);
  await expect(page.locator(".editor-pagebreak").first()).toBeAttached();
  await expect(page.locator(".rev-line").first()).toBeAttached();
  await close(electronApp, page);
});

/** A cue that continues, with the speech before it. */
const pair = [
  { id: "c1", type: "character", runs: [{ text: "Kit" }] }, { id: "d1", type: "dialogue", runs: [{ text: "Hello?" }] },
  { id: "a1", type: "action", runs: [{ text: "Nothing." }] },
  { id: "c2", type: "character", runs: [{ text: "Kit" }] }, { id: "d2", type: "dialogue", runs: [{ text: "Anyone?" }] },
];
const mark = (page: Page, id: string) => page.locator(`.editor-p[data-id="${id}"]`).evaluate((cue) => {
  const content = getComputedStyle(cue, "::after").content;
  return content === "none" || content === "normal" ? null : cue.getAttribute("data-continued");
});
const cueText = (page: Page, id: string) => page.evaluate((id) => (window as any).__app.session.doc.paragraph(id).runs.map((run: any) => run.text).join(""), id);
const caret = (page: Page, paragraphId: string, offset: number) => page.evaluate(({ paragraphId, offset }) => {
  const { editor } = (window as any).__app;
  editor.focus();
  editor.setSelection({ paragraphId, offset });
}, { paragraphId, offset });

test("the automatic (CONT'D) in Write is never part of the text", async () => {
  const { electronApp, page } = await launch();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector(".editor-pm");
  await open(page, pair);
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");
  expect(await mark(page, "c1")).toBeNull();

  // Not in the page's text, the selection, a copy, a search or the saved file.
  await expect(page.locator('.editor-p[data-id="c2"]')).toHaveText("Kit");
  await caret(page, "c2", 1);
  await page.keyboard.press("ControlOrMeta+a");
  await expect.poll(() => page.evaluate(() => (window as any).__app.editor.getSelection().head.paragraphId)).toBe("d2");
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector(".editor-pm")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { selection: String(getSelection()), copied: data.types.map((type) => data.getData(type)).join("\n") };
  });
  expect(copied.selection).toContain("Anyone?");
  expect(copied.copied).toContain("Anyone?");
  expect(`${copied.selection}${copied.copied}`).not.toMatch(/CONT/i);
  await runCommand(page, "editor.find");
  await page.getByLabel("Find", { exact: true }).fill("CONT'D");
  await expect(page.locator(".editor-find-count")).toHaveText("0 matches");
  await page.keyboard.press("Escape");
  expect(JSON.stringify(await page.evaluate(() => (window as any).__app.session.script()))).not.toMatch(/CONT'D/i);
  expect(await page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);

  // The end of the line, a click on the mark and the arrow keys stay at the end of the name.
  await caret(page, "c2", 0);
  await page.keyboard.press("Meta+ArrowRight");
  const head = () => page.evaluate(() => (window as any).__app.editor.getSelection().head);
  await expect.poll(head).toEqual({ paragraphId: "c2", offset: 3 });
  await page.keyboard.press("ArrowRight");
  await expect.poll(head).toEqual({ paragraphId: "d2", offset: 0 });
  const box = await page.locator('.editor-p[data-id="c2"]').evaluate((cue) => {
    const range = document.createRange();
    range.selectNodeContents(cue);
    const { right, top, height } = range.getBoundingClientRect();
    return { x: right + 4 * height * 0.6, y: top + height / 2 };
  });
  await page.mouse.click(box.x, box.y);
  await expect.poll(head).toEqual({ paragraphId: "c2", offset: 3 });

  // Typing a different name, or the extension itself, takes the mark away at once; there is never a double.
  await page.keyboard.type(" (");
  expect(await mark(page, "c2")).toBeNull();
  await page.keyboard.type("CONT'D)");
  expect((await cueText(page, "c2")).toUpperCase()).toBe("KIT (CONT'D)");
  await page.waitForTimeout(700);
  expect(await mark(page, "c2")).toBeNull();
  await page.evaluate(() => (window as any).__app.session.undo.undo());
  await expect.poll(() => cueText(page, "c2")).toBe("Kit");
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");
  expect(errors).toEqual([]);
  await close(electronApp, page);
});

test("name suggestions, dictated text and a co-writer's cursor work on a cue with an automatic (CONT'D)", async () => {
  const { electronApp, page } = await launch();
  await page.waitForSelector(".editor-pm");
  await open(page, pair);
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");

  // A co-writer's caret at the end of the name sits before the mark, and leaves both the name and the mark alone.
  await page.evaluate(() => (window as any).__app.editor.setRemoteCursors([{ clientId: 7, name: "Sam", color: "#2f6fdf", anchor: { paragraphId: "c2", offset: 3 }, head: { paragraphId: "c2", offset: 3 } }]));
  await expect(page.locator('.editor-p[data-id="c2"] .editor-remote-caret')).toHaveCount(1);
  expect(await mark(page, "c2")).toBe(" (CONT'D)");
  // Their typing in the cue takes the mark away until the pages are laid out again.
  await page.evaluate(() => { const { doc } = (window as any).__app.session; doc.ydoc.transact(() => doc.insertText("c2", 3, "ty"), "peer"); });
  await expect.poll(() => mark(page, "c2")).toBeNull();
  expect(await cueText(page, "c2")).toBe("Kitty");
  await page.evaluate(() => { const { doc } = (window as any).__app.session; doc.ydoc.transact(() => doc.deleteText("c2", 3, 2), "peer"); });
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");
  await page.evaluate(() => (window as any).__app.editor.setRemoteCursors([]));

  // Retyping the name from the list of suggestions.
  await caret(page, "c2", 3);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect(page.locator(".editor-smarttype li").first()).toHaveText(/^KIT$/i);
  await page.keyboard.press("Enter");
  expect((await cueText(page, "c2")).toUpperCase()).toBe("KIT");
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");

  // Text put in through the bridge, as dictation does, lands in the name.
  await caret(page, "c2", 3);
  await page.evaluate(() => (window as any).__app.editor.pasteLiteral(" (V.O.)"));
  expect((await cueText(page, "c2")).toUpperCase()).toBe("KIT (V.O.)");
  await expect.poll(() => mark(page, "c2")).toBe(" (CONT'D)");
  await close(electronApp, page);
});

test("everything drawn on the page is drawn again when Revert replaces the script, also under Compare highlights", async () => {
  const { electronApp, page } = await launch();
  const drawn = () => page.evaluate(() => Object.fromEntries([".editor-pagebreak-gap", "[data-continued]", ".rev-text", ".rev-line", ".editor-find-match, .editor-find-current", ".compare-changed"]
    .map((mark) => [mark, document.querySelectorAll(`.editor-pm ${mark.split(", ").join(", .editor-pm ")}`).length])));
  try {
    await open(page, script());
    const path = join(mkdtempSync(join(tmpdir(), "screenplay-lines-")), "Boat.screenplay");
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [filePath] })) as unknown as typeof dialog.showOpenDialog;
      (globalThis as any).e2eMessageBox = () => 0;
    }, path);
    await runCommand(page, "file.saveAs");
    await expect.poll(() => page.evaluate(() => (window as any).__app.session.dirty)).toBe(false);
    // Going to another view and back makes a new editor, which hears about a new script last.
    await page.evaluate(() => (window as any).__app.setView("cards"));
    await expect(page.locator(".cards-card").first()).toBeVisible();
    await page.evaluate(() => (window as any).__app.setView("script"));
    await expect(page.locator(".editor-pm .rev-line").first()).toBeVisible();
    await runCommand(page, "editor.find");
    await page.getByRole("textbox", { name: "Find", exact: true }).fill("boat");
    await expect(page.locator(".editor-pm .editor-find-match").first()).toBeVisible();
    await page.waitForTimeout(600);
    const before = await drawn();
    for (const [mark, count] of Object.entries(before)) if (mark !== ".compare-changed") expect(count, mark).toBeGreaterThan(0);

    await page.evaluate(() => {
      const { session } = (window as any).__app;
      session.edit(() => session.doc.insertText(session.doc.paragraphs().at(-1).id, 0, "Good "));
    });
    await runCommand(page, "compare.open");
    await page.getByRole("button", { name: "Choose earlier draft…" }).click();
    await page.getByRole("button", { name: "Highlight in script" }).click();
    await expect(page.locator(".editor-pm .compare-changed")).toHaveCount(1);
    await page.waitForTimeout(600);
    await runCommand(page, "file.revert");
    await expect(page.locator(".editor-pm")).not.toContainText("Good Morning.");
    await page.waitForTimeout(600);
    expect(await drawn()).toEqual(before);
  } finally { await close(electronApp, page); }
});
