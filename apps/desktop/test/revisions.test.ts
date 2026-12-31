// Revision Mode, locked scene numbers and revision marks in the editor, on synthetic scripts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import * as engine from "@screenplay/engine";
import {
  ScreenplayDoc, deletionMarks, lockPages, moveScene, newRevisionSet, omitScene, pageLocks, pageRevisions, paginate, parseFdx, plainText, revisedRanges,
  revisionState, setSceneNumbersLocked, unlockPages, unomitScene, updateRevisionState, writeFdx, type Paragraph, type RevisionState,
} from "@screenplay/engine";
import * as lib0Diff from "lib0/diff";
import * as Y from "yjs";

import { DocumentSession, LOCAL_ORIGIN } from "../src/renderer/core/session.ts";
import { restoreScene } from "../src/renderer/features/history/restore.ts";
import { revisionDecorations, revisionLineDecorations, revisionStyles } from "../src/renderer/features/revisions/marks.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { changes, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

function session(paragraphs: Paragraph[]): DocumentSession {
  const doc = new ScreenplayDoc();
  doc.load({ titlePage: [], paragraphs });
  const result = new DocumentSession(doc);
  result.undo.clear();
  return result;
}

function script(): Paragraph[] {
  return [
    { id: "h1", type: "sceneHeading", sceneId: "s1", sceneNumber: "1", runs: [{ text: "INT. KITCHEN - DAY" }] },
    { id: "a1", type: "action", runs: [{ text: "Nell pours coffee." }] },
    { id: "h2", type: "sceneHeading", sceneId: "s2", sceneNumber: "2", runs: [{ text: "EXT. YARD - DAY" }] },
    { id: "a2", type: "action", runs: [{ text: "The dog barks." }] },
    { id: "h3", type: "sceneHeading", sceneId: "s3", sceneNumber: "3", runs: [{ text: "INT. CAR - NIGHT" }] },
    { id: "a3", type: "action", runs: [{ text: "Rain." }] },
  ];
}

function startTracking(s: DocumentSession): void {
  s.edit(() => updateRevisionState(s.doc, (state) => {
    const set = newRevisionSet(state, { date: "10/30/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  s.undo.clear();
}

test("typed text in Revision Mode takes the current set, and one undo removes text and mark together", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.insertText("a1", 4, " slowly"));
  const paragraph = s.doc.paragraph("a1");
  assert.equal(plainText(paragraph.runs), "Nell slowly pours coffee.");
  assert.deepEqual(revisedRanges(paragraph), [{ from: 4, to: 11, setId: "1" }]);
  assert.equal(s.undo.undoStack.length, 1, "the mark joined the typing's undo step");
  s.undo.undo();
  assert.equal(plainText(s.doc.paragraph("a1").runs), "Nell pours coffee.");
  assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), []);
  stop();
});

test("revised typing patches the paragraph list instead of re-reading the whole script", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.doc.paragraphs();
  let reads = 0;
  const toDelta = s.doc.body.toDelta.bind(s.doc.body);
  s.doc.body.toDelta = (...args: Parameters<typeof toDelta>) => (reads++, toDelta(...args));
  for (const char of "slowly ") s.edit(() => s.doc.insertText("a1", 5 + "slowly ".indexOf(char), char));
  assert.equal(reads, 0);
  assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), [{ from: 5, to: 12, setId: "1" }]);
  s.doc.body.toDelta = toDelta;
  stop();
});

test("revision tracking reads the typing delta once, and skips idle typing and the format change", () => {
  const s = session(script());
  const stop = trackSession(s);
  const computed: boolean[] = [];
  // Observers share the event; one registered after the tracker sees whether it read the delta.
  s.doc.body.observeDeep(([event]) => computed.push((event as unknown as { _delta: unknown })._delta != null));
  s.edit(() => s.doc.insertText("a1", 0, "Then "));
  startTracking(s);
  s.edit(() => s.doc.insertText("a2", 0, "Far off, "));
  assert.deepEqual(computed, [false, true, false]);
  assert.deepEqual(revisedRanges(s.doc.paragraph("a2")), [{ from: 0, to: 9, setId: "1" }]);
  stop();
});

test("typing before a deletion moves its mark without scanning the text again", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  s.undo.stopCapturing();
  const computed: boolean[] = [];
  s.doc.body.observeDeep(([event]) => computed.push((event as unknown as { _delta: unknown })._delta != null));
  s.edit(() => s.doc.insertText("a2", 0, "A"));
  s.edit(() => s.doc.insertText("a2", 1, "B"));
  assert.deepEqual(computed, [true, false, true, false]);
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 6, setId: "1" }]);
  assert.deepEqual(revisedRanges(s.doc.paragraph("a2")), [{ from: 0, to: 2, setId: "1" }]);
  s.undo.undo();
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  assert.equal(plainText(s.doc.paragraph("a2").runs), "The barks.");
  s.undo.redo();
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 6, setId: "1" }]);
  assert.equal(plainText(s.doc.paragraph("a2").runs), "ABThe barks.");
  stop();
});

test("typing before a tracked cut leaves other proposals and paragraphs alone", t => {
  const s = session(Array.from({ length: 120 }, (_, i) => ({ id: String(i), type: "action", runs: [{ text: "Nell steps out." }] })));
  const { doc } = s;
  const stop = trackSession(s), stopWatching = watchChanges(s, () => "Jo");
  startTracking(s);
  setTracking(s, true);
  for (let i = 1; i < 120; i++) s.edit(() => doc.deleteText(String(i), 5, 6));
  s.undo.stopCapturing();
  s.undo.captureTimeout = Infinity;
  const before = changes(doc);
  assert.equal(before.length, 119);
  s.edit(() => doc.insertText("117", 0, "A"));
  const each = t.mock.method(doc.meta, "forEach");
  const far = doc.paragraphs()[0]!;
  let reads = 0;
  Object.defineProperty(far, "fdx", { configurable: true, get() { reads++; } });
  try {
    for (const [i, c] of [..."BCDE"].entries()) s.edit(() => doc.insertText("117", i + 1, c));
    assert.equal(each.mock.callCount(), 0);
    assert.equal(reads, 0);
  } finally {
    each.mock.restore();
    delete far.fdx;
  }
  assert.deepEqual(deletionMarks(doc.paragraph("117")), [{ offset: 10, setId: "1" }]);
  assert.deepEqual(revisedRanges(doc.paragraph("117")), [{ from: 0, to: 5, setId: "1" }]);
  assert.equal(changes(doc).length, 120);
  s.undo.undo();
  assert.deepEqual(changes(doc), before);
  s.undo.redo();
  const copy = ScreenplayDoc.fromUpdate(doc.encodeState());
  assert.deepEqual(changes(copy), changes(doc));
  assert.deepEqual(copy.paragraphs(), doc.paragraphs());
  copy.ydoc.destroy();
  stopWatching();
  stop();
  s.destroy();
});

test("revising again after Undo and Redo stays near the edited line, including the first two letters", () => {
  const s = session(Array.from({ length: 160 }, (_, i) => ({ id: String(i), type: "action", runs: [{ text: "He takes the last train." }] })));
  const stop = trackSession(s), stopWatching = watchChanges(s, () => "Jo");
  startTracking(s);
  s.undo.captureTimeout = Infinity;
  const { doc } = s;
  s.edit(() => doc.deleteText("151", 13, 5));
  s.undo.stopCapturing();
  const cut = doc.paragraphs();
  const at = doc.range("151").start + 3;
  const caret = () => assert.ok(doc.relativePosition(at, -1).item);
  doc.ydoc.on("beforeAllTransactions", caret);
  // A full walk of the body visits this link, whether to hold the caret, read formatting or find an edit.
  const first = doc.body._start!, right = first.right;
  let scans = 0;
  Object.defineProperty(first, "right", { get: () => { scans++; return right; } });
  // The last insertion runs beyond the usual 256-character checkpoint.
  for (const word of ["still ", "finally ", "quietly ".repeat(45)]) {
    for (let i = 0; i < word.length; i++) s.edit(() => doc.insertText("151", i + 3, word[i]!));
    const written = doc.paragraphs();
    assert.equal(plainText(written[151]!.runs), `He ${word}takes the train.`);
    assert.deepEqual(deletionMarks(written[151]!), [{ offset: 13 + word.length, setId: "1" }]);
    s.undo.undo();
    assert.deepEqual(doc.paragraphs(), cut);
    s.undo.redo();
    assert.deepEqual(doc.paragraphs(), written);
    s.undo.undo();
    assert.deepEqual(doc.paragraphs(), cut);
    assert.equal(scans, 0);
  }
  doc.ydoc.off("beforeAllTransactions", caret);
  stopWatching();
  stop();
  s.destroy();
});

test("a cut survives Undo and Redo after moving through more offsets than the document retains for reuse", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  s.undo.stopCapturing();
  s.undo.captureTimeout = Infinity;
  for (let i = 0; i < 600; i++) s.edit(() => s.doc.insertText("a2", i, "a"));
  const edited = s.doc.paragraph("a2");
  assert.deepEqual(deletionMarks(edited), [{ offset: 604, setId: "1" }]);
  s.undo.undo();
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  assert.equal(plainText(s.doc.paragraph("a2").runs), "The barks.");
  s.undo.redo();
  assert.deepEqual(s.doc.paragraph("a2"), edited);
  assert.deepEqual(ScreenplayDoc.fromUpdate(s.doc.encodeState()).paragraph("a2"), edited);
  stop();
});

test("many revised passages remap cuts in one read of the edit, including cuts on insertion boundaries", t => {
  const s = session(Array.from({ length: 96 }, (_, i) => ({ id: String(i), type: "action", runs: [{ text: "ABCDE" }] })));
  t.after(() => s.destroy());
  const { doc } = s;
  const rows = doc.paragraphs();
  for (const { id } of rows) doc.setDeletionMarks(id, [
    { offset: 4, setId: "1" }, { offset: 2, setId: "1" }, { offset: 0, setId: "1" },
  ]);
  s.undo.clear();
  t.after(trackSession(s));
  let reads = 0;
  const count = (event: Y.YTextEvent) => {
    const op = event.delta[0];
    if (!op || event.delta.length < rows.length) return;
    const retain = op.retain;
    Object.defineProperty(op, "retain", { configurable: true, get: () => { reads++; return retain; } });
  };
  doc.body.observe(count);
  s.edit(() => {
    for (const { id } of rows) doc.insertText(id, 2, "xy");
  });
  doc.body.unobserve(count);
  assert.ok(reads > 0 && reads < 20, `read the first operation ${reads} times`);
  const offsets = (p: Paragraph) => deletionMarks(p).map(m => m.offset).sort((a, b) => a - b);
  for (const p of doc.paragraphs()) assert.deepEqual(offsets(p), [0, 2, 6]);
  s.undo.undo();
  for (const p of doc.paragraphs()) assert.deepEqual(offsets(p), [0, 2, 4]);
  s.undo.redo();
  for (const p of doc.paragraphs()) assert.deepEqual(offsets(p), [0, 2, 6]);
});

test("a follow-up that also inserts text still marks it as revised", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.followEdit(() => {
    s.doc.setField("a1", "alignment", "center");
    s.doc.insertText("a2", 0, "Then ");
  });
  assert.deepEqual(revisedRanges(s.doc.paragraph("a2")), [{ from: 0, to: 5, setId: "1" }]);
  stop();
});

test("deletion marks elsewhere do not make typing read a delta or copy those paragraphs", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  s.edit(() => updateRevisionState(s.doc, () => ({ tracking: false })));
  const copied: string[] = [], computed: boolean[] = [];
  const paragraph = s.doc.paragraph.bind(s.doc);
  s.doc.paragraph = (id) => { copied.push(id); return paragraph(id); };
  s.doc.body.observeDeep(([event]) => computed.push((event as unknown as { _delta: unknown })._delta != null));
  s.edit(() => s.doc.insertText("a1", 0, "Then "));
  s.edit(() => s.doc.insertText("a3", 0, "Still "));
  assert.deepEqual(copied.filter(id => id === "a2"), []);
  assert.deepEqual(computed, [false, false]);
  assert.deepEqual(deletionMarks(paragraph("a2")), [{ offset: 4, setId: "1" }]);

  // Edits in the marked line still move its mark, even in a transaction that changes another line too.
  s.edit(() => {
    s.doc.insertText("a2", 1, "ZZ");
    s.doc.insertText("a3", 0, "Again ");
  });
  assert.deepEqual(deletionMarks(paragraph("a2")), [{ offset: 6, setId: "1" }]);
  s.edit(() => s.doc.insertText("a2", 0, "Now "));
  assert.deepEqual(deletionMarks(paragraph("a2")), [{ offset: 10, setId: "1" }]);
  stop();
});

test("a split or join follows marks on its own lines without remapping unrelated cuts", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a1", 2, 1));
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  s.edit(() => updateRevisionState(s.doc, () => ({ tracking: false })));
  const at = s.doc.positionAt.bind(s.doc);
  const mapped: number[] = [];
  s.doc.positionAt = (index) => { mapped.push(index); return at(index); };
  const marks = (id: string) => deletionMarks(s.doc.paragraph(id)).map(m => m.offset);
  const tail = s.edit(() => s.doc.splitParagraph("a2", 3));
  assert.deepEqual(marks("a2"), []);
  assert.deepEqual(marks(tail), [1]);
  assert.equal(mapped.length, 1);
  s.edit(() => s.doc.mergeWithPrevious(tail));
  assert.deepEqual(marks("a2"), [4]);
  assert.equal(mapped.length, 2);

  // At the beginning of a line the blank paragraph goes above it and loses its ID on join.
  const above = s.edit(() => s.doc.splitParagraph("a2", 0));
  assert.equal(s.edit(() => s.doc.mergeWithPrevious("a2")), "a2");
  assert.equal(s.doc.has(above), false);
  assert.equal(mapped.length, 4);
  assert.deepEqual(marks("a2"), [4]);
  assert.deepEqual(marks("a1"), [2]);
  stop();
});

test("a split elsewhere still repairs a deletion mark beyond the text a co-writer left", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  s.edit(() => s.doc.splitParagraph("a1", 2));
  const peer = ScreenplayDoc.fromUpdate(s.doc.encodeState());
  peer.deleteText("a2", 0, 7);
  s.doc.applyUpdate(peer.encodeState(), "remote");
  assert.equal(plainText(s.doc.paragraph("a2").runs), "ks.");
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  s.edit(() => s.doc.splitParagraph("a3", 2));
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 3, setId: "1" }]);
  peer.ydoc.destroy();
  stop();
});

test("a paragraph joined onto the one before it takes its deletion marks along", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  // Backspace at the start of "The barks.": it joins the heading before it.
  s.edit(() => s.doc.mergeWithPrevious("a2"));
  const joined = s.doc.paragraph("h2");
  assert.equal(plainText(joined.runs), "EXT. YARD - DAYThe barks.");
  assert.deepEqual(deletionMarks(joined).map((mark) => mark.offset).sort((a, b) => a - b), [15, 19]);
  // Outside Revision Mode the marks still travel; the join itself leaves none.
  s.edit(() => updateRevisionState(s.doc, () => ({ tracking: false })));
  s.edit(() => s.doc.mergeWithPrevious("h2"));
  assert.deepEqual(deletionMarks(s.doc.paragraph("a1")).map((mark) => mark.offset).sort((a, b) => a - b), [33, 37]);
  stop();
});

test("text typed outside Revision Mode, and remote text, is not marked", () => {
  const s = session(script());
  const stop = trackSession(s);
  s.edit(() => s.doc.insertText("a1", 0, "Then "));
  assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), []);
  startTracking(s);
  s.doc.ydoc.transact(() => s.doc.insertText("a2", 0, "Far off, "), "remote");
  assert.deepEqual(revisedRanges(s.doc.paragraph("a2")), []);
  stop();
});

test("deleting text leaves a deletion mark; pasting paragraphs marks their text but not their breaks", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.deleteText("a2", 4, 4));
  assert.equal(plainText(s.doc.paragraph("a2").runs), "The barks.");
  assert.deepEqual(deletionMarks(s.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  const [pasted] = s.edit(() => s.doc.insertParagraphsAt({ paragraphId: "a3", offset: 5 }, [
    { id: "x", type: "action", runs: [{ text: "Thunder." }] },
  ]));
  const added = s.doc.paragraph(pasted!);
  assert.deepEqual(revisedRanges(added), [{ from: 0, to: 8, setId: "1" }]);
  assert.equal(s.doc.validate().length, 0);
  stop();
});

test("locking scene numbers alone does not compute a text delta on every letter", () => {
  const s = session(script());
  const stop = trackSession(s);
  s.edit(() => setSceneNumbersLocked(s.doc, true));
  const computed: boolean[] = [];
  s.doc.body.observeDeep(([event]) => computed.push((event as unknown as { _delta: unknown })._delta != null));
  s.edit(() => s.doc.insertText("a1", 0, "Then "));
  s.edit(() => s.doc.deleteText("a1", 0, 5));
  assert.deepEqual(computed, [false, false]);
  stop();
});

test("typing in action still numbers a co-writer's pending heading elsewhere", () => {
  const s = session(script());
  const stop = trackSession(s);
  s.edit(() => setSceneNumbersLocked(s.doc, true));
  // Establish the heading list before the co-writer adds to it.
  s.edit(() => s.doc.insertText("a2", 0, "Outside, "));
  const peer = ScreenplayDoc.fromUpdate(s.doc.encodeState());
  const added = peer.insertParagraph(2, { type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] });
  s.doc.applyUpdate(peer.encodeState(), "remote");
  assert.equal(s.doc.paragraph(added).sceneNumber, undefined);
  s.edit(() => s.doc.insertText("a3", 0, "Heavy "));
  assert.equal(s.doc.paragraph(added).sceneNumber, "1A");
  assert.equal(s.doc.paragraph("h2").sceneNumber, "2");
  peer.ydoc.destroy();
  stop();
  s.destroy();
});

test("with scene numbers locked, a deleted scene leaves an OMITTED heading and a new scene gets an A-number", () => {
  const s = session(script());
  const stop = trackSession(s);
  s.edit(() => setSceneNumbersLocked(s.doc, true));
  s.edit(() => {
    s.doc.deleteParagraph("h2");
    s.doc.deleteParagraph("a2");
  });
  const headings = () => s.doc.paragraphs().filter((p) => p.type === "sceneHeading").map((p) => `${p.sceneNumber} ${plainText(p.runs)}`);
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 OMITTED", "3 INT. CAR - NIGHT"]);
  // Separate undo steps, as two edits a second apart would be.
  s.undo.stopCapturing();
  s.edit(() => s.doc.insertParagraph(2, { type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] }));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "1A INT. HALL - DAY", "2 OMITTED", "3 INT. CAR - NIGHT"]);
  s.undo.undo();
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 OMITTED", "3 INT. CAR - NIGHT"]);
  s.undo.undo();
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "3 INT. CAR - NIGHT"]);
  stop();
});

test("locked scenes: an empty heading takes no number and leaves no OMITTED; a heading retyped and back leaves none either", () => {
  const s = session(script());
  const stop = trackSession(s);
  s.doc.ydoc.transact(() => setSceneNumbersLocked(s.doc, true), "settings");
  const headings = () => s.doc.paragraphs().filter((p) => p.type === "sceneHeading").map((p) => `${p.sceneNumber ?? "-"} ${plainText(p.runs)}`);
  // Return after an action line, the new line passes through Scene Heading, then Backspace removes it.
  const id = s.edit(() => s.doc.splitParagraph("a2", plainText(s.doc.paragraph("a2").runs).length, "sceneHeading"));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "- ", "3 INT. CAR - NIGHT"]);
  s.edit(() => s.doc.mergeWithPrevious(id));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "3 INT. CAR - NIGHT"]);
  // Typed into, it gets its A-number; removed in the same sitting, it was never printed and leaves nothing.
  const hall = s.edit(() => s.doc.insertParagraph(4, { type: "sceneHeading" }));
  s.edit(() => s.doc.insertText(hall, 0, "INT. HALL - DAY"));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "2A INT. HALL - DAY", "3 INT. CAR - NIGHT"]);
  s.edit(() => s.doc.deleteParagraph(hall));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "3 INT. CAR - NIGHT"]);
  // A heading made action leaves an OMITTED placeholder; made a heading again, it takes the placeholder back.
  s.edit(() => s.doc.setType("h2", "action"));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 OMITTED", "3 INT. CAR - NIGHT"]);
  s.edit(() => s.doc.setType("h2", "sceneHeading"));
  assert.deepEqual(headings(), ["1 INT. KITCHEN - DAY", "2 EXT. YARD - DAY", "3 INT. CAR - NIGHT"]);
  assert.equal(s.doc.validate().length, 0);
  stop();
});

test("deletion marks: none where new text replaced the old or an OMITTED heading took a scene's place; marks follow their text", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  // Typing over a selection: the new text is revised, no deletion mark beside it.
  s.edit(() => {
    s.doc.deleteText("a1", 5, 5);
    s.doc.insertText("a1", 5, "spills");
  });
  assert.equal(plainText(s.doc.paragraph("a1").runs), "Nell spills coffee.");
  assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), [{ from: 5, to: 11, setId: "1" }]);
  assert.deepEqual(deletionMarks(s.doc.paragraph("a1")), []);
  // A deleted scene with numbers locked: the OMITTED heading is the revision, the scene before it is untouched.
  s.doc.ydoc.transact(() => setSceneNumbersLocked(s.doc, true), "settings");
  s.edit(() => {
    s.doc.deleteParagraph("h2");
    s.doc.deleteParagraph("a2");
  });
  assert.deepEqual(deletionMarks(s.doc.paragraph("a1")), []);
  const omitted = s.doc.paragraphs().find((p) => plainText(p.runs) === "OMITTED")!;
  assert.deepEqual(revisedRanges(omitted), [{ from: 0, to: 7, setId: "1" }]);
  // Backspacing a word leaves one mark where it was; text typed before it later moves the mark along.
  for (let i = 0; i < 4; i++) s.edit(() => s.doc.deleteText("a3", 4 - i, 1));
  assert.equal(plainText(s.doc.paragraph("a3").runs), "R");
  assert.deepEqual(deletionMarks(s.doc.paragraph("a3")), [{ offset: 1, setId: "1" }]);
  s.doc.ydoc.transact(() => updateRevisionState(s.doc, () => ({ tracking: false })), "settings");
  s.edit(() => s.doc.insertText("a3", 0, "Hard r"));
  assert.deepEqual(deletionMarks(s.doc.paragraph("a3")), [{ offset: 7, setId: "1" }]);
  stop();
});

test("Omit Scene in Revision Mode marks the OMITTED heading, not the scene before it", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => omitScene(s.doc, "s2"));
  assert.deepEqual(deletionMarks(s.doc.paragraph("a1")), []);
  const omitted = s.doc.paragraphs().find((p) => plainText(p.runs) === "OMITTED")!;
  assert.deepEqual([omitted.sceneNumber, revisedRanges(omitted)], ["2", [{ from: 0, to: 7, setId: "1" }]]);
  stop();
});

test("a scene omitted and restored in one revision keeps its earlier marks; restored in a later one it is new", () => {
  for (const later of [false, true]) {
    const s = session(script());
    const stop = trackSession(s);
    startTracking(s);
    s.edit(() => s.doc.insertText("a2", 0, "Now "));
    s.edit(() => omitScene(s.doc, "s2"));
    const omitted = s.doc.paragraphs().find((p) => plainText(p.runs) === "OMITTED")!;
    if (later) s.edit(() => updateRevisionState(s.doc, (state) => {
      const set = newRevisionSet(state, { date: "11/30/26" });
      return { sets: [...state.sets, set], currentSetId: set.id, tracking: true };
    }));
    // Words added to the OMITTED line are new either way.
    s.edit(() => s.doc.insertText(omitted.id, 7, " A cat."));
    s.edit(() => unomitScene(s.doc, omitted.id));
    const marks = s.doc.paragraphs().slice(2, 5).map((p) => [plainText(p.runs), revisedRanges(p)]);
    const setId = later ? "2" : "1";
    assert.deepEqual(marks, [
      ["EXT. YARD - DAY", later ? [{ from: 0, to: 15, setId }] : []],
      ["Now The dog barks.", later ? [{ from: 0, to: 18, setId }] : [{ from: 0, to: 4, setId }]],
      ["A cat.", [{ from: 0, to: 6, setId }]],
    ]);
    assert.deepEqual(s.doc.paragraphs().flatMap(deletionMarks), []);
    stop();
  }
});

test("decorations: revised stretches, deletion marks, a paragraph class, and per-set styles", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  s.edit(() => s.doc.insertText("a1", 0, "Slowly, "));
  s.edit(() => s.doc.deleteText("a3", 0, 1));
  const state = revisionState(s.doc);
  const decorations = revisionDecorations({ paragraphs: s.doc.paragraphs() as Paragraph[] }, state);
  assert.deepEqual(decorations.map((d) => [d.paragraphId, d.className, d.from, d.to]), [
    ["a1", "rev-para rev-set-1", undefined, undefined],
    ["a1", "rev-text rev-set-1", 0, 8],
    ["a3", "rev-para rev-set-1", undefined, undefined],
    ["a3", "rev-del rev-set-1", 0, 1],
  ]);
  assert.equal(decorations[1]!.title, "Blue Rev. 10/30/26");
  assert.match(revisionStyles(state), /\.rev-set-1 \{ --rev-color: #C6EDFE; \}\n\.rev-by-rev-set-1 \{ --rev-line-color: #C6EDFE; \}\n\.rev-mark-rev-set-1 \{ --rev-mark: "\*"; \}/);
  assert.match(revisionStyles(state), /\.editor-t-action \{ --rev-mark-x: calc\(7\.75 - var\(--editor-left, 1\.5\)\); \}/);
  assert.deepEqual(revisionDecorations({ paragraphs: s.doc.paragraphs() as Paragraph[] }, { ...state, showMarks: false }), []);
  stop();
});

test("the editor marks the printed lines the PDF marks, once each and in the line's own color", () => {
  const revised = { RevisionID: "1" }, later = { RevisionID: "2" };
  const three = "She has carried it across two counties and one river and she is not about to put it down now, not for him and not for the boat that is late. ";
  const paragraphs: Paragraph[] = [
    { id: "p1", type: "action", runs: [{ text: "Nothing here is new." }] },
    { id: "p2", type: "action", runs: [{ text: "Mara looks at the bag on the floor. " }, { text: three, fdx: revised }, { text: "He waits and says nothing at all about any of it." }] },
    // Bold inside a revised line, a second set, and a line with only a deletion.
    { id: "p3", type: "dialogue", runs: [{ text: "Go ", fdx: later }, { text: "now", bold: true, fdx: later }, { text: ".", fdx: later }] },
    { id: "p4", type: "action", runs: [{ text: "Short." }], fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "6"], ["RevisionID", "1"]], children: [] }] } },
    { id: "p5", type: "action", runs: [], fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "0"], ["RevisionID", "1"]], children: [] }] } },
  ];
  const sets = ["1", "2"].map((id) => ({ id, name: id, color: "#C6EDFE", mark: id === "2" ? "+" : "*", date: "", style: "" }));
  const state = { sets, currentSetId: "2", tracking: false, showMarks: true };
  const pagination = paginate({ titlePage: [], paragraphs });
  const printed = pageRevisions({ paragraphs }, pagination, state).flatMap((page, i) => page.marked.map((at) => pagination.pages[i]!.lines[at]!));
  const marks = revisionLineDecorations({ paragraphs }, pagination, state);
  assert.deepEqual(marks.map((mark) => mark.paragraphId), printed.map((line) => line.paragraphId));
  assert.equal(marks.filter((mark) => mark.paragraphId === "p2").length, printed.filter((line) => line.paragraphId === "p2").length);
  assert.ok(printed.filter((line) => line.paragraphId === "p2").length >= 3);
  marks.forEach((mark, i) => {
    if (mark.paragraphId === "p5") return assert.deepEqual([mark.from, mark.to], [undefined, undefined]);
    assert.ok(mark.to! > printed[i]!.from && mark.to! <= printed[i]!.to, "a mark ends on its own line");
    assert.ok(mark.from! < mark.to!);
    if (i && marks[i - 1]!.paragraphId === mark.paragraphId) assert.ok(mark.from! >= marks[i - 1]!.to!, "stretches do not overlap");
  });
  // The PDF prints the page's latest set's mark on every line of the page; the color is the line's own set.
  assert.ok(marks.every((mark) => mark.className.includes("rev-mark-rev-set-2")));
  assert.deepEqual(marks.map((mark) => /rev-by-(\S+)/.exec(mark.className)![1]), printed.map((line) => (line.paragraphId === "p3" ? "rev-set-2" : "rev-set-1")));
  assert.deepEqual(revisionLineDecorations({ paragraphs }, pagination, { ...state, showMarks: false }), []);
});

test("a revision mark joins its edit's undo step however long other listeners take (Sol round 3, #8)", () => {
  const s = session(script());
  const stop = trackSession(s);
  startTracking(s);
  let first = true;
  // A listener that blocks for 700 ms on the first update, longer than the undo manager's capture timeout.
  const slow = () => {
    if (!first) return;
    first = false;
    const until = Date.now() + 700;
    while (Date.now() < until) { /* busy */ }
  };
  s.doc.ydoc.on("update", slow);
  try {
    s.edit(() => s.doc.insertText("a1", 0, "X"));
    assert.equal(first, false, "the slow listener ran");
    assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), [{ from: 0, to: 1, setId: "1" }]);
    assert.equal(s.undo.undoStack.length, 1, "one undo step");
    s.undo.undo();
    assert.equal(plainText(s.doc.paragraph("a1").runs), "Nell pours coffee.");
    assert.deepEqual(revisedRanges(s.doc.paragraph("a1")), []);
    // A later, separate edit still gets its own step.
    s.undo.stopCapturing();
    s.edit(() => s.doc.insertText("a1", 0, "Y"));
    s.undo.stopCapturing();
    s.edit(() => s.doc.insertText("a3", 0, "Z"));
    assert.equal(s.undo.undoStack.length, 2);
  } finally {
    s.doc.ydoc.off("update", slow);
    stop();
  }
});

const FDX = `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Type="Action" id="A"><Text>abcdefghij</Text></Paragraph>
    <Paragraph Type="Action" id="B"><Text>klmnopqrst</Text></Paragraph>
  </Content>
  <DeletedText>
    <DeletedTextLocation Offset="16" RevisionID="1"/>
  </DeletedText>
</FinalDraft>
`;

test("Final Draft's deletion marks follow typing before them, in their paragraph and the one above (Sol round 3, #7)", () => {
  const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(FDX)), { format: "fdx" });
  s.undo.clear();
  const stop = trackSession(s);
  s.edit(() => s.doc.insertText("A", 0, "0123456789"));
  assert.deepEqual(deletionMarks(s.doc.paragraph("B")), [{ offset: 5, setId: "1" }]);
  s.edit(() => s.doc.insertText("B", 0, "++"));
  assert.deepEqual(deletionMarks(s.doc.paragraph("B")), [{ offset: 7, setId: "1" }]);
  // Counted the way Final Draft counts: A's 20 characters and its break, then 7 into B.
  assert.match(writeFdx(s.doc.toScript()), /<DeletedTextLocation Offset="28" RevisionID="1"\/>/);
  stop();
});

test("pages locked inside a paragraph and saved to FDX follow their text again after reopening", () => {
  const long = Array.from({ length: 300 }, (_, i) => `Sentence ${i + 1} is right here.`).join(" ");
  const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. HALL - NIGHT" }] },
    { id: "a", type: "action", runs: [{ text: long }] },
  ] });
  const locks = lockPages(first, paginate(first.toScript()));
  assert.ok(locks[1]!.offset > 0);

  const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(writeFdx(first.toScript()))), { format: "fdx" });
  s.undo.clear();
  const stop = trackSession(s);
  assert.deepEqual(pageLocks(s.doc)!.map((lock) => [lock.paragraphId, lock.offset]), locks.map((lock) => [lock.paragraphId, lock.offset]));
  s.edit(() => s.doc.insertText("a", 0, "Inserted. "));
  assert.deepEqual(pageLocks(s.doc)!.slice(1).map((lock) => lock.offset), locks.slice(1).map((lock) => lock.offset + 10));
  s.edit(() => s.doc.insertText("a", 0, "Again. "));
  assert.deepEqual(pageLocks(s.doc)!.slice(1).map((lock) => lock.offset), locks.slice(1).map((lock) => lock.offset + 17));
  // Undo takes the anchoring back with the typing: the locks read from the FDX again, which fit the text again.
  s.undo.undo();
  assert.equal(plainText(s.doc.paragraph("a").runs), long);
  assert.deepEqual(pageLocks(s.doc)!.map((lock) => lock.offset), locks.map((lock) => lock.offset));
  stop();
});

test("Return splits a deletion mark off with the text after it; a moved scene keeps its marks (Sol round 4, P2 3)", () => {
  const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(FDX)), { format: "fdx" });
  s.undo.clear();
  const stop = trackSession(s);
  assert.deepEqual(deletionMarks(s.doc.paragraph("B")), [{ offset: 5, setId: "1" }]);
  const added = s.edit(() => s.doc.splitParagraph("B", 2));
  assert.equal(plainText(s.doc.paragraph(added).runs), "mnopqrst");
  assert.deepEqual(deletionMarks(s.doc.paragraph("B")), []);
  assert.deepEqual(deletionMarks(s.doc.paragraph(added)), [{ offset: 3, setId: "1" }]);
  // A's 10 characters and break, "kl" and its break, then 3 into the new paragraph.
  assert.match(writeFdx(s.doc.toScript()), /<DeletedTextLocation Offset="17" RevisionID="1"\/>/);
  // Return exactly at a mark leaves it at the end of the first half; typing there leaves it before the typing.
  s.edit(() => s.doc.splitParagraph(added, 3));
  assert.deepEqual(deletionMarks(s.doc.paragraph(added)), [{ offset: 3, setId: "1" }]);
  s.edit(() => s.doc.insertText(added, 3, "XY"));
  assert.deepEqual(deletionMarks(s.doc.paragraph(added)), [{ offset: 3, setId: "1" }]);
  stop();

  const paragraphs: Paragraph[] = [
    { id: "h1", type: "sceneHeading", sceneId: "s1", runs: [{ text: "INT. KITCHEN - DAY" }] },
    { id: "a1", type: "action", runs: [{ text: "Nell pours coffee." }] },
    { id: "h2", type: "sceneHeading", sceneId: "s2", runs: [{ text: "EXT. YARD - DAY" }] },
    { id: "a2", type: "action", runs: [{ text: "The dog barks." }], fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "4"], ["RevisionID", "1"]], children: [] }] } },
    { id: "h3", type: "sceneHeading", sceneId: "s3", runs: [{ text: "INT. CAR - NIGHT" }] },
    { id: "a3", type: "action", runs: [{ text: "Rain on the roof." }], fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "9"], ["RevisionID", "1"]], children: [] }] } },
  ];
  const moved = session(paragraphs);
  const stopMoved = trackSession(moved);
  moved.edit(() => moveScene(moved.doc, "s2", null));
  assert.deepEqual(moved.doc.paragraphs().map((p) => p.id), ["h1", "a1", "h3", "a3", "h2", "a2"]);
  assert.deepEqual(deletionMarks(moved.doc.paragraph("a2")), [{ offset: 4, setId: "1" }], "the moved scene's mark stays on its text");
  assert.deepEqual(deletionMarks(moved.doc.paragraph("a3")), [{ offset: 9, setId: "1" }], "an unmoved paragraph's mark stays put");
  assert.deepEqual(deletionMarks(moved.doc.paragraph("a1")), []);
  moved.edit(() => moveScene(moved.doc, "s3", "s1"));
  assert.deepEqual(deletionMarks(moved.doc.paragraph("a2")), [{ offset: 4, setId: "1" }]);
  assert.deepEqual(deletionMarks(moved.doc.paragraph("a3")), [{ offset: 9, setId: "1" }]);
  stopMoved();
});

test("a locked page restored by Undo starts in the same place for co-writers with different undo histories (final review #7)", () => {
  const sentences = Array.from({ length: 180 }, (_, i) => `Sentence ${i + 1} is here.`).join(" ");
  const seed = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "p1", type: "action", runs: [{ text: sentences }] },
  ] });
  // A writes in the app (with Undo); B is a co-writer whose replica has no undo history.
  const ydoc = new Y.Doc();
  ydoc.clientID = 300;
  const a = new DocumentSession(new ScreenplayDoc(ydoc));
  a.doc.applyUpdate(seed.encodeState(), "remote");
  a.undo.clear();
  const stop = trackSession(a);
  const bdoc = new Y.Doc();
  bdoc.clientID = 200;
  const b = new ScreenplayDoc(bdoc);
  b.applyUpdate(seed.encodeState(), "remote");
  const sync = () => {
    for (let i = 0; i < 2; i++) {
      b.applyUpdate(Y.encodeStateAsUpdate(a.doc.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
      a.doc.applyUpdate(Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.doc.ydoc)), "remote");
    }
  };
  a.edit(() => lockPages(a.doc, paginate(a.doc.toScript())));
  sync();
  const locked = pageLocks(a.doc)![1]!;
  assert.ok(locked.offset > 100);
  a.undo.stopCapturing();
  // A selects 40 characters around the page start, deletes them, and presses Undo.
  a.edit(() => a.doc.deleteText("p1", locked.offset - 20, 40));
  a.undo.undo();
  sync();
  assert.equal(a.doc.body.toString(), b.body.toString());
  const pages = (doc: ScreenplayDoc) => paginate(doc.toScript(), { locks: pageLocks(doc)! }).pages.map((page) => page.number);
  for (const doc of [a.doc, b, ScreenplayDoc.fromUpdate(a.doc.encodeState())]) {
    const lock = pageLocks(doc)![1]!;
    assert.deepEqual([lock.paragraphId, lock.offset], ["p1", locked.offset], "the page starts with the text it was locked on");
    assert.deepEqual(pages(doc), ["1", "2"]);
  }
  const position = (doc: ScreenplayDoc) => /<LockedPage[^>]*PageNumber="2"[^>]*\/>/.exec(writeFdx(doc.toScript()))?.[0];
  assert.equal(position(a.doc), position(b));
  // Redo deletes the text again; the redo stack survived the anchor move.
  assert.equal(a.undo.redoStack.length, 1);
  a.undo.redo();
  sync();
  assert.equal(pageLocks(a.doc)![1]!.offset, pageLocks(b)![1]!.offset);
  stop();
});

test("the first edit after reopening FDX, a scene move, keeps an interior locked page on its text (Sol round 4, P2 2)", () => {
  const long = Array.from({ length: 180 }, (_, i) => `Sentence ${i + 1} is right here.`).join(" ");
  const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - NIGHT" }] },
    { id: "a1", type: "action", runs: [{ text: long }] },
    { id: "h2", type: "sceneHeading", sceneId: "h2", runs: [{ text: "EXT. GARDEN - DAY" }] },
    { id: "a2", type: "action", runs: [{ text: "Birds." }] },
  ] });
  const locks = lockPages(first, paginate(first.toScript()));
  const interior = locks.find((lock) => lock.paragraphId === "a1" && lock.offset > 0)!;
  assert.ok(interior);

  const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(writeFdx(first.toScript()))), { format: "fdx" });
  s.undo.clear();
  const stop = trackSession(s);
  s.edit(() => moveScene(s.doc, "h1", null));
  assert.deepEqual(s.doc.paragraphs().map((p) => p.id), ["h2", "a2", "h1", "a1"]);
  const after = pageLocks(s.doc)!.find((lock) => lock.number === interior.number)!;
  assert.deepEqual([after.paragraphId, after.offset], ["a1", interior.offset]);
  stop();
});

test("after Undo brings back a locked page's first text, Undo still takes back Lock Pages, for co-writers too", () => {
  const sentences = Array.from({ length: 180 }, (_, i) => `Sentence ${i + 1} is here.`).join(" ");
  const seed = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "p1", type: "action", runs: [{ text: sentences }] },
  ] });
  const a = new DocumentSession(ScreenplayDoc.fromUpdate(seed.encodeState()));
  a.undo.clear();
  const stop = trackSession(a);
  const b = ScreenplayDoc.fromUpdate(seed.encodeState());
  const sync = () => {
    b.applyUpdate(Y.encodeStateAsUpdate(a.doc.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
    a.doc.applyUpdate(Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.doc.ydoc)), "remote");
  };
  a.edit(() => lockPages(a.doc, paginate(a.doc.toScript())));
  a.undo.stopCapturing();
  const locked = pageLocks(a.doc)![1]!;
  a.edit(() => a.doc.deleteText("p1", locked.offset - 20, 40));
  a.undo.stopCapturing();
  a.undo.undo();
  sync();
  for (const doc of [a.doc, b]) assert.equal(pageLocks(doc)![1]!.offset, locked.offset);
  // The next Undo is Lock Pages itself: the page start Undo restored must not stand in its way.
  a.undo.undo();
  sync();
  assert.equal(pageLocks(a.doc), null);
  assert.equal(pageLocks(b), null);
  a.undo.redo();
  sync();
  assert.equal(pageLocks(b)![1]!.offset, locked.offset);
  stop();
});

test("Return or a paste before an interior locked page, as the first edit after reopening FDX, keeps the page on its text", () => {
  const long = Array.from({ length: 180 }, (_, i) => `Sentence ${i + 1} is right here.`).join(" ");
  const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneId: "h1", runs: [{ text: "INT. HALL - NIGHT" }] },
    { id: "a1", type: "action", runs: [{ text: long }] },
  ] });
  const interior = lockPages(first, paginate(first.toScript())).find((lock) => lock.paragraphId === "a1" && lock.offset > 0)!;
  const startsWith = (doc: ScreenplayDoc) => {
    const lock = pageLocks(doc)!.find((page) => page.number === interior.number)!;
    return plainText(doc.paragraph(lock.paragraphId).runs).slice(lock.offset, lock.offset + 20);
  };
  const edits: ((doc: ScreenplayDoc) => unknown)[] = [
    (doc) => doc.splitParagraph("a1", 100),
    (doc) => doc.insertParagraphsAt({ paragraphId: "a1", offset: 100 }, [
      { id: "x", type: "action", runs: [{ text: "Pasted one." }] }, { id: "y", type: "action", runs: [{ text: "Pasted two." }] },
    ]),
  ];
  for (const edit of edits) {
    const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(writeFdx(first.toScript()))), { format: "fdx" });
    s.undo.clear();
    const stop = trackSession(s);
    const before = startsWith(s.doc);
    s.edit(() => edit(s.doc));
    assert.equal(startsWith(s.doc), before);
    stop();
  }
});

// These tests render the revision status without mounting the scene comparison dialog.
const revisionHooks = `
  export const useEffect = () => {};
  export const useMemo = (fn) => fn();
  export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
  export const useRef = (current) => ({ current });
  export const useLayoutEffect = () => {};
`;

test("revision state and page lock snapshots stay referentially stable across body typing and update immediately on meta changes", async () => {
  const mocks: Record<string, string> = {
    react: `
      ${revisionHooks}
      export const useSyncExternalStore = (subscribe, getSnapshot) => globalThis.fixture.useSyncExternalStore(subscribe, getSnapshot);
    `,
    "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`,
    "platform.ts": "export const messageBox = async () => 0;",
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": `
      export const useSession = () => globalThis.fixture.session;
      export const useSessionState = () => ({ readOnly: false });
      export const useScript = () => globalThis.fixture.session.script();
    `,
    "options.ts": "export const paginateForPrint = () => { throw new Error('unused'); }; export const readPrintSettings = () => ({});",
  };
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/revisions/index.tsx", import.meta.url))],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "revisions-meta-mocks", setup(plugin) {
      plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform)\.ts$|^\.\/app\.ts$|\/print\/options\.ts$/ }, (args) => ({
        path: args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!, namespace: "mock",
      }));
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path]! }));
    } }],
  });

  const calls = { revisionState: 0, pageLocks: 0 };
  const countedEngine = {
    ...engine,
    revisionState: (doc: ScreenplayDoc) => { calls.revisionState++; return engine.revisionState(doc); },
    pageLocks: (doc: ScreenplayDoc) => { calls.pageLocks++; return engine.pageLocks(doc); },
  };

  const s = session(script());
  const stopTracking = trackSession(s);
  const subscriptions: { subscribe: (fn: () => void) => () => void; getSnapshot: () => unknown; unsub?: () => void; notifications: number }[] = [];
  const fixture = {
    app: { openModal: () => undefined },
    session: s,
    useSyncExternalStore: (subscribe: (fn: () => void) => () => void, getSnapshot: () => unknown) => {
      const entry = { subscribe, getSnapshot, notifications: 0, unsub: undefined as (() => void) | undefined };
      entry.unsub = subscribe(() => { entry.notifications++; });
      subscriptions.push(entry);
      return getSnapshot();
    },
  };

  const mod = {
    exports: {} as {
      default: { status: { id: string; component: () => unknown }[] };
      revisionStateStore: (doc: ScreenplayDoc) => { subscribe(onChange: () => void): () => void; getSnapshot(): RevisionState };
      pageLockedStore: (doc: ScreenplayDoc) => { subscribe(onChange: () => void): () => void; getSnapshot(): boolean };
    },
  };
  runInNewContext(result.outputFiles[0]!.text, {
    module: mod, exports: mod.exports, fixture, setTimeout, clearTimeout,
    require: (name: string) => {
      if (name === "@screenplay/engine") return countedEngine;
      if (name === "yjs") return Y;
      if (name === "lib0/diff") return lib0Diff;
      throw new Error(`Unexpected require: ${name}`);
    },
  });

  try {
    const revStore = mod.exports.revisionStateStore(s.doc);
    const lockStore = mod.exports.pageLockedStore(s.doc);
    let revNotifications = 0, lockNotifications = 0;
    const offRev = revStore.subscribe(() => { revNotifications++; });
    const offLock = lockStore.subscribe(() => { lockNotifications++; });

    // Also render RevisionStatus once so its hooks (useRevisionState + usePageLocked) subscribe through useSyncExternalStore.
    const statusComponent = mod.exports.default.status.find((item) => item.id === "revisions")!.component;
    assert.equal(statusComponent(), null);
    assert.equal(subscriptions.length, 2);

    const initialRev = revStore.getSnapshot();
    const initialLocked = lockStore.getSnapshot();
    assert.equal(initialRev.tracking, false);
    assert.equal(initialLocked, false);

    // Ordinary body typing and unrelated meta edits trigger zero recomputation and zero notifications.
    calls.revisionState = 0;
    calls.pageLocks = 0;
    for (let i = 0; i < 10; i++) s.edit(() => s.doc.insertText("a1", 0, "x"));
    s.edit(() => s.doc.deleteText("a1", 0, 5));
    s.doc.meta.set("titlePage", [{ key: "Title", values: ["Draft"] }]);
    assert.equal(calls.revisionState, 0);
    assert.equal(calls.pageLocks, 0);
    assert.equal(revNotifications, 0);
    assert.equal(lockNotifications, 0);
    assert.equal(subscriptions[0]!.notifications, 0);
    assert.equal(subscriptions[1]!.notifications, 0);
    assert.equal(revStore.getSnapshot(), initialRev);
    assert.equal(lockStore.getSnapshot(), initialLocked);

    // Turning on Revision Mode + adding a set updates revisionState immediately without touching pageLocks.
    startTracking(s);
    assert.equal(revNotifications, 1);
    assert.equal(subscriptions[0]!.notifications, 1);
    assert.equal(lockNotifications, 0);
    assert.equal(calls.pageLocks, 0);
    const trackingRev = revStore.getSnapshot();
    assert.notEqual(trackingRev, initialRev);
    assert.equal(trackingRev.tracking, true);
    assert.equal(trackingRev.sets.length, 1);

    // Typing while Revision Mode is active (which marks runs in body) still keeps the revision state snapshot stable.
    calls.revisionState = 0;
    revNotifications = 0;
    s.edit(() => s.doc.insertText("a1", 0, "Revised. "));
    assert.equal(calls.revisionState, 0);
    assert.equal(revNotifications, 0);
    assert.equal(revStore.getSnapshot(), trackingRev);

    // Adding a second revision set and toggling showMarks both notify immediately.
    s.doc.ydoc.transact(() => updateRevisionState(s.doc, (state) => {
      const pink = newRevisionSet(state, { date: "11/02/26" });
      return { sets: [...state.sets, pink], currentSetId: pink.id };
    }), "revisions-settings");
    assert.equal(revNotifications, 1);
    assert.equal(revStore.getSnapshot().sets.length, 2);
    assert.equal(revStore.getSnapshot().currentSetId, "2");

    s.doc.ydoc.transact(() => updateRevisionState(s.doc, () => ({ showMarks: false })), "revisions-settings");
    assert.equal(revNotifications, 2);
    assert.equal(revStore.getSnapshot().showMarks, false);

    // Locking pages updates pageLocked immediately without recomputing revisionState.
    calls.revisionState = 0;
    revNotifications = 0;
    s.doc.ydoc.transact(() => lockPages(s.doc, paginate(s.doc.toScript())), "revisions-settings");
    assert.equal(lockNotifications, 1);
    assert.equal(subscriptions[1]!.notifications, 1);
    assert.equal(lockStore.getSnapshot(), true);
    assert.equal(revNotifications, 0);
    assert.equal(calls.revisionState, 0);

    // Body typing while pages are locked triggers zero pageLocks recomputation or notifications.
    calls.pageLocks = 0;
    lockNotifications = 0;
    s.edit(() => s.doc.insertText("a2", 0, "More text. "));
    assert.equal(calls.pageLocks, 0);
    assert.equal(lockNotifications, 0);
    assert.equal(lockStore.getSnapshot(), true);

    // Unlocking pages updates pageLocked immediately back to false.
    s.doc.ydoc.transact(() => unlockPages(s.doc), "revisions-settings");
    assert.equal(lockNotifications, 1);
    assert.equal(lockStore.getSnapshot(), false);

    // Unsubscribing detaches the meta observer; later reads still see fresh state.
    offRev();
    offLock();
    for (const sub of subscriptions) sub.unsub?.();
    s.doc.ydoc.transact(() => updateRevisionState(s.doc, () => ({ tracking: false })), "revisions-settings");
    assert.equal(revStore.getSnapshot().tracking, false);
  } finally {
    for (const sub of subscriptions) sub.unsub?.();
    stopTracking();
    s.destroy();
  }
});

test("idle revisions activation skips body scans and timers during ordinary typing, while tracking, remote marks, and imported FDX marks still redraw", async () => {
  const mocks: Record<string, string> = {
    react: `
      ${revisionHooks}
      export const useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
    `,
    "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx; export const Fragment = "fragment";`,
    "platform.ts": "export const messageBox = async () => 0;",
    "app.ts": "export const app = globalThis.fixture.app;",
    "hooks.ts": `
      export const useSession = () => globalThis.fixture.app.session;
      export const useSessionState = () => ({ readOnly: false });
      export const useScript = () => globalThis.fixture.app.session.script();
    `,
    "options.ts": "export const paginateForPrint = () => { throw new Error('unused'); }; export const readPrintSettings = () => ({});",
    "session.ts": "export const LOCAL_ORIGIN = globalThis.fixture.LOCAL_ORIGIN;",
  };
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/renderer/features/revisions/index.tsx", import.meta.url))],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
    packages: "external", loader: { ".css": "empty" },
    plugins: [{ name: "revisions-idle-mocks", setup(plugin) {
      plugin.onResolve({ filter: /^react(?:\/jsx-runtime)?$|\/core\/(hooks|app|platform|session)\.ts$|^\.\/app\.ts$|\/print\/options\.ts$/ }, (args) => ({
        path: args.path.startsWith("react") ? args.path : args.path.split("/").at(-1)!, namespace: "mock",
      }));
      plugin.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path]! }));
    } }],
  });

  const s = session(script());
  const sessionListeners = new Set<(next: DocumentSession) => void>();
  const appListeners = new Set<() => void>();
  const decorationCalls: { source: string; decorations: unknown[]; draw?: string }[] = [];
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  let scheduledTimers = 0;
  let now = 0, due = 0;
  const flushTimers = () => {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const cb of callbacks) cb();
  };
  const fakeApp = {
    session: s,
    editor: { setDecorations: (source: string, decorations: unknown[], draw?: string) => { decorationCalls.push({ source, decorations, draw }); } },
    onSession: (listener: (next: DocumentSession) => void) => { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
    subscribe: (listener: () => void) => { appListeners.add(listener); return () => appListeners.delete(listener); },
    switchSession(next: DocumentSession) {
      fakeApp.session = next;
      for (const listener of sessionListeners) listener(next);
    },
  };
  const fakeStyle = { dataset: {} as Record<string, string>, textContent: "", remove() {} };
  const mod = {
    exports: {} as { default: { activate: (a: typeof fakeApp) => () => void } },
  };
  runInNewContext(result.outputFiles[0]!.text, {
    module: mod, exports: mod.exports, fixture: { app: fakeApp, LOCAL_ORIGIN },
    document: { createElement: () => fakeStyle, head: { append() {} } },
    Date: { now: () => now },
    setTimeout: (fn: () => void, delay: number) => {
      scheduledTimers++;
      due = now + delay;
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => { timers.delete(id); },
    require: (name: string) => {
      if (name === "@screenplay/engine") return engine;
      if (name === "yjs") return Y;
      if (name === "lib0/diff") return lib0Diff;
      throw new Error(`Unexpected require: ${name}`);
    },
  });

  const stop = mod.exports.default.activate(fakeApp);
  try {
    // Count paragraph reads after initial activation: ordinary typing must trigger 0 paragraph scans and 0 timers.
    let paragraphReads = 0;
    const origParagraphs = s.doc.paragraphs.bind(s.doc);
    s.doc.paragraphs = () => (paragraphReads++, origParagraphs());
    scheduledTimers = 0;
    decorationCalls.length = 0;

    for (let i = 0; i < 8; i++) s.edit(() => s.doc.insertText("a1", 0, "x"));
    assert.equal(scheduledTimers, 0, "ordinary typing schedules no revision redraw timer");
    assert.equal(paragraphReads, 0, "ordinary typing runs neither startMarks nor trackSession paragraph scans");
    assert.equal(decorationCalls.length, 0);

    // Turning on Revision Mode wakes both tracking and mark redraws.
    startTracking(s);
    flushTimers();
    s.edit(() => s.doc.insertText("a1", 0, "Revised "));
    assert.ok(scheduledTimers > 0);
    flushTimers();
    assert.ok(decorationCalls.length > 0 && decorationCalls.at(-1)!.decorations.length > 0);

    // Turning off Revision Mode and clearing marks (including a deletion mark) returns both marks and tracking to idle.
    s.edit(() => engine.clearRevisionMarks(s.doc, null));
    s.edit(() => s.doc.deleteText("a2", 0, 1));
    assert.ok(deletionMarks(s.doc.paragraph("a2")).length > 0);
    s.doc.ydoc.transact(() => updateRevisionState(s.doc, () => ({ tracking: false })), "revisions-settings");
    s.edit(() => engine.clearRevisionMarks(s.doc, null));
    flushTimers();
    assert.equal(decorationCalls.at(-1)!.decorations.length, 0);
    scheduledTimers = 0;
    paragraphReads = 0;
    s.edit(() => s.doc.insertText("a1", 0, "Plain "));
    assert.equal(scheduledTimers, 0);
    assert.equal(paragraphReads, 0, "clearing the last deletion mark returns trackSession to idle");

    // A local rich paste carrying a deletion mark into an idle draft wakes both redraw and deletion-mark tracking.
    scheduledTimers = 0;
    const [pastedId] = s.edit(() => s.doc.insertParagraphsAt({ paragraphId: "a1", offset: 0 }, [{
      id: "", type: "action", runs: [{ text: "abcdef" }],
      fdx: { after: [{ name: "DeletedTextLocation", attrs: [["Offset", "3"], ["RevisionID", "1"]], children: [] }] },
    }]));
    assert.ok(scheduledTimers > 0, "pasting a deletion mark schedules a redraw");
    flushTimers();
    assert.ok(decorationCalls.at(-1)!.decorations.length > 0);
    s.edit(() => s.doc.insertText(pastedId!, 0, "++"));
    assert.deepEqual(deletionMarks(s.doc.paragraph(pastedId!)), [{ offset: 5, setId: "1" }]);
    s.edit(() => engine.clearRevisionMarks(s.doc, null));
    flushTimers();

    // A local rich paste carrying a revised run wakes startMarks too.
    scheduledTimers = 0;
    s.edit(() => s.doc.insertFormatted("a1", 0, "Pasted ", { "fdx:RevisionID": "1" }));
    assert.ok(scheduledTimers > 0, "pasting a revised run schedules a redraw");
    flushTimers();
    assert.ok(decorationCalls.at(-1)!.decorations.length > 0);
    s.edit(() => engine.clearRevisionMarks(s.doc, null));
    flushTimers();

    // A remote edit that brings revision marks into an idle document still schedules a redraw.
    scheduledTimers = 0;
    s.doc.ydoc.transact(() => {
      const start = s.doc.range("a2").start;
      s.doc.insertText("a2", 0, "Remote ");
      engine.markInserted(s.doc, start, "Remote ", "1");
    }, "remote");
    assert.ok(scheduledTimers > 0);
    flushTimers();
    assert.ok(decorationCalls.at(-1)!.decorations.length > 0);

    // Drawing thousands of tints between letters can take longer than typing.
    const large = session(Array.from({ length: 300 }, (_, i) => ({
      id: "line" + i, type: "action", runs: [{ text: "Day breaks.", fdx: { RevisionID: "1" } }],
    })));
    startTracking(large);
    fakeApp.switchSession(large);
    const count = decorationCalls.length;
    assert.ok(decorationCalls.at(-1)!.decorations.length >= 600);
    assert.equal(decorationCalls.at(-1)!.draw, undefined, "show all current colors on open");
    for (let i = 0; i < 32; i++) {
      large.edit(() => large.doc.insertText("line1", 4 + i, "x"));
      now += 200;
      if (now >= due) flushTimers();
    }
    flushTimers();
    const refreshes = decorationCalls.length - count;
    assert.ok(decorationCalls.slice(count).every(c => c.draw === "gradual"), "let large redraws yield between groups of marks");
    assert.equal(refreshes, 4, `${refreshes} color redraws for 32 keys`);
    assert.deepEqual(JSON.parse(JSON.stringify(decorationCalls.at(-1)!.decorations)),
      revisionDecorations(large.script(), revisionState(large.doc)));
    large.edit(() => updateRevisionState(large.doc, () => ({ showMarks: false })));
    assert.ok(due - now <= 150);
    flushTimers();
    assert.equal(decorationCalls.at(-1)!.decorations.length, 0);
    assert.equal(decorationCalls.at(-1)!.draw, undefined, "hide all marks at once");
    large.destroy();

    // Imported FDX marks render on session open, keep updating on edits, and redraw when fdxDeletedText changes.
    const fdxSession = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(FDX)), { format: "fdx" });
    decorationCalls.length = 0;
    fakeApp.switchSession(fdxSession);
    assert.ok(decorationCalls.length > 0 && decorationCalls.at(-1)!.decorations.length > 0);
    scheduledTimers = 0;
    fdxSession.edit(() => fdxSession.doc.insertText("A", 0, "Prefix "));
    assert.ok(scheduledTimers > 0);
    flushTimers();
    assert.ok(decorationCalls.at(-1)!.decorations.length > 0);
    scheduledTimers = 0;
    fdxSession.doc.ydoc.transact(() => fdxSession.doc.meta.set("fdxDeletedText", null), "revisions-settings");
    assert.ok(scheduledTimers > 0, "clearing fdxDeletedText schedules a redraw");
    fdxSession.destroy();
  } finally {
    stop();
    s.destroy();
  }
});

test("a scene omitted in this revision and restored from Draft History marks the lines that differ from the issued ones", () => {
  for (const shorter of [false, true]) {
    const s = session(script().map(({ sceneNumber: _, ...p }) => p));
    const version = ScreenplayDoc.fromScript(s.doc.toScript());
    if (shorter) s.edit(() => s.doc.insertParagraph(4, { id: "a4", type: "action", runs: [{ text: "A cat." }] }));
    else s.edit(() => s.doc.insertText("a2", 0, "Now "));
    const stop = trackSession(s);
    startTracking(s);
    s.edit(() => omitScene(s.doc, "s2"));
    restoreScene(s, version, "s2");
    const marks = s.doc.paragraphs().slice(2, 4).map((p) => [plainText(p.runs), revisedRanges(p).map(({ from, to }) => [from, to])]);
    // Nothing in the scene shows where a missing line was, so all of it is marked.
    assert.deepEqual(marks, [["EXT. YARD - DAY", shorter ? [[0, 15]] : []], ["The dog barks.", [[0, 14]]]]);
    stop();
  }
});
