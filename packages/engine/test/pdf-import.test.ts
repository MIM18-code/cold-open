import assert from "node:assert/strict";
import { test } from "node:test";

import { inspectPdf, plainText, scriptFromPdf, type PdfText } from "../src/index.ts";

const span = (x: number, y: number, text: string, width = text.length * 7): PdfText => ({ x, y, text, width, height: 12 });
const page = (...items: PdfText[]) => ({ width: 612, height: 792, items });
const script = (...pages: ReturnType<typeof page>[]) => scriptFromPdf(inspectPdf(pages));
const elements = (s: ReturnType<typeof script>) => s.paragraphs.map(p => [p.type, plainText(p.runs)]);

test("PDF imports rebuild title fields, line wraps and numbered scenes in reading order", () => {
  const pdf = inspectPdf([
    page(span(264, 245, "NIGHT TRAIN"), span(266, 288, "Written by"), span(264, 320, "Zoe Banks"), span(90, 630, "mail@example.org")),
    page(span(525, 90, "7A"), span(108, 90, "INT. DEPOT - NIGHT"), span(54, 90, "7A"),
      span(108, 126, "out."), span(108, 114, "The light flickers"), span(252, 150, "ANA"), span(207, 162, "(quietly)"),
      span(184, 174, "Sy", 14), span(198, 173, "dney."), span(244, 174, "Wait."), span(182, 186, "Where is it?"), span(417, 216, "CUT TO:")),
  ]);
  assert.equal(pdf.titlePage, true);
  const copy = scriptFromPdf(pdf);
  assert.deepEqual(copy.titlePage, [
    { key: "Title", values: ["NIGHT TRAIN"] }, { key: "Credit", values: ["Written by"] },
    { key: "Author", values: ["Zoe Banks"] }, { key: "Contact", values: ["mail@example.org"] },
  ]);
  assert.equal(copy.paragraphs[0]?.sceneNumber, "7A");
  assert.deepEqual(elements(copy), [["sceneHeading", "INT. DEPOT - NIGHT"], ["action", "The light flickers out."],
    ["character", "ANA"], ["parenthetical", "(quietly)"], ["dialogue", "Sydney. Wait. Where is it?"], ["transition", "CUT TO:"]]);
  assert.deepEqual(scriptFromPdf(pdf, false).titlePage, []);
  assert.equal(elements(scriptFromPdf(pdf, false))[0]![1], "NIGHT TRAIN");
});

test("title pages can omit the credit and put a date beside the contact details", () => {
  const copy = script(page(span(274, 274, "THE LAST"), span(285, 286, "FERRY"), span(274, 322, "Jo Rivera"),
    span(72, 706, "Rain City"), span(72, 718, "555-123-4567"), span(463, 718, "Nov 8, 2026")),
    page(span(108, 90, "INT. DEPOT - NIGHT")));
  assert.deepEqual(copy.titlePage, [
    { key: "Title", values: ["THE LAST", "FERRY"] }, { key: "Author", values: ["Jo Rivera"] },
    { key: "Contact", values: ["Rain City", "555-123-4567"] }, { key: "Draft date", values: ["Nov 8, 2026"] },
  ]);
});

test("PDF headers can be kept, and speech joins only across matched (MORE) and (CONT'D) markers", () => {
  const pdf = inspectPdf([
    page(span(108, 42, "NIGHT TRAIN"), span(513, 42, "1."), span(108, 90, "EXT. TRACKS - DAWN"), span(252, 656, "ANA"),
      span(187, 668, "It was"), span(252, 680, "(MORE)")),
    page(span(108, 42, "NIGHT TRAIN"), span(513, 42, "2."), span(252, 90, "ANA (CONT’D)"), span(187, 102, "right here."),
      span(252, 126, "ANA"), span(187, 138, "An hour ago."), span(252, 150, "(MORE)")),
    page(span(252, 90, "BILL (CONT'D)"), span(187, 102, "Heading east.")),
  ]);
  assert.equal(pdf.furniture.size, 2);
  assert.deepEqual(elements(scriptFromPdf(pdf)), [["sceneHeading", "EXT. TRACKS - DAWN"], ["character", "ANA"],
    ["dialogue", "It was right here."], ["character", "ANA"], ["dialogue", "An hour ago."], ["parenthetical", "(MORE)"],
    ["character", "BILL (CONT'D)"], ["dialogue", "Heading east."]]);
  assert.equal(elements(scriptFromPdf(pdf, false, false))[0]![1], "NIGHT TRAIN 1.");
});

test("PDFs with two speeches side by side keep each column in its own dual dialogue", () => {
  const s = script(page(span(182, 90, "ANA"), span(378, 90, "BILL"),
    span(119, 102, "On the"), span(346, 102, "(laughs)"), span(119, 114, "train."), span(317, 114, "I know."), span(108, 138, "A train whistles.")));
  assert.deepEqual(elements(s), [["character", "ANA"], ["dialogue", "On the train."], ["character", "BILL"],
    ["parenthetical", "(laughs)"], ["dialogue", "I know."], ["action", "A train whistles."]]);
  assert.deepEqual(s.paragraphs.map(p => p.dual?.side), [1, 1, 2, 2, 2, undefined]);
  assert.equal(s.paragraphs[0]?.dual?.block, s.paragraphs[4]?.dual?.block);
});

test("PDFs with missing or scanned pages never produce an empty imported screenplay", () => {
  assert.throws(() => inspectPdf([page(), page(span(500, 41, "2."))]), /OCR/);
  const pdf = inspectPdf([page(span(252, 80, "CAPTAIN"), span(180, 92, "Come in.")), page(), { width: 0, height: 0, items: [span(108, 90, "Ignored")] }]);
  assert.equal(pdf.titlePage, false);
  assert.deepEqual(pdf.emptyPages, [2, 3]);
  assert.deepEqual(elements(scriptFromPdf(pdf)), [["character", "CAPTAIN"], ["dialogue", "Come in."]]);
});

test("PDF speech continues across a second page break even when the first cue already had (CONT'D)", () => {
  const s = script(
    page(span(108, 90, "EXT. TRACKS - DAWN"), span(252, 656, "ANA (CONT'D)"), span(187, 668, "Still talking"), span(252, 680, "(MORE)")),
    page(span(252, 90, "ANA (CONT'D)"), span(187, 102, "across the page.")),
  );
  assert.deepEqual(elements(s), [["sceneHeading", "EXT. TRACKS - DAWN"], ["character", "ANA (CONT'D)"], ["dialogue", "Still talking across the page."]]);
});

test("a centered line in a PDF stays centered, and short names over speech stay names", () => {
  const middle = (y: number, text: string) => span(324 - text.length * 3.5, y, text);
  const s = script(page(span(108, 90, "INT. DEPOT - NIGHT"), middle(114, "SUPER: BASED ON"), middle(126, "a true story"),
    span(252, 150, "BILL"), span(180, 162, "Heading east."), middle(186, "FIN"), span(108, 210, "The lights go out."), span(252, 234, "ANA"), span(180, 246, "Wait."),
    middle(270, "THE END"), span(417, 294, "CUT TO:")));
  assert.deepEqual(s.paragraphs.map((p) => [p.type, plainText(p.runs), p.alignment]), [
    ["sceneHeading", "INT. DEPOT - NIGHT", undefined], ["action", "SUPER: BASED ON\na true story", "Center"],
    ["character", "BILL", undefined], ["dialogue", "Heading east.", undefined], ["action", "FIN", "Center"], ["action", "The lights go out.", undefined],
    ["character", "ANA", undefined], ["dialogue", "Wait.", undefined], ["action", "THE END", "Center"], ["transition", "CUT TO:", undefined],
  ]);
});

test("a long name over speech in a PDF is a name even when both lines look centered", () => {
  const speech = "Please put your bags on the counter.";
  const s = script(page(span(108, 90, "INT. DEPOT - NIGHT"), span(252, 114, "WOMAN AT THE COUNTER"), span(190, 126, speech)));
  assert.deepEqual(s.paragraphs.map((p) => [p.type, plainText(p.runs), p.alignment]), [
    ["sceneHeading", "INT. DEPOT - NIGHT", undefined], ["character", "WOMAN AT THE COUNTER", undefined], ["dialogue", speech, undefined]]);
  const card = script(page(span(108, 90, "INT. DEPOT - NIGHT"), span(252, 114, "THE END OF THE WORLD"), span(295, 126, "Part One")));
  assert.deepEqual(card.paragraphs.map((p) => [p.type, p.alignment]), [["sceneHeading", undefined], ["action", "Center"]]);
  // Names that start elsewhere in the file do so here too.
  const other = script(page(span(108, 90, "INT. DEPOT - NIGHT"), span(266, 114, "BILL"), span(180, 126, "Hi."), span(266, 150, "WOMAN AT COUNTER"), span(190, 162, speech)));
  assert.deepEqual(other.paragraphs.map((p) => p.type), ["sceneHeading", "character", "dialogue", "character", "dialogue"]);
});

test("revision marks in the right margin stay out of headings, cues and speech", () => {
  for (const x of [550, 580]) {
    const mark = (y: number) => span(x, y, "*");
    const s = script(page(span(54, 90, "7A"), span(108, 90, "INT. CABIN - DAY 1"), span(525, 90, "7A"), mark(90),
      span(108, 114, "The pier is empty."), mark(114), mark(126), span(252, 150, "LIV"), mark(150), span(182, 162, "We leave on the tide."), mark(162),
      span(108, 190, "INT. PIER - DAY"), span(533, 190, "8 *", 21)));
    assert.deepEqual(elements(s), [["sceneHeading", "INT. CABIN - DAY 1"], ["action", "The pier is empty."], ["character", "LIV"],
      ["dialogue", "We leave on the tide."], ["sceneHeading", "INT. PIER - DAY"]]);
    assert.deepEqual(s.paragraphs.filter(p => p.type === "sceneHeading").map(p => p.sceneNumber), ["7A", "8"]);
  }
  assert.deepEqual(elements(script(page(span(108, 90, "INT. CABIN - DAY"), span(108, 114, "A sign: * CLOSED *")))).at(-1), ["action", "A sign: * CLOSED *"]);
});

test("numbered CONTINUED lines are dropped and numbered OMITTED lines stay as omitted scenes", () => {
  const both = (y: number, label: string, text: string) => [span(54, y, label), span(108, y, text), span(525, y, label)];
  const s = script(page(...both(90, "12", "INT. CABIN - DAY"), span(108, 114, "Rain."), ...both(140, "13", "OMITTED")),
    page(...both(48, "12", "CONTINUED:"), ...both(90, "14", "EXT. PIER - DAY"), span(108, 114, "Fog.")),
    page(...both(72, "14", "CONTINUED: (2)"), span(108, 100, "The fog lifts.")));
  assert.deepEqual(elements(s), [["sceneHeading", "INT. CABIN - DAY"], ["action", "Rain."], ["sceneHeading", "OMITTED"],
    ["sceneHeading", "EXT. PIER - DAY"], ["action", "Fog."], ["action", "The fog lifts."]]);
  assert.equal(s.paragraphs[2]!.sceneNumber, "13");
  // A number close to its heading joins it into one piece; the page's left margin is still the heading's.
  const near = (y: number, label: string, text: string) => [span(72, y, label, 18), span(108, y, text), span(520, y, label, 18)];
  const tight = script(page(...near(90, "112", "INT. CABIN - DAY"), span(252, 114, "ANN"), span(180, 126, "Hello there."), ...near(160, "113", "OMITTED")));
  assert.deepEqual(elements(tight), [["sceneHeading", "INT. CABIN - DAY"], ["character", "ANN"], ["dialogue", "Hello there."], ["sceneHeading", "OMITTED"]]);
});
