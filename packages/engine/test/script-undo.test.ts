// Undo and Redo for one writer: as Yjs does it while no scene has moved, and back to each earlier state when one has.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { type ElementType, moveScene, type Paragraph, plainText, ScreenplayDoc, ScriptUndoManager } from "../src/index.ts";

const line = (id: string, type: ElementType, text: string): Paragraph => ({ id, type, runs: [{ text }], ...(type === "sceneHeading" ? { sceneId: id } : {}) });
const SCRIPT = [
  line("h1", "sceneHeading", "BARN"), line("a1", "action", "Hay falls slowly."), line("h2", "sceneHeading", "DAIRY"), line("a2", "action", "Milk drips."),
  line("c2", "character", "ANN"), line("d2", "dialogue", "Enough."), line("h3", "sceneHeading", "SILO"), line("a3", "action", "Dust settles."),
];
const EDIT = Symbol("edit");
const options = () => ({ trackedOrigins: new Set([EDIT]), captureTimeout: 0 });

function random(seed: number): (below: number) => number {
  let state = seed + 1;
  return below => {
    state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((state ^ state >>> 13) >>> 0) % below;
  };
}

test("without moves, Undo and Redo are Yjs's own", () => {
  for (let seed = 0; seed < 300; seed++) {
    const writers = [ScriptUndoManager, Y.UndoManager].map((_, i) => {
      const doc = ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }).encodeState());
      doc.ydoc.clientID = 7;
      return { doc, undo: i ? new Y.UndoManager([doc.body, doc.meta, doc.scriptNoteAnchors], options()) : new ScriptUndoManager(doc, options()) };
    });
    const [mine, plain] = writers.map(({ doc, undo }) => {
      const pick = random(seed), states: unknown[] = [];
      for (let step = 0; step < 40; step++) {
        const list = doc.paragraphs(), { id, runs } = list[pick(list.length)]!, size = plainText(runs).length;
        const at = pick(size + 1), length = Math.min(size - at, 1 + pick(6)), action = pick(16), type = (["action", "character", "dialogue", "shot"] as const)[pick(4)]!;
        const last = Math.min(list.length - 1, doc.indexOf(id) + pick(3));
        if (action > 12) undo.undo();
        else if (action > 10) undo.redo();
        else doc.ydoc.transact(() => {
          if (action < 3) doc.insertText(id, at, "word ".slice(pick(4)));
          else if (action < 5) doc.deleteText(id, at, length);
          else if (action < 6) doc.format(id, at, length, pick(2) ? { bold: true } : { italic: true });
          else if (action < 7) doc.setType(id, type);
          else if (action < 8) doc.setField(id, "alignment", pick(2) ? "center" : undefined);
          else if (action < 9) doc.splitParagraph(id, at, type);
          else if (action < 10) doc.mergeWithPrevious(id);
          else doc.deleteRange({ paragraphId: id, offset: at }, { paragraphId: list[last]!.id, offset: plainText(list[last]!.runs).length });
        }, EDIT);
        // Each script gives new lines IDs of its own.
        states.push([doc.paragraphs().map(({ id: _id, sceneId: _sceneId, ...rest }) => rest), undo.undoStack.length, undo.redoStack.length]);
      }
      return states;
    });
    assert.deepEqual(mine, plain, `seed ${seed}`);
    for (const { doc, undo } of writers) { undo.destroy(); doc.ydoc.destroy(); }
  }
});

const end = (doc: ScreenplayDoc, id: string) => ({ paragraphId: id, offset: plainText(doc.paragraph(id).runs).length });
type Edit = (doc: ScreenplayDoc) => void;
/** Steps, each of one or more edits made right after each other. */
const STEPS: Record<string, (Edit | Edit[])[]> = {
  "a bold word that is deleted": [doc => doc.format("a1", 4, 5, { bold: true }), doc => doc.deleteText("a1", 4, 6)],
  "a bold word in a scene that moves": [doc => doc.format("a1", 4, 5, { bold: true }), doc => moveScene(doc, "h1", null)],
  "a centered line that is deleted after its scene moved": [doc => moveScene(doc, "h1", null), doc => doc.setField("a1", "alignment", "center"), doc => doc.deleteParagraph("a1")],
  "two scenes joined in two goes, and then moved": [
    [doc => doc.deleteRange(end(doc, "a1"), end(doc, "h2")), doc => doc.mergeWithPrevious("a2")], doc => moveScene(doc, "h1", null),
  ],
  "typing on both sides of a move": [doc => doc.insertText("a2", 4, " slowly"), doc => moveScene(doc, "h2", null), doc => doc.insertText("a2", 11, " drips and"), doc => moveScene(doc, "h2", "h1")],
  "a scene that moves and then loses a line, all in one step": [[doc => moveScene(doc, "h2", null), doc => doc.deleteRange({ paragraphId: "a2", offset: 4 }, { paragraphId: "c2", offset: 2 })]],
  "a scene that moves and then looks different, all in one step": [
    [doc => moveScene(doc, "h2", null), doc => { doc.setType("a2", "dialogue"); doc.setField("a2", "alignment", "center"); doc.format("d2", 0, 4, { bold: true }); }],
  ],
  "more moves than are recorded": [
    doc => doc.deleteText("a2", 4, 6), ...Array.from({ length: 12 }, (_, i): Edit => doc => { moveScene(doc, "h2", i % 2 ? "h1" : null); }),
  ],
};
for (const [name, steps] of Object.entries(STEPS)) test(`Undo and Redo of ${name}`, () => {
  const doc = ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }).encodeState()), undo = new ScriptUndoManager(doc, { ...options(), captureTimeout: 60_000 });
  const states = [doc.paragraphs()];
  for (const step of steps) {
    for (const edit of [step].flat()) doc.ydoc.transact(() => edit(doc), EDIT);
    undo.stopCapturing();
    states.push(doc.paragraphs());
  }
  for (let round = 0; round < 2; round++) {
    for (let i = steps.length - 1; i >= 0; i--) { undo.undo(); assert.deepEqual(doc.paragraphs(), states[i], `Undo to ${i}`); }
    for (let i = 1; i <= steps.length; i++) { undo.redo(); assert.deepEqual(doc.paragraphs(), states[i], `Redo to ${i}`); }
  }
});

test("Redo gives a line joined to the one above it its element back", () => {
  const doc = ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }).encodeState()), undo = new ScriptUndoManager(doc, options());
  const states = [doc.paragraphs()], edit = (change: () => void) => { doc.ydoc.transact(change, EDIT); states.push(doc.paragraphs()); };
  let below = "";
  edit(() => { below = doc.splitParagraph("a1", 0, "action"); doc.setType("a1", "character"); });
  edit(() => doc.setType(below, "dialogue"));
  edit(() => doc.mergeWithPrevious(below));
  for (let i = 0; i < 3; i++) undo.undo();
  assert.deepEqual(doc.paragraphs(), states[0]);
  for (let i = 1; i < 3; i++) { undo.redo(); assert.deepEqual(doc.paragraphs(), states[i]); }
});

test("Undo takes a word out whole that came back and was then written in", () => {
  for (const change of [(doc: ScreenplayDoc) => doc.insertText("a2", 5, "X"), (doc: ScreenplayDoc) => doc.deleteText("a2", 5, 1)]) {
    const doc = ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }).encodeState()), undo = new ScriptUndoManager(doc, options());
    doc.ydoc.transact(() => doc.insertText("a2", 4, "abc"), EDIT);
    doc.ydoc.transact(() => doc.deleteText("a2", 4, 3), EDIT);
    undo.undo();
    doc.ydoc.transact(() => change(doc), EDIT);
    for (const text of ["Milkabc drips.", "Milk drips."]) { undo.undo(); assert.equal(plainText(doc.paragraph("a2").runs), text); }
  }
});

test("an error in one step leaves the others", () => {
  for (const isInFilter of [true, false]) {
    const doc = ScreenplayDoc.fromUpdate(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }).encodeState()), undo = new ScriptUndoManager(doc, options());
    for (const word of ["One ", "Two ", "Three "]) doc.ydoc.transact(() => doc.insertText("a2", 0, word), EDIT);
    const fail = () => { throw new Error("broken off"); };
    if (isInFilter) undo.deleteFilter = fail; else doc.body.observe(fail);
    assert.throws(() => undo.undo(), /broken off/);
    if (isInFilter) undo.deleteFilter = () => true; else doc.body.unobserve(fail);
    assert.equal(undo.undoStack.length, 2);
    const before = doc.paragraphs();
    doc.ydoc.transact(() => moveScene(doc, "h1", null), EDIT);
    undo.undo();
    assert.deepEqual(doc.paragraphs(), before);
    undo.undo();
    undo.undo();
    assert.match(plainText(doc.paragraph("a2").runs), /^(Three )?Milk drips\.$/);
  }
});

test("Undo of a value that two writers set at the same moment brings back the one before, unless the co-writer deleted it since", () => {
  for (const ids of [[1, 2], [2, 1]]) for (const isDeleted of [false, true]) {
    const first = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: SCRIPT }), docs = [first, ScreenplayDoc.fromUpdate(first.encodeState())];
    const undos = docs.map((doc, i) => { doc.ydoc.clientID = ids[i]!; return new ScriptUndoManager(doc, options()); });
    const sync = () => { for (const from of docs) for (const to of docs) to.applyUpdate(from.encodeState()); };
    const values = () => { sync(); return docs.map(({ meta }) => meta.get("note")); };
    const set = (value: string, ...by: number[]) => { for (const i of by) docs[i]!.ydoc.transact(() => docs[i]!.meta.set("note", value + i), EDIT); };
    set("old", 0); sync();
    set("new", 0, 1);
    const value = values()[0], winner = value === "new0" ? 0 : 1, undo = undos[winner]!;
    if (isDeleted) { docs[1 - winner]!.meta.delete("note"); sync(); }
    for (let i = 0; i < 3; i++) {
      undo.undo();
      assert.deepEqual(values(), isDeleted ? [undefined, undefined] : ["old0", "old0"]);
      if (isDeleted) break;
      undo.redo();
      assert.deepEqual(values(), [value, value]);
    }
    undos.forEach(each => each.destroy());
  }
});
