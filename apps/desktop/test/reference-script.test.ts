import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ScreenplayDoc, parseFdx, parseFountain, plainText, writeFdx, type Paragraph } from "@screenplay/engine";

import { clipboardJson, leavesDualBlock, pasteTarget, readClipboard } from "../src/renderer/features/editor/clipboard.ts";
import {
  clipboardParagraphs, copySelection, cutParagraphs, isReferenceFileName, referenceClipboard, referenceCss, sceneEntries,
} from "../src/renderer/features/reference/model.ts";

const SCRIPT = parseFountain([
  "INT. FERRY DECK - NIGHT",
  "",
  "Rain on the rail.",
  "",
  "MAYA",
  "(quietly)",
  "We're not turning back.",
  "",
  "EXT. HARBOR - DAWN",
  "",
  "Gulls.",
  "",
].join("\n"));

const rows = (paragraphs: readonly Paragraph[]) => paragraphs.map((p) => [p.type, plainText(p.runs)]);
const indexOf = (text: string) => SCRIPT.paragraphs.findIndex((p) => plainText(p.runs) === text);

test("the jump menu lists every scene heading with its number", () => {
  assert.deepEqual(sceneEntries(SCRIPT).map((s) => [s.index, s.label]), [
    [indexOf("INT. FERRY DECK - NIGHT"), "1. INT. FERRY DECK - NIGHT"],
    [indexOf("EXT. HARBOR - DAWN"), "2. EXT. HARBOR - DAWN"],
  ]);
  const numbered = { ...SCRIPT, paragraphs: SCRIPT.paragraphs.map((p) => p.type === "sceneHeading" ? { ...p, sceneNumber: "4A" } : p) };
  assert.equal(sceneEntries(numbered)[0]!.label, "4A. INT. FERRY DECK - NIGHT");
});

test("a selection from mid-cue to mid-dialogue keeps each element's type and only the selected text", () => {
  const cut = cutParagraphs(SCRIPT.paragraphs, { index: indexOf("MAYA"), offset: 0 }, { index: indexOf("We're not turning back."), offset: 9 });
  assert.deepEqual(rows(cut), [["character", "MAYA"], ["parenthetical", "(quietly)"], ["dialogue", "We're not"]]);
});

test("a selection ending at the start of a paragraph or starting at the end of one leaves that paragraph out", () => {
  const cue = indexOf("MAYA"), line = indexOf("We're not turning back.");
  const cut = cutParagraphs(SCRIPT.paragraphs, { index: cue - 1, offset: Infinity }, { index: line + 1, offset: 0 });
  assert.deepEqual(rows(cut), [["character", "MAYA"], ["parenthetical", "(quietly)"], ["dialogue", "We're not turning back."]]);
  assert.deepEqual(cutParagraphs(SCRIPT.paragraphs, { index: 3, offset: 0 }, { index: 2, offset: 0 }), []);
});

test("copied paragraphs leave Final Draft extras, tags, revisions and scene numbers behind", () => {
  const source: Paragraph[] = [
    { id: "h", type: "sceneHeading", sceneId: "s1", sceneNumber: "12", runs: [{ text: "INT. HOLD - NIGHT", fdx: { RevisionID: "2" } }], fdx: { attrs: [["Number", "12"]] } },
    { id: "a", type: "action", runs: [{ text: "A ", styleExtra: "Shadow" }, { text: "crate", bold: true, fdx: { TagNumber: "3" } }, { text: " check", note: true }] },
    { id: "c", type: "character", dual: { block: "d1", side: 1 }, runs: [{ text: "ANA" }] },
  ];
  const clean = clipboardParagraphs(source);
  assert.deepEqual(clean, [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. HOLD - NIGHT" }] },
    { id: "a", type: "action", runs: [{ text: "A " }, { text: "crate", bold: true }, { text: " check", note: true }] },
    // Only one side of the dual block was copied, so it pastes as an ordinary speech.
    { id: "c", type: "character", runs: [{ text: "ANA" }] },
  ]);
  const both = clipboardParagraphs([source[2]!, { id: "d", type: "character", dual: { block: "d1", side: 2 }, runs: [{ text: "BO" }] }]);
  assert.deepEqual(both.map((p) => p.dual), [{ block: "d1", side: 1 }, { block: "d1", side: 2 }]);
});

test("one whole paragraph copied from the reference pastes as that element; part of one pastes as text", () => {
  const heading = indexOf("INT. FERRY DECK - NIGHT");
  // A triple click selects to the start of the next paragraph.
  const whole = copySelection(SCRIPT.paragraphs, { index: heading, offset: 0 }, { index: heading + 1, offset: 0 })!;
  assert.equal(JSON.parse(whole.json).whole, true);
  const pasted = readClipboard(whole.json, whole.text);
  assert.ok(pasted && "paragraphs" in pasted);
  assert.deepEqual(rows(pasted.paragraphs), [["sceneHeading", "INT. FERRY DECK - NIGHT"]]);

  const part = copySelection(SCRIPT.paragraphs, { index: heading, offset: 0 }, { index: heading, offset: 9 })!;
  assert.equal(JSON.parse(part.json).whole, undefined);
  assert.deepEqual(readClipboard(part.json, part.text), { runs: [{ text: "INT. FERR" }] });

  // The editor's own one-paragraph copies, whole or not, still paste as text in the current element.
  assert.deepEqual(readClipboard(clipboardJson([SCRIPT.paragraphs[heading]!]), "INT. FERRY DECK - NIGHT"), { runs: [{ text: "INT. FERRY DECK - NIGHT" }] });
});

const DUAL: Paragraph[] = [
  { id: "c1", type: "character", dual: { block: "b", side: 1 }, runs: [{ text: "ANA" }] },
  { id: "d1", type: "dialogue", dual: { block: "b", side: 1 }, runs: [{ text: "Left line." }] },
  { id: "c2", type: "character", dual: { block: "b", side: 2 }, runs: [{ text: "BO" }] },
  { id: "d2", type: "dialogue", dual: { block: "b", side: 2 }, runs: [{ text: "Right line." }] },
];

/** Paste the copy into an empty script, save it as FDX and read it back: [type, text, side] per paragraph. */
function pasteSaveReopen(copy: { text: string; json: string }) {
  const pasted = readClipboard(copy.json, copy.text);
  assert.ok(pasted && "paragraphs" in pasted);
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "a", type: "action", runs: [{ text: "Start." }] }] });
  doc.insertParagraphsAt({ paragraphId: "a", offset: "Start.".length }, pasted.paragraphs);
  const reopened = parseFdx(writeFdx(doc.toScript()));
  return reopened.paragraphs.slice(1).map((p) => [p.type, plainText(p.runs), p.dual?.side ?? 0]);
}

test("a whole dual-dialogue block keeps its columns through paste, FDX save and reopen", () => {
  const copy = copySelection(DUAL, { index: 0, offset: 0 }, { index: 3, offset: Infinity })!;
  assert.deepEqual(pasteSaveReopen(copy), [
    ["character", "ANA", 1], ["dialogue", "Left line.", 1], ["character", "BO", 2], ["dialogue", "Right line.", 2],
  ]);
});

test("part of a dual block without the left cue pastes as plain speeches, which survive save and reopen", () => {
  // From the left dialogue through the right speech. Kept dual, a reopened FDX would put it all in the left column.
  const copy = copySelection(DUAL, { index: 1, offset: 0 }, { index: 3, offset: Infinity })!;
  assert.deepEqual(JSON.parse(copy.json).paragraphs.map((p: Paragraph) => p.dual), [undefined, undefined, undefined]);
  assert.deepEqual(pasteSaveReopen(copy), [["dialogue", "Left line.", 0], ["character", "BO", 0], ["dialogue", "Right line.", 0]]);
  // A block whose left side holds two cues, or whose right side lacks its cue, is flattened too.
  const twoCues = clipboardParagraphs([DUAL[0]!, { ...DUAL[0]!, id: "x" }, DUAL[2]!, DUAL[3]!]);
  assert.ok(twoCues.every((p) => !p.dual));
  assert.ok(clipboardParagraphs([DUAL[0]!, DUAL[1]!, DUAL[3]!]).every((p) => !p.dual));
});

test("what Copy writes is what the script's Paste reads: whole paragraphs with their types", () => {
  const cut = cutParagraphs(SCRIPT.paragraphs, { index: indexOf("MAYA"), offset: 0 }, { index: indexOf("We're not turning back."), offset: Infinity });
  const data = referenceClipboard(cut)!;
  assert.match(data.text, /MAYA\n\(quietly\)\nWe're not turning back\./);
  const pasted = readClipboard(data.json, data.text);
  assert.ok(pasted && "paragraphs" in pasted);
  assert.deepEqual(rows(pasted.paragraphs), [["character", "MAYA"], ["parenthetical", "(quietly)"], ["dialogue", "We're not turning back."]]);
  // An empty selection copies nothing, so the clipboard keeps what it had.
  assert.equal(referenceClipboard(cutParagraphs(SCRIPT.paragraphs, { index: 1, offset: 0 }, { index: 1, offset: 0 })), null);
});

test("the layout follows the file's element settings, as percentages of the panel's text column", () => {
  const css = referenceCss(SCRIPT);
  // Final Draft defaults: the leftmost element starts at 1.0", the widest ends at 7.5", so a 6.5" column.
  assert.match(css, /\.reference-t-dialogue \{ margin-left: 23\.077%; width: 53\.846%;/);
  assert.match(css, /\.reference-t-character \{[^}]*text-transform: uppercase;/);
  assert.match(css, /\.reference-t-parenthetical \{[^}]*text-indent: -1\.538%;/);
  const fdx = readFileSync(join(import.meta.dirname, "../../../docs/guide/sample/Night-Ferry-tagged.fdx"), "utf8");
  const own = referenceCss(parseFdx(fdx));
  assert.match(own, /\.reference-t-action \{ margin-left: [\d.]+%; width: [\d.]+%;/);
  assert.doesNotMatch(own, /NaN|undefined/);
});

test("only script files are taken from a drop", () => {
  for (const name of ["Night Ferry.fdx", "a.FOUNTAIN", "draft.screenplay", "notes.txt"]) assert.equal(isReferenceFileName(name), true, name);
  for (const name of ["poster.pdf", "fdx", "script.fdx.zip", ""]) assert.equal(isReferenceFileName(name), false, name);
});

test("a dual block interrupted by another paragraph is judged as two blocks, as the FDX writer writes it", () => {
  const interrupted: Paragraph[] = [DUAL[0]!, DUAL[1]!, { id: "x", type: "action", runs: [{ text: "Thunder." }] }, DUAL[2]!, DUAL[3]!];
  // Each part holds one side only, so neither survives a save as two columns: both paste as plain speeches.
  const copy = copySelection(interrupted, { index: 0, offset: 0 }, { index: 4, offset: Infinity })!;
  assert.ok(JSON.parse(copy.json).paragraphs.every((p: Paragraph) => !p.dual));
  assert.deepEqual(pasteSaveReopen(copy), [
    ["character", "ANA", 0], ["dialogue", "Left line.", 0], ["action", "Thunder.", 0], ["character", "BO", 0], ["dialogue", "Right line.", 0],
  ]);
});

test("a whole-paragraph paste from anywhere brings only its element type and text", () => {
  const json = JSON.stringify({ whole: true, paragraphs: [{
    id: "p", type: "action", runs: [{ text: "Hi", bold: true }],
    dual: { block: "b", side: 2 }, startsNewPage: true, boneyard: true, alignment: "Center", depth: 2, sceneNumber: "9",
  }] });
  assert.deepEqual(readClipboard(json, "Hi"), { paragraphs: [{ id: "p", type: "action", runs: [{ text: "Hi", bold: true }] }] });
});

/** A script with a dual block between two action lines, as a document. */
function dualDoc() {
  return ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "a", type: "action", runs: [{ text: "Before." }] }, ...DUAL, { id: "z", type: "action", runs: [{ text: "After." }] },
  ] });
}

/** Paste paragraphs at a caret the way the editor does, save as FDX and reopen: [type, text, side] per paragraph. */
function pasteIntoDual(at: { paragraphId: string; offset: number }, pasted: Paragraph[]) {
  const doc = dualDoc();
  doc.insertParagraphsAt(pasteTarget(doc.paragraphs(), at), pasted);
  return parseFdx(writeFdx(doc.toScript())).paragraphs.map((p) => [p.type, plainText(p.runs), p.dual?.side ?? 0]);
}

test("a heading pasted into the middle of dual dialogue goes after the block, which keeps its columns after save", () => {
  const heading: Paragraph = { id: "h", type: "sceneHeading", runs: [{ text: "INT. HOLD - NIGHT" }] };
  const expected = [
    ["action", "Before.", 0],
    ["character", "ANA", 1], ["dialogue", "Left line.", 1], ["character", "BO", 2], ["dialogue", "Right line.", 2],
    ["sceneHeading", "INT. HOLD - NIGHT", 0], ["action", "After.", 0],
  ];
  // Whole-paragraph paste in the middle of the left speech.
  assert.deepEqual(pasteIntoDual({ paragraphId: "d1", offset: 4 }, [heading]), expected);
  // Several paragraphs, and an empty-looking caret at the start of the right cue, go the same way.
  const action: Paragraph = { id: "q", type: "action", runs: [{ text: "Rain." }] };
  assert.deepEqual(pasteIntoDual({ paragraphId: "c2", offset: 0 }, [heading, action]), [...expected.slice(0, 6), ["action", "Rain.", 0], ["action", "After.", 0]]);
  // At the very start of the block, before it.
  assert.deepEqual(pasteTarget(dualDoc().paragraphs(), { paragraphId: "c1", offset: 0 }), { paragraphId: "c1", offset: 0 });
  // Outside a block, at the caret.
  assert.deepEqual(pasteTarget(dualDoc().paragraphs(), { paragraphId: "a", offset: 2 }), { paragraphId: "a", offset: 2 });
});

test("a selection leaves a dual block only when it starts inside the block and ends past it", () => {
  const paragraphs = dualDoc().paragraphs();
  const at = (paragraphId: string, offset = 1) => ({ paragraphId, offset });
  assert.equal(leavesDualBlock(paragraphs, at("d1"), at("d2")), false);
  assert.equal(leavesDualBlock(paragraphs, at("c1"), at("c1", 3)), false);
  assert.equal(leavesDualBlock(paragraphs, at("d1"), at("z")), true);
  assert.equal(leavesDualBlock(paragraphs, at("a"), at("d1")), false);
});

test("a whole dialogue paragraph copied from the reference and pasted into a left speech keeps both columns after save", () => {
  const copy = copySelection(DUAL, { index: 1, offset: 0 }, { index: 2, offset: 0 })!;
  const pasted = readClipboard(copy.json, copy.text);
  assert.ok(pasted && "paragraphs" in pasted);
  assert.deepEqual(pasted.paragraphs.map((p) => [p.type, plainText(p.runs), p.dual]), [["dialogue", "Left line.", undefined]]);
  // In the middle of the left speech, and at its very start (past the block's first paragraph): after the block.
  for (const at of [{ paragraphId: "d1", offset: 4 }, { paragraphId: "d1", offset: 0 }]) {
    assert.deepEqual(pasteIntoDual(at, pasted.paragraphs), [
      ["action", "Before.", 0],
      ["character", "ANA", 1], ["dialogue", "Left line.", 1], ["character", "BO", 2], ["dialogue", "Right line.", 2],
      ["dialogue", "Left line.", 0], ["action", "After.", 0],
    ]);
  }
});
