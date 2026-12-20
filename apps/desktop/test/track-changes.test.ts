import assert from "node:assert/strict";
import { test } from "node:test";
import { newRevisionSet, plainText, revisedRanges, ScreenplayDoc, setSceneNumbersLocked, updateRevisionState, type Paragraph } from "@screenplay/engine";

import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { fdxText, fountainText } from "../src/renderer/features/file/formats.ts";
import { nativeOnlyFeatures } from "../src/renderer/features/file/preflight.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { CHANGE, changes, decide, fragmentText, setTracking, tracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const script = (): Paragraph[] => [
  { id: "slug", type: "sceneHeading", sceneId: "scene", sceneNumber: "7B", runs: [{ text: "INT. LAB - DAY" }] },
  { id: "a", type: "action", runs: [{ text: "Blue", italic: true, fdx: { Color: "#345678" } }, { text: " lights." }] },
  { id: "b", type: "character", runs: [{ text: "ASH" }] },
  { id: "c", type: "dialogue", runs: [{ text: "It's on." }] },
];
function writer(name = "Jo", doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: script() })) {
  const s = new DocumentSession(doc);
  watchChanges(s, () => name);
  if (!tracking(doc)) setTracking(s, true);
  s.undo.clear();
  return s;
}
const words = (s: DocumentSession, id = "a") => plainText(s.doc.paragraph(id).runs);
const read = (s: DocumentSession) => changes(s.doc).map(c => [c.author, fragmentText(c.removed), c.added]);
const reopen = (s: DocumentSession) => writer("Jo", decodeNative(encodeNative(s.doc)).doc);

test("type, correct, or erase a proposal as one change; Undo and Redo include the review record", () => {
  const s = writer();
  for (const [i, char] of [..."neon "].entries()) s.edit(() => s.doc.insertText("a", 5 + i, char));
  s.edit(() => s.doc.replaceText("a", 5, 9, "stage"));
  assert.deepEqual(read(s), [["Jo", "", "stage "]]);
  s.undo.undo();
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Blue lights.");
  s.undo.redo();
  assert.deepEqual(read(reopen(s)), [["Jo", "", "stage "]]);
  s.edit(() => s.doc.deleteText("a", 5, 6));
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Blue lights.");
});

test("review separate edits individually and through a native save, reject, Undo, save and Redo", () => {
  const s = writer();
  s.edit(() => s.doc.replaceText("a", 0, 4, "Red"));
  s.edit(() => s.doc.deleteText("c", 4, 3));
  assert.deepEqual(read(s), [["Jo", "Blue", "Red"], ["Jo", " on", ""]]);
  const copy = reopen(s);
  assert.equal(tracking(copy.doc), true);
  const [first, second] = changes(copy.doc);
  decide(copy, [second!], "accept");
  assert.equal(words(copy, "c"), "It's.");
  assert.equal(changes(copy.doc).length, 1);
  decide(copy, [first!], "reject");
  assert.deepEqual(copy.doc.paragraph("a"), script()[1]);
  copy.undo.undo();
  const again = reopen(copy);
  decide(again, changes(again.doc), "reject");
  assert.deepEqual(again.doc.paragraph("a"), script()[1]);
  copy.undo.redo();
  assert.deepEqual(read(copy), []);
  assert.equal(words(copy), "Blue lights.");
  copy.undo.undo();
  copy.undo.undo();
  assert.deepEqual(read(copy), read(s));
});

test("a batch covers only its original ranges and a single Undo restores all decisions", () => {
  const s = writer();
  s.edit(() => {
    s.doc.replaceText("a", 0, 4, "White");
    s.doc.replaceText("a", 6, 12, "screens");
    s.doc.insertText("c", 0, "Wait. ");
  });
  assert.equal(changes(s.doc).length, 3);
  setTracking(s, false);
  s.edit(() => s.doc.insertText("a", 0, "Outside. "));
  decide(s, changes(s.doc), "reject");
  assert.equal(words(s), "Outside. Blue lights.");
  assert.equal(words(s, "c"), "It's on.");
  assert.deepEqual(read(s), []);
  assert.equal(Buffer.from(encodeNative(s.doc)).includes("White"), false);
  s.undo.undo();
  assert.equal(changes(s.doc).length, 3);
  assert.equal(words(s), "Outside. White screens.");
  decide(s, changes(s.doc), "accept");
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Outside. White screens.");
  s.undo.undo();
  assert.equal(changes(s.doc).length, 3);
});

test("restoring deleted breaks brings back numbers, paragraph identities, types, soft returns and style", () => {
  const s = writer();
  const before = s.script().paragraphs;
  s.edit(() => s.doc.deleteRange({ paragraphId: "a", offset: 2 }, { paragraphId: "c", offset: 4 }));
  assert.deepEqual(read(s), [["Jo", "ue lights.\nASH\nIt's", ""]]);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  s.edit(() => s.doc.deleteParagraph("slug"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  const newLine = s.edit(() => s.doc.splitParagraph("c", 4, "parenthetical"));
  s.edit(() => s.doc.insertText(newLine, 0, "(beat)\n"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  s.edit(() => s.doc.mergeWithPrevious("c"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
});

test("co-writers exchange proposals with authors, without double tracking or losing unrelated typing", () => {
  const a = writer("Alex"), b = writer("Bea", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.replaceText("a", 5, 11, "sparks"));
  b.edit(() => b.doc.insertText("a", 0, "Suddenly. "));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  b.doc.applyUpdate(a.doc.encodeState(), "sync");
  assert.deepEqual(read(a), [["Bea", "", "Suddenly. "], ["Alex", "lights", "sparks"]]);
  assert.deepEqual(read(a), read(b));
  decide(b, [changes(b.doc)[1]!], "reject");
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  assert.equal(words(a), "Suddenly. Blue lights.");
  assert.equal(changes(a.doc).length, 1);
  b.undo.undo();
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  assert.ok(changes(a.doc).every(c => c.range));
  assert.deepEqual(read(a), read(b));
});

test("stale and overlapping proposals cannot erase newer text, even during Reject All", () => {
  const s = writer();
  s.edit(() => s.doc.insertText("a", 5, "neon "));
  const old = changes(s.doc);
  s.edit(() => s.doc.insertText("a", 10, "blue "));
  assert.throws(() => decide(s, old, "reject"), /updated/);
  s.edit(() => s.doc.insertText("c", 0, "Now. "));
  const other = writer("Bo", ScreenplayDoc.fromUpdate(s.doc.encodeState()));
  other.edit(() => other.doc.insertText("a", 7, "NEW"));
  s.doc.applyUpdate(other.doc.encodeState(), "sync");
  const before = s.doc.body.toString();
  assert.throws(() => decide(s, changes(s.doc), "reject"), /passage changed/);
  assert.equal(s.doc.body.toString(), before);
  assert.equal(changes(s.doc).length, 3);
  decide(s, changes(s.doc).filter(c => c.author === "Bo"), "reject");
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("read-only, disabled tracking, malformed data and file exchange protect the draft", () => {
  const s = writer();
  s.edit(() => s.doc.deleteText("a", 0, 5));
  setTracking(s, false);
  s.edit(() => s.doc.insertText("c", 0, "Look. "));
  assert.equal(changes(s.doc).length, 1);
  assert.ok(nativeOnlyFeatures(s.doc, "fdx").some(f => f.includes("Track Changes")));
  assert.doesNotMatch(fdxText(s).xml + fountainText(s.script()), /Blue|trackChanges/);
  s.doc.meta.set(CHANGE + "bogus", { start: [0], added: 2, removed: { paragraphs: "x" } });
  assert.equal(changes(s.doc).length, 1);
  s.setReadOnly(true);
  assert.throws(() => decide(s, changes(s.doc), "reject"), /read-only/);
  assert.throws(() => setTracking(s, true), /read-only/);
  assert.equal(words(s), "lights.");
});

test("production Revision Mode can mark the same typing without proposing its own changes", () => {
  const s = writer();
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(s.doc, state => {
    const set = newRevisionSet(state, { date: "12/19/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  s.undo.stopCapturing();
  s.edit(() => s.doc.insertText("c", 0, "Wait. "));
  assert.deepEqual(read(s), [["Jo", "", "Wait. "]]);
  assert.ok(revisedRanges(s.doc.paragraph("c")).length);
  s.undo.undo();
  assert.deepEqual(read(s), []);
  assert.equal(words(s, "c"), "It's on.");
  stop();
});

test("omitting a locked scene and editing the next scene together keeps both review positions", () => {
  const paragraphs: Paragraph[] = [
    { id: "old", type: "sceneHeading", sceneId: "old", sceneNumber: "7", runs: [{ text: "INT. CAR - DAY" }] },
    { id: "cut", type: "action", runs: [{ text: "Rain falls." }] },
    ...script(),
  ];
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  trackSession(s);
  watchChanges(s, () => "Jo");
  setTracking(s, true);
  s.edit(() => setSceneNumbersLocked(s.doc, true));
  s.edit(() => {
    s.doc.deleteParagraph("old");
    s.doc.deleteParagraph("cut");
    s.doc.insertText("c", 0, "Wait. ");
  });
  assert.equal(plainText(s.doc.paragraphs()[0]!.runs), "OMITTED");
  assert.deepEqual(changes(s.doc).map(c => c.added), ["", "Wait. "]);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.doc.paragraphs(), paragraphs);
});

test("Reject All restores a break even when its gap moved with a later split and paragraph deletion", () => {
  const s = writer();
  s.edit(() => s.doc.mergeWithPrevious("b"));
  const tail = s.edit(() => s.doc.splitParagraph("a", 5, "action"));
  s.edit(() => s.doc.deleteParagraph(tail));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("Undo of Reject All keeps a deletion between restored characters after a join and reopen", () => {
  const s = writer();
  s.edit(() => s.doc.splitParagraph("c", 4, "action"));
  s.edit(() => s.doc.insertText("b", 3, "A"));
  s.edit(() => s.doc.deleteParagraph("c"));
  s.edit(() => s.doc.mergeWithPrevious("b"));
  decide(s, changes(s.doc), "reject");
  s.undo.undo();
  const copy = reopen(s);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.script().paragraphs, script());
});

test("a writer can reject an entire replacement, then review the first writer's proposal again", () => {
  const a = writer("A");
  a.edit(() => a.doc.replaceText("a", 0, 4, "Amber"));
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  b.edit(() => b.doc.replaceText("a", 0, 5, "Red"));
  a.doc.applyUpdate(b.doc.encodeState(), "remote");
  assert.throws(() => decide(a, changes(a.doc), "reject"), /passage changed/);
  decide(a, changes(a.doc).filter(c => c.author === "B"), "reject");
  const copy = reopen(a);
  assert.equal(words(copy), "Amber lights.");
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.script().paragraphs, script());
});

test("a deletion beside a replacement is restored on the correct side of the replacement", () => {
  const s = writer();
  s.edit(() => s.doc.replaceText("a", 5, 11, "trees"));
  s.edit(() => s.doc.deleteText("a", 0, 5));
  assert.equal(words(s), "trees.");
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("Reject All refuses concurrent deletions that would restore the same paragraph twice", () => {
  const a = writer("A");
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  const c = writer("C", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.deleteParagraph("b"));
  b.edit(() => b.doc.deleteRange({ paragraphId: "a", offset: 12 }, { paragraphId: "c", offset: 0 }));
  c.edit(() => c.doc.insertText("b", 1, "X"));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  a.doc.applyUpdate(c.doc.encodeState(), "sync");
  const deletions = changes(a.doc).filter(item => item.removed.paragraphs.some(p => p.id === "b"));
  assert.equal(deletions.length, 2);
  assert.throws(() => decide(a, deletions, "reject"), /passage changed/);
});

test("two writers replacing the same word can reject both takes without restoring the word twice", () => {
  const a = writer("A");
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.replaceText("a", 0, 4, "Red"));
  // The same word can be selected, or removed one Backspace at a time.
  for (let i = 3; i >= 0; i--) b.edit(() => b.doc.deleteText("a", i, 1));
  b.edit(() => b.doc.insertText("a", 0, "Gold"));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  const s = reopen(a);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.doc.paragraph("a"), script()[1]);
  s.undo.undo();
  decide(s, changes(s.doc).filter(c => c.author === "B"), "reject");
  assert.equal(words(s), "Red lights.");
  decide(s, changes(s.doc), "reject");
  assert.equal(words(s), "Blue lights.");
  decide(a, changes(a.doc).filter(c => c.author === "A"), "accept");
  decide(a, changes(a.doc), "reject");
  assert.equal(words(a), "Red lights.");
});
