// Print, PDF and title page logic, on synthetic scripts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import * as engine from "@screenplay/engine";
import {
  NO_REVISIONS, ScreenplayDoc, linesPerPage, lockPages, markInserted, newRevisionSet, parseFdx, parseFountain, unlockPages, writeFdx, writeFountain, type PageLock, type Pagination, type Script,
} from "@screenplay/engine";
import { PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib";

import { DocumentSession } from "../src/renderer/core/session.ts";
import { structureOf } from "../src/renderer/features/navigator/structure-model.ts";
import { printDrawings } from "../src/renderer/features/print/export-core.ts";
import { paginateForPrint, paginationKey, printOptions, readPrintSettings, seedSharedPagination, sharedPagination } from "../src/renderer/features/print/options.ts";
import { drawPages, pageAt, pageBreaks, pageSvg, printDocument, printMarks } from "../src/renderer/features/print/pages.ts";
import { buildPdf, describeUnprintable, pageList, pdfCharacters, unprintable } from "../src/renderer/features/print/pdf.ts";
import {
  fdxTitlePage, fieldsFromTitlePage, fieldsOf, mergeFields, titleFields, titlePageLines, titlePageNode, titleSheets, valuesOf, withTitlePage,
} from "../src/renderer/features/title-page/titlepage.ts";

const sentences = (count: number) => Array.from({ length: count }, (_, i) => `Sentence ${String(i).padStart(2, "0")} is here.`).join(" ");

function longScript(): Script {
  const paragraphs: Script["paragraphs"] = [];
  for (let scene = 1; scene <= 12; scene++) {
    paragraphs.push({ id: `h${scene}`, type: "sceneHeading", sceneId: `s${scene}`, sceneNumber: String(scene), runs: [{ text: `INT. ROOM ${scene} - DAY` }] });
    paragraphs.push({ id: `a${scene}`, type: "action", runs: [{ text: sentences(6) }] });
    paragraphs.push({ id: `c${scene}`, type: "character", runs: [{ text: "BOB" }] });
    paragraphs.push({ id: `d${scene}`, type: "dialogue", runs: [{ text: "Plain " }, { text: "bold", bold: true }, { text: " and " }, { text: "underlined", underline: true }, { text: ". " + sentences(5) }] });
  }
  return { titlePage: [{ key: "Title", values: ["Synthetic"] }, { key: "Author", values: ["A. Writer"] }], paragraphs };
}

test("printing settings default sensibly and feed pagination", () => {
  const defaults = readPrintSettings({});
  assert.deepEqual(defaults, {
    sceneNumbers: "both", header: "", titlePage: true, paper: "letter", revisionMarks: true, revisionColors: false,
  });
  // Revised pages only is chosen per printout in the preview; a stored value from an older version is ignored.
  assert.equal("revisedOnly" in readPrintSettings({ "print.revisedOnly": true }), false);
  const custom = readPrintSettings({ "print.sceneNumbers": "left", "print.autoContinueds": false, "print.paper": "a4", "print.titlePage": false });
  assert.equal(custom.sceneNumbers, "left");
  assert.equal(custom.autoContinueds, false);
  const options = printOptions(longScript(), custom);
  assert.equal(options.autoContinueds, false);
  assert.equal(options.page?.height, 11.69);
  assert.equal(linesPerPage(paginateForPrint(longScript(), custom).layout.page), 58, "A4 holds four more lines");
  assert.equal(linesPerPage(paginateForPrint(longScript(), defaults).layout.page), 54);
});

test("pages carry numbers from page 2, scene numbers in both margins and the header text", () => {
  const script = longScript();
  const pagination = paginateForPrint(script, readPrintSettings({}));
  assert.ok(pagination.pages.length >= 3);
  const drawings = drawPages(script, pagination, { sceneNumbers: "both", header: "Blue Revision", titlePage: null });
  assert.equal(drawings.length, pagination.pages.length);
  const texts = (index: number) => drawings[index]!.items.map((item) => item.text);
  assert.ok(!texts(0).includes("1."), "page 1 is not numbered");
  const number = drawings[1]!.items.find((item) => item.text === "2.")!;
  assert.ok(number, "page 2 is numbered");
  assert.ok(Math.abs(number.y - (36 + 9.5)) < 1e-6, "on the header line, half an inch down");
  assert.ok(texts(1).includes("Blue Revision"));
  const heading = drawings[0]!.items.find((item) => item.text === "INT. ROOM 1 - DAY")!;
  const scene = drawings[0]!.items.filter((item) => item.text === "1" && item.y === heading.y);
  assert.equal(scene.length, 2);
  assert.ok(scene[0]!.x < heading.x && scene[1]!.x > heading.x);
  const leftOnly = drawPages(script, pagination, { sceneNumbers: "none", header: "", titlePage: null });
  assert.ok(!leftOnly[0]!.items.some((item) => item.text === "1" && item.y === heading.y));
  const bold = drawings.flatMap((d) => d.items).find((item) => item.text === "bold")!;
  assert.equal(bold.bold, true);
  assert.equal(drawings.flatMap((d) => d.items).find((item) => item.text === "underlined")!.underline, true);
});

test("revised pages: marks on revised lines, the set in the header, paper color, revised pages only, A-pages", async () => {
  const doc = ScreenplayDoc.fromScript(longScript());
  const blue = newRevisionSet(NO_REVISIONS, { date: "10/30/26" });
  const state = { ...NO_REVISIONS, sets: [blue], currentSetId: blue.id, tracking: true };
  const settings = readPrintSettings({});
  const locks = lockPages(doc, paginateForPrint(doc.toScript(), settings));
  // A long revised passage on page 2 flows onto 2A.
  const added = `${sentences(60)} `;
  doc.insertText("a5", 0, added);
  markInserted(doc, doc.range("a5").start, added, blue.id);
  const script = doc.toScript();
  const pagination = paginateForPrint(script, settings, locks);
  const numbers = pagination.pages.map((page) => page.number);
  assert.deepEqual(numbers.filter((n) => !/[A-Z]$/.test(n)), locks.map((lock) => lock.number), "every locked page keeps its number");
  assert.equal(numbers[numbers.indexOf("2") + 1], "2A");
  const revisions = { state, marks: true, colors: true, revisedOnly: false };
  const drawings = drawPages(script, pagination, { sceneNumbers: "both", header: "", titlePage: null, revisions });
  const page2a = drawings.find((drawing) => drawing.key === "2A")!;
  assert.ok(page2a.revised);
  assert.equal(page2a.background, "#C6EDFE");
  const label = page2a.items.find((item) => item.text === "Blue Rev. 10/30/26")!;
  const number = page2a.items.find((item) => item.text === "2A.")!;
  assert.ok(label && number && label.y === number.y && label.x < number.x, "the set's name and date sit left of the page number");
  // 2A holds text that only moved there: new paper with page 2's revision, but no marks.
  assert.ok(!page2a.items.some((item) => item.text === "*"));
  const marks = drawings.find((drawing) => drawing.key === "2")!.items.filter((item) => item.text === "*");
  assert.ok(marks.length > 10);
  assert.ok(marks.every((item) => Math.abs(item.x - 7.75 * 72) < 1e-6), "marks at Final Draft's 7.75 inch column");
  const unrevised = drawings.find((drawing) => !drawing.revised)!;
  assert.equal(unrevised.background, undefined);
  assert.ok(!unrevised.items.some((item) => item.text === "*" || item.text.startsWith("Blue Rev.")));
  // Marks off, colors off, and only revised pages, which drops the title page too.
  const only = drawPages(script, pagination, { sceneNumbers: "both", header: "", titlePage: [], revisions: { ...revisions, marks: false, colors: false, revisedOnly: true } });
  assert.deepEqual(only.map((d) => d.key), drawings.filter((d) => d.revised).map((d) => d.key));
  assert.ok(only.every((d) => !d.background && !d.items.some((item) => item.text === "*")));
  assert.match(pageSvg(page2a, pagination.layout.page), /<rect width="612" height="792" fill="#C6EDFE"\/>/);
  const pdf = await PDFDocument.load(await buildPdf(only, pagination.layout.page, { title: "Revised" }));
  assert.equal(pdf.getPageCount(), only.length);
});

test("a long heading pushes its right scene number, and the revision mark beside it, clear of the text", async () => {
  const pitch = 7.0225, blue = newRevisionSet(NO_REVISIONS, {});
  const state = { ...NO_REVISIONS, sets: [blue], currentSetId: blue.id };
  // One line up to the full width, then one that wraps after a full first line.
  const texts = [...Array.from({ length: 12 }, (_, i) => "INT. ".padEnd(50 + i, "X")), `INT. ${"X".repeat(56)} - NIGHT`];
  for (const sceneNumber of ["1", "12", "104A"]) {
    const script: Script = { titlePage: [], paragraphs: texts.map((text, i) => ({ id: `h${i}`, type: "sceneHeading", sceneId: `h${i}`, sceneNumber, runs: [{ text, fdx: { RevisionID: blue.id } }] })) };
    const pagination = paginateForPrint(script, readPrintSettings({}));
    const { items } = drawPages(script, pagination, { sceneNumbers: "right", header: "", titlePage: null, revisions: { state, marks: true, colors: false, revisedOnly: false } })[0]!;
    for (const [i, text] of texts.entries()) {
      const heading = items.find((item) => item.text.startsWith("INT.") && text.startsWith(item.text.trimEnd()) && item.text.trimEnd().length === Math.min(text.length, 61))!;
      const number = items.find((item) => item.text === sceneNumber && item.y === heading.y)!, mark = items.find((item) => item.text === "*" && item.y === heading.y)!;
      const textEnd = heading.x + heading.text.trimEnd().length * pitch, numberEnd = number.x + sceneNumber.length * pitch;
      assert.ok(number.x - textEnd > pitch - 0.05, `${sceneNumber} after ${text.length} characters`);
      assert.ok(mark.x - numberEnd > pitch - 0.05, `mark after ${sceneNumber}`);
      if (textEnd + pitch < 7.375 * 72 - sceneNumber.length * pitch) assert.ok(Math.abs(numberEnd - 7.375 * 72) < 0.05 && Math.abs(mark.x - 7.75 * 72) < 0.05, "a shorter heading leaves both where they were");
      // The editor draws the number where the page prints it.
      const drawn = printMarks(pagination, script).numbers.find((entry) => entry.paragraphId === `h${i}`)?.right ?? 7.375;
      assert.ok(Math.abs(drawn * 72 - numberEnd) < 0.05);
    }
  }
});

test("a scene number with no room beside its heading prints below it, on the paper and clear of the text", () => {
  const pitch = 7.0225, blue = newRevisionSet(NO_REVISIONS, {});
  const state = { ...NO_REVISIONS, sets: [blue], currentSetId: blue.id };
  for (const paper of ["letter", "a4"] as const) for (const text of ["INT. ".padEnd(61, "X"), `INT. ${"X".repeat(56)} - NIGHT`]) {
    const sceneNumber = "12-0005A", heading: Script["paragraphs"][number] = { id: "h", type: "sceneHeading", sceneId: "h", sceneNumber, runs: [{ text, fdx: { RevisionID: blue.id } }] };
    const script: Script = { titlePage: [], paragraphs: [heading, { id: "a", type: "action", runs: [{ text: "x".repeat(60) }] }] };
    const pagination = paginateForPrint(script, readPrintSettings({ "print.paper": paper }));
    const { items } = drawPages(script, pagination, { sceneNumbers: "right", header: "", titlePage: null, revisions: { state, marks: true, colors: false, revisedOnly: false } })[0]!;
    const width = pagination.layout.page.width * 72;
    assert.ok(items.every((item) => item.x + item.text.trimEnd().length * pitch <= width), `${paper} ${text}`);
    const number = items.find((item) => item.text === sceneNumber)!;
    assert.ok(number.y > items.find((item) => item.text.startsWith("INT."))!.y);
    assert.ok(items.every((item) => item === number || item.y !== number.y || item.x > number.x + sceneNumber.length * pitch || item.x + item.text.length * pitch < number.x));
  }
});

test("two numbers printed below their headings take separate lines", () => {
  const numbers = ["12-0005A", "12-0005B"];
  const script: Script = { titlePage: [], paragraphs: [...numbers, "13"].map((sceneNumber, i) => ({ id: `h${i}`, type: "sceneHeading" as const, sceneId: `h${i}`, sceneNumber,
    runs: [{ text: i < 2 ? "INT. ".padEnd(61, "X") : "INT. HALL" }] })) };
  const pagination = paginateForPrint(script, readPrintSettings({}));
  // As in a Final Draft file with no space before its headings.
  pagination.pages[0]!.lines.forEach((line, y) => { line.y = y; });
  const { items } = drawPages(script, pagination, { sceneNumbers: "right", header: "", titlePage: null })[0]!;
  const rows = [...numbers, "13"].map((text) => items.find((item) => item.text === text)!.y);
  assert.equal(new Set(rows).size, 3);
});

test("page breaks for the editor and the caret's page", () => {
  const script = longScript();
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const breaks = pageBreaks(pagination);
  assert.equal(breaks.length, pagination.pages.length - 1);
  assert.deepEqual(breaks.map((b) => b.pageNumber), pagination.pages.slice(1).map((p) => p.number));
  for (const pageBreak of breaks) {
    const page = pagination.pages[Number(pageBreak.pageNumber) - 1]!;
    const first = page.lines.find((line) => !line.generated)!;
    assert.equal(pageBreak.paragraphId, first.paragraphId);
    assert.equal(pageBreak.offset, first.from);
    if (pageBreak.contd) assert.equal(pageBreak.contd, "BOB (CONT'D)");
  }
  const split = breaks.find((b) => b.offset > 0);
  if (split) {
    const index = Number(split.pageNumber) - 1;
    assert.equal(pageAt(pagination, split.paragraphId, split.offset), index);
    assert.equal(pageAt(pagination, split.paragraphId, 0), index - 1);
  }
  assert.equal(pageAt(pagination, "missing"), -1);
});

test("the editor gets what printing adds: automatic (CONT'D)s, hanging hyphens and the script's own (MORE)", () => {
  const speech = (id: string, cue: string) => [
    { id: `c${id}`, type: "character" as const, runs: [{ text: cue }] }, { id: `d${id}`, type: "dialogue" as const, runs: [{ text: "Hello?" }] },
  ];
  const beat = (id: string, text = "Nothing.") => ({ id, type: "action" as const, runs: [{ text }] });
  const hyphen = "Kit counts out the money twice under the lamps and there half-heartedly pays.";
  const script: Script = { titlePage: [], paragraphs: [
    ...speech("1", "KIT"), beat("a1"), ...speech("2", "KIT (V.O.)"), beat("a2"), ...speech("3", "KIT (CONT'D)"), beat("a3", hyphen), ...speech("4", "MARA"),
  ] };
  const marks = printMarks(paginateForPrint(script, readPrintSettings({})));
  assert.deepEqual(marks.continued, [{ paragraphId: "c2", text: " (CONT'D)" }]);
  const offset = hyphen.indexOf("-");
  assert.equal(offset, 61, "the hyphen is the 62nd character of a 61-character line");
  assert.deepEqual(marks.hanging, [{ paragraphId: "a3", offset }]);
  assert.deepEqual(printMarks(paginateForPrint(script, readPrintSettings({ "print.autoContinueds": false }))).continued, []);
  const long: Script = { titlePage: [], paragraphs: [...speech("1", "KIT"), { id: "d", type: "dialogue", runs: [{ text: sentences(100) }] }] };
  assert.deepEqual(pageBreaks(engine.paginate(long, { more: "(CONTINUES)" })).map(({ more, contd }) => [more, contd]), [["(CONTINUES)", "KIT (CONT'D)"]]);
});

test("PDF export: one page per sheet plus the title page, at Letter size", async () => {
  const script = longScript();
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const titlePage = titlePageLines(script, pagination.layout.page);
  const drawings = drawPages(script, pagination, { sceneNumbers: "both", header: "", titlePage });
  const bytes = await buildPdf(drawings, pagination.layout.page, { title: "Synthetic", author: "A. Writer" });
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 5)), "%PDF-");
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), pagination.pages.length + 1);
  assert.deepEqual(pdf.getPage(0).getSize(), { width: 612, height: 792 });
  assert.equal(pdf.getTitle(), "Synthetic");
  // Characters the standard fonts cannot encode print as "?" instead of failing the export.
  const odd = await buildPdf([{ key: "1", items: [{ text: "Emoji 🎬 and 日本", x: 72, y: 100 }] }], pagination.layout.page, { title: "x" });
  assert.ok(odd.length > 0);
});

test("SVG pages and the print document", () => {
  const script = longScript();
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const drawings = drawPages(script, pagination, { sceneNumbers: "both", header: "<Draft & co>", titlePage: null });
  const svg = pageSvg(drawings[1]!, pagination.layout.page);
  assert.match(svg, /^<svg [^>]*viewBox="0 0 612 792"/);
  assert.match(svg, /&lt;Draft &amp; co&gt;/);
  assert.match(svg, /letter-spacing="-0\.17/);
  // A run that starts or ends with a space keeps it: set on each text element, where the browser's own style would win.
  const texts = svg.match(/<text [^>]*>/g)!;
  assert.ok(texts.length > 10 && texts.every((text) => text.includes('style="white-space: pre"')));
  const html = printDocument(drawings, pagination.layout.page, "A <title>");
  assert.match(html, /@page \{ size: 8\.5in 11in; margin: 0; \}/);
  assert.equal(html.match(/class="page"/g)!.length, drawings.length);
  assert.match(html, /<title>A &lt;title&gt;<\/title>/);
});

test("title page fields round trip through the dialog values, Fountain and FDX", () => {
  const values = { Title: "The Synthetic", Credit: "Written by", Author: "A. Writer\nB. Writer", Source: "", "Draft date": "October 30, 2026", Contact: "Agent\n555 0100", Copyright: "" };
  const fields = fieldsOf(values);
  assert.deepEqual(fields.map((field) => field.key), ["Title", "Credit", "Author", "Draft date", "Contact"]);
  assert.deepEqual(valuesOf(fields).Author, "A. Writer\nB. Writer");

  const script: Script = { titlePage: fields, paragraphs: [{ id: "p1", type: "action", runs: [{ text: "Hello." }] }] };
  const fountain = parseFountain(writeFountain(script));
  assert.deepEqual(valuesOf(fountain.titlePage), valuesOf(fields));

  // A script that came from Final Draft: the edit rewrites its TitlePage XML, which FDX export writes.
  const fdx = `<?xml version="1.0" encoding="UTF-8"?><FinalDraft DocumentType="Script" Template="No" Version="6"><Content>`
    + `<Paragraph Type="Action"><Text>Hello.</Text></Paragraph></Content>`
    + `<TitlePage><HeaderAndFooter HeaderVisible="No"/><Content><Paragraph Alignment="Center"><Text>OLD TITLE</Text></Paragraph></Content></TitlePage></FinalDraft>`;
  const imported = parseFdx(fdx);
  assert.deepEqual(valuesOf(titleFields(imported)).Title, "OLD TITLE");
  const doc = ScreenplayDoc.fromScript(imported);
  doc.ydoc.transact(() => {
    doc.meta.set("titlePage", fields);
    doc.meta.set("fdx", withTitlePage(doc.meta.get("fdx") as NonNullable<Script["fdx"]>, fields));
  });
  const written = writeFdx(doc.toScript());
  assert.doesNotMatch(written, /OLD TITLE/);
  assert.match(written, /<HeaderAndFooter HeaderVisible="No"\/>/, "the TitlePage's other settings stay");
  const reread = parseFdx(written);
  const back = valuesOf(fieldsFromTitlePage(fdxTitlePage(reread)!));
  assert.equal(back.Title, "THE SYNTHETIC");
  assert.equal(back.Credit, "Written by");
  assert.equal(back.Author, "A. Writer\nB. Writer");
  assert.equal(back["Draft date"], "October 30, 2026");
  assert.equal(back.Contact, "Agent\n555 0100");
  // Removing every field removes the title page.
  assert.equal(fdxTitlePage({ fdx: withTitlePage(reread.fdx!, []) }), undefined);
});

test("the generated title page follows the standard layout", () => {
  const fields = fieldsOf({ Title: "Synthetic", Credit: "Written by", Author: "A. Writer", Source: "Based on a story", "Draft date": "Draft 3", Contact: "Agent\nPhone", Copyright: "" });
  const lines = titlePageLines({ titlePage: fields })!;
  const find = (text: string) => lines.find((line) => line.runs.map((run) => run.text).join("") === text)!;
  const title = find("SYNTHETIC"), author = find("A. Writer"), contact = find("Agent"), phone = find("Phone"), date = find("Draft 3");
  assert.ok(title.y >= 15 && title.y <= 20, "about a third of the way down");
  assert.ok(Math.abs(title.x + "SYNTHETIC".length / 2 / 10.2527 - 4.25) < 0.01, "centered on the page");
  assert.ok(author.y > title.y && find("Based on a story").y > author.y);
  assert.equal(contact.x, 1);
  assert.equal(phone.y, 52);
  assert.equal(date.y, 53);
  assert.ok(date.x > 6, "draft date at the bottom right");
  assert.equal(titlePageNode(fields).children.length, 1);
  assert.equal(titlePageLines({ titlePage: [] }), null);
});

test("no line of a title page is left out, however long its fields are", () => {
  const words = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}${i}`).join(" ");
  const printed = (lines: ReturnType<typeof titlePageLines>) => lines!.map((line) => line.runs.map((run) => run.text).join("").trim()).join(" ");
  const everyLine = (values: Record<string, string>) => {
    const fields = fieldsOf(values);
    // From the fields, and again from the Final Draft file they are saved in.
    const saved = parseFdx(writeFdx({ titlePage: fields, paragraphs: [{ id: "a", type: "action", runs: [{ text: "x" }] }] }));
    for (const script of [{ titlePage: fields }, { titlePage: [], ...(saved.fdx ? { fdx: saved.fdx } : {}) }]) {
      const lines = titlePageLines(script)!, text = printed(lines).toUpperCase();
      for (const line of Object.values(values).flatMap((value) => value.split("\n"))) assert.ok(text.includes(line.toUpperCase()), line.slice(0, 40));
      assert.equal(new Set(lines.map((line) => line.y)).size, lines.length, "no two lines share a row");
      assert.deepEqual(titleSheets(lines).flat().length, lines.length);
      assert.ok(titleSheets(lines).flat().every((line) => line.y >= 0 && line.y < 54));
    }
    return titlePageLines({ titlePage: fields })!;
  };
  const rest = { Credit: "Written by", Author: "A. Writer", "Draft date": "November 2, 2026", Contact: "Agent\n555 0100" };
  for (const Title of ["Short", words("Long", 12), "One\nTwo", "One\nTwo\nThree\nFour", words("Longer", 30)]) {
    const lines = everyLine({ Title, ...rest });
    assert.equal(lines[0]!.y, 17, "the title stays where it was");
    assert.equal(lines.at(-1)!.y, 53, "and the date is on the last line");
  }
  assert.equal(everyLine({ Title: "Short", ...rest, Credit: words("credit", 40), Source: words("source", 60) }).at(-1)!.y, 53);
  assert.equal(everyLine({ Title: words("Long", 12), ...rest, Contact: Array.from({ length: 40 }, (_, i) => `Contact line ${i}`).join("\n") }).at(-1)!.y, 53);
  // More text than one page holds goes on to a second one.
  const contact = Array.from({ length: 70 }, (_, i) => `Contact line ${i}`).join("\n");
  assert.equal(titleSheets(everyLine({ Title: "Short", ...rest, Contact: contact })).length, 2);
});

test("a Final Draft title page saved too long for its page gives up blank lines, not text", () => {
  const paragraph = (text: string, alignment: string) => `<Paragraph Alignment="${alignment}" SpaceBefore="0"><Text>${text}</Text></Paragraph>`;
  const blank = (count: number) => Array.from({ length: count }, () => paragraph("", "Left")).join("");
  const page = (space: string) => `<FinalDraft DocumentType="Script" Template="No" Version="6"><Content><Paragraph Type="Action"><Text>x</Text></Paragraph></Content><TitlePage><Content>`
    + blank(17) + paragraph("A LONG TITLE ".repeat(9).trim(), "Center") + blank(33) + paragraph("Agent", "Left") + paragraph("555 0100", "Left")
    + `<Paragraph Alignment="Right" SpaceBefore="${space}"><Text>November 2, 2026</Text></Paragraph></Content></TitlePage></FinalDraft>`;
  for (const space of ["0", "1e12"]) {
    const lines = titlePageLines(parseFdx(page(space)))!;
    assert.equal(lines.at(-1)!.runs[0]!.text, "November 2, 2026");
    assert.ok(lines.at(-1)!.y <= 53);
    assert.equal(lines.length, 5);
  }
});

test("a page break on a Final Draft title page starts a sheet, survives saving, and each sheet gives up only its own blank lines", async () => {
  const paragraph = (text: string, alignment = "Center", starts = "No") => `<Paragraph Alignment="${alignment}" SpaceBefore="0" StartsNewPage="${starts}"><Text>${text}</Text></Paragraph>`;
  const blank = (count: number) => paragraph("", "Left").repeat(count);
  const file = (content: string) => `<FinalDraft DocumentType="Script" Template="No" Version="6"><Content><Paragraph Type="Action"><Text>x</Text></Paragraph></Content><TitlePage><Content>${content}</Content></TitlePage></FinalDraft>`;
  const sheetsOf = (script: Pick<Script, "titlePage" | "fdx">) => titleSheets(titlePageLines(script)!).map((lines) => lines.map((line) => [line.y, line.runs[0]!.text]));
  assert.deepEqual(sheetsOf(parseFdx(file(paragraph("THE PIER") + paragraph("CAST", "Center", "Yes")))), [[[0, "THE PIER"]], [[0, "CAST"]]]);

  // The first sheet is a line too long. The second has room to spare, and keeps all of its blank lines.
  const script = parseFdx(file(blank(17) + paragraph("THE PIER") + blank(35) + paragraph("Agent", "Left") + paragraph("555 0100", "Left") + paragraph("", "Center", "Yes") + blank(4) + paragraph("CAST") + blank(1) + paragraph("ADA")));
  const sheets = [[[17, "THE PIER"], [52, "Agent"], [53, "555 0100"]], [[5, "CAST"], [7, "ADA"]]];
  assert.deepEqual(sheetsOf(script), sheets);
  // Saved as FDX, and in the app's own document.
  assert.match(writeFdx(script), /<TitlePage>[^]*StartsNewPage="Yes"/);
  assert.deepEqual(sheetsOf(parseFdx(writeFdx(script))), sheets);
  assert.deepEqual(sheetsOf(ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript(script).encodeState()).toScript()), sheets);

  // A sheet that is full to its last line has no empty one after it, and text that runs over comes before the next break.
  const rows = (count: number) => Array.from({ length: count }, (_, i) => paragraph(`Line ${i}`, "Left")).join("");
  assert.deepEqual(sheetsOf(parseFdx(file(rows(54) + paragraph("CAST", "Center", "Yes")))).map((lines) => lines.length), [54, 1]);
  assert.deepEqual(sheetsOf(parseFdx(file(rows(60) + paragraph("CAST", "Center", "Yes")))).map((lines) => lines.length), [54, 6, 1]);
  // On the first line there is nothing to break from. After blank lines Final Draft leaves that page empty.
  assert.deepEqual(sheetsOf(parseFdx(file(paragraph("THE PIER", "Center", "Yes")))), [[[0, "THE PIER"]]]);
  assert.deepEqual(sheetsOf(parseFdx(file(blank(3) + paragraph("THE PIER", "Center", "Yes")))), [[], [[0, "THE PIER"]]]);

  // Print, preview and PDF draw the same sheets.
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const drawings = printDrawings(script, ScreenplayDoc.fromScript(script), pagination, readPrintSettings({}));
  assert.deepEqual(drawings.map((drawing) => drawing.key), ["title", "title 2", "1"]);
  assert.deepEqual(drawings[1]!.items.map((item) => item.text), ["CAST", "ADA"]);
  assert.equal((await PDFDocument.load(await buildPdf(drawings, pagination.layout.page, { title: "The Pier" }))).getPageCount(), 3);
  // What starts a page is no longer part of the title.
  assert.equal(valuesOf(titleFields(script)).Title, "THE PIER");
});

test("reads the fields of a Final Draft style title page", () => {
  const paragraph = (text: string, alignment: string) => `<Paragraph Alignment="${alignment}"><Text>${text}</Text></Paragraph>`;
  const blank = (count: number) => Array.from({ length: count }, () => paragraph("", "Left")).join("");
  const xml = `<FinalDraft DocumentType="Script" Template="No" Version="6"><Content><Paragraph Type="Action"><Text>x</Text></Paragraph></Content><TitlePage><Content>`
    + blank(15) + paragraph("BIG TITLE", "Center") + blank(1) + paragraph("written by", "Center") + blank(1) + paragraph("Some Writer", "Center")
    + blank(2) + paragraph("Based on the book", "Center") + blank(20) + paragraph("Copyright 2026", "Left") + paragraph("Agency Name", "Left")
    + paragraph("agent@example.com", "Left") + paragraph("Revised Draft 2026", "Right") + `</Content></TitlePage></FinalDraft>`;
  const values = valuesOf(fieldsFromTitlePage(fdxTitlePage(parseFdx(xml))!));
  assert.deepEqual(values, {
    Title: "BIG TITLE", Credit: "written by", Author: "Some Writer", Source: "Based on the book",
    "Draft date": "Revised Draft 2026", Contact: "Agency Name\nagent@example.com", Copyright: "Copyright 2026",
  });
  // Printing uses Final Draft's own lines.
  const lines = titlePageLines(parseFdx(xml))!;
  assert.equal(lines.find((line) => line.runs[0]!.text === "BIG TITLE")!.y, 15);
});

test("saving the dialog keeps fields it does not show and the keys they were stored under", () => {
  const original = [
    { key: "Title", values: ["Old"] }, { key: "Authors", values: ["A. Writer"] }, { key: "Revision", values: ["Blue"] },
    { key: "Notes", values: ["Note one"] }, { key: "Format", values: ["Short"] },
  ];
  const values = { ...valuesOf(original), Title: "New", Copyright: "", "Draft date": "Draft 2" };
  assert.deepEqual(mergeFields(original, values), [
    { key: "Title", values: ["New"] }, { key: "Authors", values: ["A. Writer"] }, { key: "Revision", values: ["Blue"] },
    { key: "Format", values: ["Short"] }, { key: "Draft date", values: ["Draft 2"] },
  ]);
  const fountain = parseFountain(writeFountain({ titlePage: mergeFields(original, values), paragraphs: [] }));
  assert.deepEqual(fountain.titlePage.find((field) => field.key === "Revision")?.values, ["Blue"]);
});

test("a generated title page without a credit line reads back with the authors apart from the title", () => {
  const fields = fieldsOf({ Title: "Synthetic", Author: "A. Writer" });
  const values = valuesOf(fieldsFromTitlePage(titlePageNode(fields)));
  assert.equal(values.Title, "SYNTHETIC");
  assert.equal(values.Author, "A. Writer");
});

/** Scene 2 starts on line 28: page 2 on US Letter (54 lines), still page 1 on A4 (58 lines). */
function paperScript(): Script {
  const paragraphs: Script["paragraphs"] = [{ id: "h1", type: "sceneHeading", sceneId: "s1", runs: [{ text: "INT. ONE - DAY" }] }];
  for (let i = 0; i < 26; i++) paragraphs.push({ id: `a${i}`, type: "action", runs: [{ text: `Line ${i}.` }] });
  paragraphs.push({ id: "h2", type: "sceneHeading", sceneId: "s2", runs: [{ text: "INT. TWO - DAY" }] });
  paragraphs.push({ id: "b", type: "action", runs: [{ text: "End." }] });
  return { titlePage: [], paragraphs };
}

test("the views share one pagination per script, printing settings and locks, with the paper and locks applied", () => {
  const script = paperScript();
  const a4 = readPrintSettings({ "print.paper": "a4" });
  const letter = readPrintSettings({});
  const shared = sharedPagination(script, a4, () => null);
  assert.equal(sharedPagination(script, a4, () => null), shared, "the same object for the same script, settings and locks");
  assert.equal(sharedPagination(script, a4, () => []), shared, "empty lock array matches null locks");
  assert.equal(sharedPagination(script, readPrintSettings({ "print.paper": "a4", "print.header": "Blue" }), () => null), shared,
    "settings that don't move page breaks share it");
  // Print puts scene 2 on page 1 of A4; the navigator, cards, outline and reports must say so too.
  assert.equal(paginateForPrint(script, a4).positions.get("h2")!.page, 0);
  assert.equal(structureOf(script, shared).summaries[1]!.page, "1");
  assert.equal(structureOf(script).summaries[1]!.page, "2", "the default layout is US Letter");
  const onLetter = sharedPagination(script, letter, () => null);
  assert.notEqual(onLetter, shared);
  assert.equal(structureOf(script, onLetter).summaries[1]!.page, "2");
  // Locked pages keep their numbers in the shared pagination, and changing locks on the same Script invalidates it.
  const doc = ScreenplayDoc.fromScript(longScript());
  const locks = lockPages(doc, paginateForPrint(doc.toScript(), letter));
  doc.insertText("a5", 0, `${sentences(60)} `);
  const revisedScript = doc.toScript();
  const locked = sharedPagination(revisedScript, letter, () => locks);
  assert.ok(locked.pages.some((page) => page.number === "2A"));
  // A fresh array with identical lock values still hits the cache.
  assert.equal(sharedPagination(revisedScript, letter, () => locks.map((lock) => ({ ...lock }))), locked);
  // Unlocking (null locks) on the SAME Script object invalidates the cache and recomputes without A-pages.
  const unlocked = sharedPagination(revisedScript, letter, () => null);
  assert.notEqual(unlocked, locked);
  assert.ok(!unlocked.pages.some((page) => page.number === "2A"));
  // Relocking with modified lock data on the SAME Script object also invalidates the cache.
  const relocked = sharedPagination(revisedScript, letter, () => locks);
  assert.notEqual(relocked, unlocked);
  assert.ok(relocked.pages.some((page) => page.number === "2A"));
  const shiftedLocks: PageLock[] = locks.map((lock, index) => (index === 1 ? { ...lock, number: "2B" } : lock));
  const shifted = sharedPagination(revisedScript, letter, () => shiftedLocks);
  assert.notEqual(shifted, relocked);
  assert.ok(shifted.pages.some((page) => page.number === "2B"));
});

test("seedSharedPagination populates the shared cache and invalidates on settings or lock changes", () => {
  const script = paperScript();
  const letter = readPrintSettings({});
  const a4 = readPrintSettings({ "print.paper": "a4" });
  const noBreaks = readPrintSettings({ "print.dialogueBreaks": false });
  const noAuto = readPrintSettings({ "print.autoContinueds": false });

  // Seed a distinct Pagination object (sentinel) so we can prove sharedPagination returns it without recomputing.
  const seeded = paginateForPrint(script, letter);
  seedSharedPagination(script, letter, null, seeded);
  assert.equal(sharedPagination(script, letter, null), seeded);
  assert.equal(sharedPagination(script, readPrintSettings({ "print.header": "Draft", "print.sceneNumbers": "none" }), []), seeded,
    "non-paginating setting changes still hit the seeded entry");

  // Changing any paginating setting invalidates the seeded entry.
  assert.notEqual(sharedPagination(script, a4, null), seeded);
  seedSharedPagination(script, letter, null, seeded);
  assert.notEqual(sharedPagination(script, noBreaks, null), seeded);
  seedSharedPagination(script, letter, null, seeded);
  assert.notEqual(sharedPagination(script, noAuto, null), seeded);

  // Changing locks on the same Script invalidates the seeded entry.
  seedSharedPagination(script, letter, null, seeded);
  const fakeLocks: PageLock[] = [{ number: "1", paragraphId: "h1", offset: 0, level: 0 }];
  assert.notEqual(paginationKey(letter, null), paginationKey(letter, fakeLocks));
  const withLocks = sharedPagination(script, letter, fakeLocks);
  assert.notEqual(withLocks, seeded);

  // Seeding with locks returns the exact seeded object for matching locks and misses when unlocked.
  seedSharedPagination(script, letter, fakeLocks, withLocks);
  assert.equal(sharedPagination(script, letter, () => fakeLocks.map((lock) => ({ ...lock }))), withLocks);
  assert.notEqual(sharedPagination(script, letter, null), withLocks);
});

test("startLivePagination seeds worker results into sharedPagination without main-thread recomputation, and only as the pages of the script they were counted in", async (t) => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/print/live.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    packages: "external",
    plugins: [{
      name: "print-live-test-mocks",
      setup(plugin) {
        plugin.onResolve({ filter: /pagination\.worker\.ts\?worker$/ }, () => ({ path: "worker", namespace: "mock" }));
        plugin.onResolve({ filter: /^react$|\/core\/(app|hooks)\.ts$/ }, (args) => ({
          path: args.path === "react" ? "react" : args.path.split("/").at(-1)!,
          namespace: "mock",
        }));
        plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => {
          const map: Record<string, string> = {
            worker: "export default class MockPaginationWorker { constructor() { return globalThis.__createWorker(); } }",
            react: "export const useMemo = (fn) => fn(); export const useSyncExternalStore = (_sub, snap) => snap();",
            "app.ts": "export const app = globalThis.__app;",
            "hooks.ts": "export const useApp = (select) => select(globalThis.__app);",
          };
          return { contents: map[args.path]! };
        });
      },
    }],
  });

  type WorkerRequest = { id: number; script: Script; settings: ReturnType<typeof readPrintSettings>; locks: PageLock[] | null };
  type WorkerResponse = import("../src/renderer/features/print/pagination.worker.ts").PaginationResponse;

  const posted: WorkerRequest[] = [];
  let workerInstance: {
    onmessage: ((event: { data: WorkerResponse }) => void) | null;
    onerror: ((event: { message: string }) => void) | null;
    postMessage: (msg: WorkerRequest) => void;
    terminate: () => void;
  } | null = null;

  let paginateCalls = 0;
  const trackedEngine = {
    ...engine,
    paginate(...args: Parameters<typeof engine.paginate>) {
      paginateCalls++;
      return engine.paginate(...args);
    },
  };

  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const flushTimers = () => {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const cb of callbacks) cb();
  };

  const session = new DocumentSession(ScreenplayDoc.fromScript(longScript()));
  const appListeners = new Set<() => void>();
  const sessionListeners = new Set<(s: DocumentSession) => void>();
  const appliedBreaks: ReturnType<typeof pageBreaks>[] = [];
  const appliedMarks: ReturnType<typeof printMarks>[] = [];
  const app = {
    session,
    settings: {} as Record<string, unknown>,
    editor: {
      setPageBreaks: (breaks: ReturnType<typeof pageBreaks>) => { appliedBreaks.push(breaks); },
      setPrintMarks: (marks: ReturnType<typeof printMarks>) => { appliedMarks.push(marks); },
    },
    subscribe: (listener: () => void) => { appListeners.add(listener); return () => appListeners.delete(listener); },
    onSession: (listener: (s: DocumentSession) => void) => { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
    emitSettings: (patch: Record<string, unknown>) => {
      app.settings = { ...app.settings, ...patch };
      for (const listener of appListeners) listener();
    },
  };

  const moduleExports: { exports: Record<string, any> } = { exports: {} };
  runInNewContext(result.outputFiles[0]!.text, {
    module: moduleExports,
    exports: moduleExports.exports,
    require: (id: string) => {
      if (id === "@screenplay/engine") return trackedEngine;
      throw new Error(`Unexpected require: ${id}`);
    },
    console,
    Worker: class {},
    location: { protocol: "http:" },
    setTimeout: (fn: () => void) => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    __app: app,
    __createWorker: () => {
      workerInstance = {
        onmessage: null,
        onerror: null,
        postMessage: (msg: WorkerRequest) => { posted.push(msg); },
        terminate: () => {},
      };
      return workerInstance;
    },
  });

  const { startLivePagination, currentPagination, latestPagination, usePaginatedScript } = moduleExports.exports as {
    usePaginatedScript: () => import("../src/renderer/features/print/latest.ts").PaginatedScript;
    startLivePagination: (a: typeof app) => () => void;
    currentPagination: (a: typeof app, script?: Script) => Pagination;
    latestPagination: () => Pagination | null;
  };

  const replyFromWorker = (req: WorkerRequest) => {
    // Compute with the real engine (outside trackedEngine so main-thread paginateCalls stays untouched).
    const computed = engine.paginate(req.script, printOptions(req.script, req.settings, req.locks));
    workerInstance!.onmessage!({
      data: { id: req.id, pagination: structuredClone(computed) },
    });
    flushTimers();
  };

  const stop = startLivePagination(app);
  try {
    assert.equal(paginateCalls, 1, "initial startLivePagination paginates synchronously once");
    paginateCalls = 0;

    // 1. Edit document -> background worker runs -> reply seeds sharedPagination cache.
    session.edit(() => session.doc.insertText("a1", 0, "Added text. "));
    flushTimers();
    assert.equal(posted.length, 1);
    assert.equal(paginateCalls, 0, "background worker run does not paginate on main thread");

    const firstReq = posted[0]!;
    replyFromWorker(firstReq);
    const fromWorker = latestPagination()!;
    assert.ok(fromWorker);
    assert.equal(paginateCalls, 0);

    // Secondary views / exports calling currentPagination reuse the exact worker result with 0 recomputations.
    assert.equal(currentPagination(app), fromWorker, "currentPagination returns the exact worker-seeded Pagination");
    assert.equal(currentPagination(app, session.script()), fromWorker);
    assert.equal(paginateCalls, 0, "no synchronous re-pagination after worker seeded cache");

    // Non-paginating setting change does not invalidate the cached pagination.
    app.settings = { ...app.settings, "print.header": "Blue Revision" };
    assert.equal(currentPagination(app), fromWorker);
    assert.equal(paginateCalls, 0);

    // 2. Paginating setting change invalidates the cache.
    app.emitSettings({ "print.paper": "a4" });
    const a4Now = currentPagination(app);
    assert.notEqual(a4Now, fromWorker);
    assert.equal(paginateCalls, 1, "changing paper size invalidates the seeded cache and recomputes");
    assert.equal(linesPerPage(a4Now.layout.page), 58);

    // Worker finishes for A4 -> seeds A4 result.
    paginateCalls = 0;
    flushTimers();
    assert.equal(posted.length, 2);
    replyFromWorker(posted[1]!);
    const a4Worker = latestPagination()!;
    assert.equal(currentPagination(app), a4Worker);
    assert.equal(paginateCalls, 0);

    // 3. With several people typing, the script has always moved on when the worker answers. Its pages are shown all the
    // same, with each break where its text is now, but are kept only as those of the script they were counted in.
    session.edit(() => session.doc.insertText("a12", 0, `${sentences(90)} `));
    flushTimers();
    const older = posted[2]!;
    const olderVersion = session.version;
    const split = pageBreaks(paginateForPrint(older.script, older.settings, older.locks)).find((mark) => mark.paragraphId === "a12")!;
    session.edit(() => {
      session.doc.insertText("a12", 0, "Edit 2. ");
      session.doc.insertFormatted("a11", 4, "Cut this", { note: true });
    });
    flushTimers();
    assert.equal(posted.length, 3, "one request at a time");
    paginateCalls = 0;
    const snapshots = t.mock.method(session.doc, "toScript");
    replyFromWorker(older);
    const late = latestPagination()!;
    assert.equal(appliedMarks.at(-1)!.notes[0]?.paragraphId, "a11");
    assert.equal(usePaginatedScript().script, older.script);
    assert.equal(usePaginatedScript().version, olderVersion);
    assert.equal(usePaginatedScript().pagination, late);
    assert.equal(usePaginatedScript().sessionId, session.id);
    assert.equal(currentPagination(app, older.script), late);
    assert.equal(paginateCalls, 0);
    assert.equal(appliedBreaks.at(-1)!.find((mark) => mark.paragraphId === "a12")!.offset, split.offset! + "Edit 2. ".length);
    const firstDrawing = appliedBreaks.at(-1);
    app.editor = { ...app.editor };
    app.emitSettings({});
    assert.notEqual(appliedBreaks.at(-1), firstDrawing);
    assert.deepEqual(appliedBreaks.at(-1), firstDrawing, "returning to the editor keeps the adjusted break");
    assert.equal(snapshots.mock.callCount(), 0, "drawing a late page must not copy the script that is still being edited");
    assert.deepEqual(structuredClone(appliedMarks.at(-1)), printMarks(late, session.doc.toScript()));
    assert.notEqual(currentPagination(app), late, "currentPagination computes Edit 2 rather than returning older pages");
    assert.equal(paginateCalls, 1);

    // 4. Stale locks/settings even with matching requestId must NEVER seed cache or apply.
    app.emitSettings({ "print.paper": "letter" });
    flushTimers();
    const mismatchReq = posted[3]!;
    // Mutate settings silently (without firing subscribe/requestId) so only the paginationKey guard catches it.
    app.settings = { ...app.settings, "print.dialogueBreaks": false };
    const beforeMismatch = latestPagination();
    replyFromWorker(mismatchReq);
    assert.equal(latestPagination(), beforeMismatch, "mismatched settings reply is rejected");
    paginateCalls = 0;
    const afterMismatch = currentPagination(app);
    assert.equal(paginateCalls, 1, "rejected worker reply did not seed stale settings into cache");
    assert.notEqual(afterMismatch, beforeMismatch);

    // Reset settings cleanly and test page lock seeding + lock invalidation on the SAME Script object.
    app.emitSettings({ "print.paper": "letter", "print.dialogueBreaks": true });
    flushTimers();
    replyFromWorker(posted[4]!);

    // Lock pages and insert long text so page 2A appears, then let the worker compute with locks.
    session.edit(() => {
      const locks = lockPages(session.doc, paginateForPrint(session.script(), readPrintSettings(app.settings)));
      assert.ok(locks.length >= 2);
      session.doc.insertText("a5", 0, `${sentences(60)} `);
    });
    flushTimers();
    const lockedReq = posted[5]!;
    assert.ok(lockedReq.locks && lockedReq.locks.length >= 2);
    paginateCalls = 0;
    replyFromWorker(lockedReq);
    const lockedFromWorker = latestPagination()!;
    assert.ok(lockedFromWorker.pages.some((page) => page.number === "2A"));
    const lockedScript = session.script();
    assert.equal(currentPagination(app, lockedScript), lockedFromWorker, "worker-seeded locked pagination hits cache");
    assert.equal(paginateCalls, 0);

    // Unlock pages: even if a view still passes the SAME Script object reference, cache MUST miss and recompute unlocked!
    session.edit(() => unlockPages(session.doc));
    paginateCalls = 0;
    const unlockedSameScript = currentPagination(app, lockedScript);
    assert.equal(paginateCalls, 1, "unlocking invalidates cached pagination even for the same Script object");
    assert.notEqual(unlockedSameScript, lockedFromWorker);
    assert.ok(!unlockedSameScript.pages.some((page) => page.number === "2A"));
  } finally {
    stop();
  }
});

test("PDF export finds characters the built-in Courier can't print, and where they are", async () => {
  const script: Script = { titlePage: [{ key: "Title", values: ["Ωmega"] }], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "Hello 李. Café, “quotes” and — dashes print. Ж and 李 again." }] },
  ] };
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const drawings = drawPages(script, pagination, { sceneNumbers: "both", header: "", titlePage: titlePageLines(script, pagination.layout.page) });
  const missing = unprintable(drawings, await pdfCharacters());
  assert.deepEqual(missing.map((entry) => [entry.char, entry.pages]), [["Ω", ["title"]], ["李", ["1"]], ["Ж", ["1"]]]);
  assert.equal(describeUnprintable(missing), "Ω (the title page), 李 (page 1) and Ж (page 1)");
  assert.equal(pageList(["title", "2", "3", "5", "8", "9"]), "the title page and pages 2, 3, 5 and 2 more");
  assert.deepEqual(unprintable(drawings.slice(0, 0), await pdfCharacters()), []);
});

test("PDF export joins an accent typed as two characters, and names an invisible character by its code", async () => {
  // "e" followed by a combining acute accent, as text pasted from some Mac apps arrives, and a zero-width space.
  const script: Script = { titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "Cafe\u0301 au lait.\u200B" }] },
  ] };
  const pagination = paginateForPrint(script, readPrintSettings({}));
  const drawings = drawPages(script, pagination, { sceneNumbers: "none", header: "", titlePage: null });
  const missing = unprintable(drawings, await pdfCharacters());
  assert.deepEqual(missing.map((entry) => entry.char), ["\u200B"], "the accent joins its letter as é, which Courier has");
  assert.equal(describeUnprintable(missing), "U+200B, an invisible character (page 1)");
  const pdf = await PDFDocument.load(await buildPdf(drawings, pagination.layout.page, { title: "Cafe" }));
  const drawn = pdf.context.enumerateIndirectObjects().map(([, object]) => object)
    .filter((object): object is PDFRawStream => object instanceof PDFRawStream)
    .map((stream) => new TextDecoder("latin1").decode(decodePDFRawStream(stream).decode())).join("\n").toUpperCase();
  assert.ok(drawn.includes("<436166E9"), "Café is drawn with WinAnsi é, not as Cafe?");
});

test("right-to-left paragraphs print as one bidi line from their margin", async () => {
  const { rightToLeft, drawPages, pageSvg } = await import("../src/renderer/features/print/pages.ts");
  const { paginate } = await import("@screenplay/engine");
  type Script = import("@screenplay/engine").Script;
  assert.equal(rightToLeft("שלום עולם?"), true);
  assert.equal(rightToLeft("? שלום"), true);
  assert.equal(rightToLeft("She says שלום"), false);
  assert.equal(rightToLeft("مرحبا"), true);
  assert.equal(rightToLeft("123 ..."), false);
  assert.equal(rightToLeft("١ English"), false);
  assert.equal(rightToLeft("، English"), false);
  assert.equal(rightToLeft("ქართული שלום"), false);
  assert.equal(rightToLeft("ـمرحبا عالم"), true);
  assert.equal(rightToLeft("\u200F123 abc"), true);
  assert.equal(rightToLeft("\u200Eשלום"), false);
  assert.equal(rightToLeft("Ⅻ שלום"), false);
  const noted = { titlePage: [], paragraphs: [{ id: "a", type: "action" as const, runs: [{ text: "שלום", note: true as const }, { text: "Hello ", bold: true }, { text: "world" }] }] } as Script;
  const [plain] = drawPages(noted, paginate(noted), { titlePage: null, sceneNumbers: "none", header: "" } as any);
  assert.equal(plain!.items.some((item) => item.rtl), false);
  const script = { titlePage: [], paragraphs: [
    { id: "c", type: "character" as const, runs: [{ text: "RIVKA" }] },
    { id: "d", type: "dialogue" as const, runs: [{ text: "אמרתי " }, { text: "לא", bold: true }, { text: "?" }] },
  ] } as Script;
  const pagination = paginate(script);
  const [drawing] = drawPages(script, pagination, { titlePage: null, sceneNumbers: "none", header: "" } as any);
  const line = drawing!.items.find((item) => item.text.includes("אמרתי"))!;
  assert.deepEqual(line.rtl?.map((run) => [run.text, !!run.bold]), [["אמרתי ", false], ["לא", true], ["?", false]]);
  assert.match(pageSvg(drawing!, pagination.layout.page), /direction="rtl"[^>]*text-anchor="end">.*<tspan font-weight="bold">לא<\/tspan>/);
});
