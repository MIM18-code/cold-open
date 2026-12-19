// New Scene at Selection (features/scene-operations/model.ts): where the heading goes, that the split keeps every
// word and its notes and tags, one Undo, and the refusals it shares with the other scene operations.
import assert from "node:assert/strict";
import test from "node:test";
import { ScreenplayDoc, changeScriptNote, hasSceneNumbers, lockPages, removeSceneNumbers, moveScene, paginate, plainText, scenesOf, scriptNotes, setSceneNumbersLocked, type Paragraph } from "@screenplay/engine";
import * as Y from "yjs";
import { DocumentSession } from "../src/renderer/core/session.ts";
import type { Selection } from "../src/renderer/core/editor-bridge.ts";
import { applySceneOperation, characterStart, newSceneAtSelection, newSceneTarget } from "../src/renderer/features/scene-operations/model.ts";
import { anchorAt, createRecord, putRecord, records, resolveAnchor, swapAlternative, swapSource, type ProjectRecord } from "../src/renderer/features/rewrite/records.ts";
import { buildSidecar } from "../src/renderer/features/table-read/sidecar.ts";
import { QuickNote } from "../src/renderer/features/quick-notes/quick-note.ts";

const paragraphs = (): Paragraph[] => [
  { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. KITCHEN - DAY" }] },
  { id: "a1", type: "action", runs: [{ text: "Mara pours coffee. " }, { text: "The kettle", bold: true, fdx: { TagNumber: "7" } }, { text: " screams." }] },
  { id: "c1", type: "character", runs: [{ text: "MARA" }] },
  { id: "d1", type: "dialogue", runs: [{ text: "Not now." }] },
  { id: "s2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "EXT. ROAD - NIGHT" }] },
  { id: "a2", type: "action", runs: [{ text: "The car stops here." }] },
];
const make = () => new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs() }));
const dispose = (s: DocumentSession) => { s.destroy(); s.doc.ydoc.destroy(); };
const select = (anchor: [string, number], head: [string, number]): Selection =>
  ({ anchor: { paragraphId: anchor[0], offset: anchor[1] }, head: { paragraphId: head[0], offset: head[1] } });
const text = (s: DocumentSession, id: string) => plainText(s.doc.paragraph(id).runs);
// "Mara pours coffee. " is 19 characters: the second sentence starts at 19.
const SECOND = 19;

test("newSceneTarget: a passage in a scene's body, not one word, a heading or another scene", () => {
  const ps = paragraphs();
  assert.equal(newSceneTarget(ps, null), null);
  assert.equal(newSceneTarget(ps, select(["a1", 3], ["a1", 3])), null, "a caret");
  assert.equal(newSceneTarget(ps, select(["a1", 0], ["a1", 4])), null, "one word");
  assert.equal(newSceneTarget(ps, select(["a1", 0], ["a1", 5])), null, "one word and the space after it");
  assert.equal(newSceneTarget(ps, select(["s1", 0], ["a1", 10])), null, "starts on the heading");
  assert.equal(newSceneTarget(ps, select(["d1", 0], ["a2", 4])), null, "reaches into the next scene");
  assert.equal(newSceneTarget(ps, select(["s2", 4], ["a2", 4])), null, "starts on the next heading");
  assert.deepEqual(newSceneTarget(ps, select(["a1", 0], ["a1", 10])), { sceneId: "s1", at: { paragraphId: "a1", offset: 0 } });
  assert.deepEqual(newSceneTarget(ps, select(["a1", 30], ["a1", SECOND])), { sceneId: "s1", at: { paragraphId: "a1", offset: SECOND } }, "backwards");
  assert.deepEqual(newSceneTarget(ps, select(["c1", 0], ["d1", 3])), { sceneId: "s1", at: { paragraphId: "c1", offset: 0 } }, "one word per line, two lines");
  // Ending at the start of the next heading takes nothing from it; starting at the end of a line takes nothing from that line.
  assert.deepEqual(newSceneTarget(ps, select(["c1", 0], ["s2", 0])), { sceneId: "s1", at: { paragraphId: "c1", offset: 0 } });
  assert.deepEqual(newSceneTarget(ps, select(["c1", 4], ["d1", 8])), { sceneId: "s1", at: { paragraphId: "d1", offset: 0 } });
  const sectioned: Paragraph[] = [...ps.slice(0, 4), { id: "x", type: "section", depth: 1, runs: [{ text: "ACT TWO" }] }, ...ps.slice(4)];
  assert.equal(newSceneTarget(sectioned, select(["d1", 0], ["x", 3])), null, "past a section");
});

test("mid-paragraph: splits at the selection start, adds an empty heading, keeps every word, one Undo", () => {
  const s = make(), before = s.script();
  s.undo.clear();
  const id = newSceneAtSelection(s, select(["a1", SECOND], ["d1", 4]));
  const ps = s.doc.paragraphs();
  const at = ps.findIndex(p => p.id === id);
  assert.equal(ps[at]!.type, "sceneHeading");
  assert.equal(ps[at]!.sceneId, id);
  assert.equal(text(s, id), "", "the writer types the heading");
  assert.equal(ps[at - 1]!.id, "a1");
  assert.equal(text(s, "a1"), "Mara pours coffee. ", "no words move into the heading");
  const tail = ps[at + 1]!;
  assert.equal(tail.type, "action");
  assert.equal(plainText(tail.runs), "The kettle screams.");
  assert(tail.runs[0]!.bold);
  assert.equal(tail.runs[0]!.fdx?.TagNumber, "7", "the breakdown tag stays on its words");
  assert.equal(ps.map(p => plainText(p.runs)).join(""), before.paragraphs.map(p => plainText(p.runs)).join(""), "nothing deleted");
  assert.deepEqual(scenesOf(ps).map(sc => sc.paragraphIds), [["s1", "a1"], [id, tail.id, "c1", "d1"], ["s2", "a2"]]);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  dispose(s);
});

test("at a paragraph start: no split, every paragraph keeps its ID", () => {
  const s = make();
  const id = newSceneAtSelection(s, select(["c1", 0], ["d1", 8]));
  assert.deepEqual(s.doc.paragraphs().map(p => p.id), ["s1", "a1", id, "c1", "d1", "s2", "a2"]);
  dispose(s);
});

test("notes on the moved text keep pointing at the same words", () => {
  const s = make();
  const kettle = { paragraphId: "a1", offset: SECOND + 4 }, kettleEnd = { paragraphId: "a1", offset: SECOND + 10 };
  s.edit(() => {
    putRecord(s.doc, createRecord("note", "Kettle", "Louder", { anchor: anchorAt(s.doc, kettle, kettleEnd) }));
    putRecord(s.doc, createRecord("note", "Coffee", "Black", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: 11 }, { paragraphId: "a1", offset: 17 }) }));
    putRecord(s.doc, createRecord("note", "Across", "Both", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: 11 }, { paragraphId: "a1", offset: SECOND + 3 }) }));
    changeScriptNote(s.doc, null, { text: "Which kettle?", author: "M", color: "" }, { from: kettle, to: kettleEnd });
  });
  const updated = new Map(records(s.doc, "note").map(r => [r.title, r.updated]));
  newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12]));
  const tail = s.doc.paragraphs()[s.doc.indexOf("a1") + 2]!.id;
  const words = (r: { paragraphId: string; from: number; to: number } | null) => r && plainText(s.doc.paragraph(r.paragraphId).runs).slice(r.from, r.to);
  const note = (title: string) => records(s.doc, "note").find(r => r.title === title)!;
  assert.deepEqual(resolveAnchor(s.doc, note("Kettle").anchor), { paragraphId: tail, from: 4, to: 10 });
  assert.equal(note("Kettle").updated, updated.get("Kettle"), "moving a note does not count as editing it");
  assert.equal(words(resolveAnchor(s.doc, note("Coffee").anchor)), "coffee");
  assert.equal(words(resolveAnchor(s.doc, note("Across").anchor)), "coffee. ", "a note across the split keeps the part before it");
  const fdx = scriptNotes(s.doc)[0]!;
  assert.equal(fdx.state, "anchored");
  assert.deepEqual([fdx.from, fdx.to], [{ paragraphId: tail, offset: 4 }, { paragraphId: tail, offset: 10 }]);
  s.undo.undo();
  assert.deepEqual(resolveAnchor(s.doc, note("Kettle").anchor), { paragraphId: "a1", from: SECOND + 4, to: SECOND + 10 });
  assert.deepEqual(scriptNotes(s.doc)[0]!.from, kettle);
  dispose(s);
});

test("Split at cursor in the scene operation preview shares the split and keeps notes too", () => {
  const s = make();
  s.edit(() => putRecord(s.doc, createRecord("note", "Kettle", "Louder", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) })));
  const id = applySceneOperation(s, s.version, { kind: "split", sceneId: "s1", at: { paragraphId: "a1", offset: SECOND }, heading: "int. hall - day" });
  assert.equal(text(s, id), "INT. HALL - DAY");
  const target = resolveAnchor(s.doc, records(s.doc, "note")[0]!.anchor)!;
  assert.notEqual(target.paragraphId, "a1");
  assert.equal(text(s, target.paragraphId).slice(target.from, target.to), "kettle");
  dispose(s);
});

test("refuses read-only scripts, numbered or locked drafts and dual dialogue, and changes nothing", () => {
  const passage = select(["c1", 0], ["d1", 4]);
  const refused = (prepare: (s: DocumentSession) => void, message: RegExp) => {
    const s = make();
    prepare(s);
    const before = s.script();
    assert.throws(() => newSceneAtSelection(s, passage), message);
    assert.deepEqual(s.script(), before);
    dispose(s);
  };
  refused(s => s.setReadOnly(true), /read-only/);
  refused(s => s.edit(() => setSceneNumbersLocked(s.doc, true)), /turn off Production > Lock Scene Numbers/);
  refused(s => s.edit(() => s.doc.setField("s1", "sceneNumber", "1")), /Script > Remove Scene Numbers/);
  // One numbered scene anywhere makes it a numbered draft, though the scene being split has no number.
  refused(s => s.edit(() => s.doc.setField("s2", "sceneNumber", "2")), /Script > Remove Scene Numbers/);
  refused(s => s.edit(() => lockPages(s.doc, paginate(s.script()))), /Production > Unlock Pages/);
  refused(s => s.edit(() => { s.doc.setField("c1", "dual", { block: "b", side: 1 }); s.doc.setField("d1", "dual", { block: "b", side: 1 }); }), /outside dual dialogue/);
  const omitted = make();
  assert.throws(() => newSceneAtSelection(omitted, select(["a1", 0], ["a1", 1])), /Select text inside a scene/);
  dispose(omitted);
});

test("a partly numbered draft is refused by the scene operation preview too", () => {
  const s = make();
  s.edit(() => s.doc.setField("s2", "sceneNumber", "2"));
  for (const operation of [
    { kind: "split", sceneId: "s1", at: { paragraphId: "a1", offset: SECOND }, heading: "INT. HALL - DAY" },
    { kind: "duplicate", sceneId: "s1", copyNotes: false },
    { kind: "move", sceneId: "s1", before: null },
  ] as const) assert.throws(() => applySceneOperation(s, s.version, operation), /Script > Remove Scene Numbers/);
  dispose(s);
});

test("text after a section break, before that act's first heading, is not part of the scene before it", () => {
  const ps: Paragraph[] = [...paragraphs().slice(0, 4), { id: "act", type: "section", depth: 1, runs: [{ text: "ACT TWO" }] },
    { id: "x1", type: "action", runs: [{ text: "Dawn breaks over the water." }] }, ...paragraphs().slice(4)];
  assert.equal(newSceneTarget(ps, select(["x1", 0], ["x1", 10])), null);
  assert.deepEqual(newSceneTarget(ps, select(["a1", 0], ["a1", 10])), { sceneId: "s1", at: { paragraphId: "a1", offset: 0 } }, "before the break is fine");
});

test("a split never cuts a character in two: emoji, skin tones and combining accents go whole with the text after", () => {
  assert.equal(characterStart("Wave \u{1F44B}\u{1F3FD} now", 6), 5, "between surrogate halves");
  assert.equal(characterStart("Wave \u{1F44B}\u{1F3FD} now", 7), 5, "before the skin tone");
  assert.equal(characterStart("Cafe\u0301 au lait", 4), 3, "before a combining accent");
  assert.equal(characterStart("abc", 1), 1);
  for (const [line, inside, head] of [["Wave \u{1F44B}\u{1F3FD} now. Then go.", 6, "Wave "], ["Cafe\u0301 au lait, then the bill.", 4, "Caf"]] as const) {
    const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
      { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. CAFE - DAY" }] },
      { id: "a1", type: "action", runs: [{ text: line }] },
    ] }));
    const before = s.script();
    s.undo.clear();
    newSceneAtSelection(s, select(["a1", inside], ["a1", line.length]));
    const texts = s.doc.paragraphs().map(p => plainText(p.runs));
    assert.deepEqual(texts, ["INT. CAFE - DAY", head, "", line.slice(head.length)]);
    assert(texts.every(t => t.isWellFormed()), "no lone surrogate halves");
    s.undo.undo();
    assert.deepEqual(s.script(), before);
    // The scene operation preview's Split at cursor snaps the caret the same way.
    applySceneOperation(s, s.version, { kind: "split", sceneId: "s1", at: { paragraphId: "a1", offset: inside }, heading: "INT. BOOTH - DAY" });
    assert.equal(text(s, "a1"), head);
    dispose(s);
  }
});

test("a note moved with its scene, found by its quote, still follows its words through a split", () => {
  const s = make();
  s.edit(() => {
    putRecord(s.doc, createRecord("note", "Kettle", "Louder", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) }));
    changeScriptNote(s.doc, null, { text: "Which kettle?", author: "M", color: "" }, { from: { paragraphId: "a1", offset: SECOND + 4 }, to: { paragraphId: "a1", offset: SECOND + 10 } });
  });
  // Moving the scene deletes and reinserts its text, so both notes now resolve by their exact quote.
  s.edit(() => moveScene(s.doc, "s1", null));
  assert.equal(scriptNotes(s.doc)[0]!.state, "anchored");
  assert.deepEqual(resolveAnchor(s.doc, records(s.doc, "note")[0]!.anchor), { paragraphId: "a1", from: SECOND + 4, to: SECOND + 10 });
  newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12]));
  const tail = s.doc.paragraphs()[s.doc.indexOf("a1") + 2]!.id;
  assert.deepEqual(resolveAnchor(s.doc, records(s.doc, "note")[0]!.anchor), { paragraphId: tail, from: 4, to: 10 });
  const fdx = scriptNotes(s.doc)[0]!;
  assert.equal(fdx.state, "anchored");
  assert.deepEqual([fdx.from, fdx.to], [{ paragraphId: tail, offset: 4 }, { paragraphId: tail, offset: 10 }]);
  dispose(s);
});

test("a zero-width note at the split point goes with the text after it, through Undo and Redo", () => {
  const s = make();
  const at = { paragraphId: "a1", offset: SECOND };
  s.edit(() => {
    putRecord(s.doc, createRecord("bookmark", "Here", "", { anchor: anchorAt(s.doc, at, at) }));
    changeScriptNote(s.doc, null, { text: "Cut here?", author: "M", color: "" }, { from: at, to: at });
  });
  s.undo.clear();
  newSceneAtSelection(s, select(["a1", SECOND], ["d1", 4]));
  const tail = s.doc.paragraphs()[s.doc.indexOf("a1") + 2]!.id;
  const where = () => [resolveAnchor(s.doc, records(s.doc, "bookmark")[0]!.anchor), scriptNotes(s.doc)[0]!.from, scriptNotes(s.doc)[0]!.to];
  const after = [{ paragraphId: tail, from: 0, to: 0 }, { paragraphId: tail, offset: 0 }, { paragraphId: tail, offset: 0 }];
  assert.deepEqual(where(), after);
  s.undo.undo();
  assert.deepEqual(where(), [{ paragraphId: "a1", from: SECOND, to: SECOND }, at, at]);
  s.undo.redo();
  const redone = s.doc.paragraphs()[s.doc.indexOf("a1") + 2]!.id;
  assert.deepEqual(where(), after.map(p => ({ ...p, paragraphId: redone })));
  dispose(s);
});

test("two co-writers splitting different scenes at once both keep their notes", () => {
  const a = make();
  a.edit(() => {
    changeScriptNote(a.doc, null, { text: "Which kettle?", author: "M", color: "" }, { from: { paragraphId: "a1", offset: SECOND + 4 }, to: { paragraphId: "a1", offset: SECOND + 10 } });
    changeScriptNote(a.doc, null, { text: "What car?", author: "M", color: "" }, { from: { paragraphId: "a2", offset: 4 }, to: { paragraphId: "a2", offset: 7 } });
    putRecord(a.doc, createRecord("note", "Stops", "Where?", { anchor: anchorAt(a.doc, { paragraphId: "a2", offset: 8 }, { paragraphId: "a2", offset: 13 }) }));
  });
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(a.doc.ydoc)));
  const sync = (from: DocumentSession, to: DocumentSession) => Y.applyUpdate(to.doc.ydoc, Y.encodeStateAsUpdate(from.doc.ydoc, Y.encodeStateVector(to.doc.ydoc)));
  newSceneAtSelection(a, select(["a1", SECOND], ["a1", SECOND + 12]));
  newSceneAtSelection(b, select(["a2", 4], ["a2", 13]));
  sync(a, b);
  sync(b, a);
  for (const s of [a, b]) {
    const notes = scriptNotes(s.doc);
    assert.deepEqual(notes.map(n => n.state), ["anchored", "anchored"]);
    const words = notes.map(n => text(s, n.from!.paragraphId).slice(n.from!.offset, n.to!.offset)).sort();
    assert.deepEqual(words, ["car", "kettle"]);
    assert(notes.every(n => n.from!.paragraphId !== "a1" && n.from!.paragraphId !== "a2"), "both notes moved with their text");
    const stop = resolveAnchor(s.doc, records(s.doc, "note")[0]!.anchor)!;
    assert.equal(text(s, stop.paragraphId).slice(stop.from, stop.to), "stops");
  }
  dispose(a);
  dispose(b);
});

test("a quick note being typed keeps saving after a co-writer's split moves its anchor (Sol #5)", () => {
  const a = make();
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(a.doc.ydoc)));
  const sync = (from: DocumentSession, to: DocumentSession) => Y.applyUpdate(to.doc.ydoc, Y.encodeStateAsUpdate(from.doc.ydoc, Y.encodeStateVector(to.doc.ydoc)));
  const note = new QuickNote(a, { author: "M", anchor: anchorAt(a.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) });
  assert.equal(note.save("Which"), "created");
  sync(a, b);
  const revision = records(b.doc, "note")[0]!.revision;
  newSceneAtSelection(b, select(["a1", SECOND], ["a1", SECOND + 12]));
  assert.equal(records(b.doc, "note")[0]!.revision, revision, "moving the anchor is not an edit of the note");
  sync(b, a);
  assert.equal(note.save("Which kettle?"), "updated");
  sync(a, b);
  for (const s of [a, b]) {
    const [stored] = records(s.doc, "note");
    assert.equal(stored!.text, "Which kettle?");
    const at = resolveAnchor(s.doc, stored!.anchor)!;
    assert.notEqual(at.paragraphId, "a1");
    assert.equal(text(s, at.paragraphId).slice(at.from, at.to), "kettle");
  }
  dispose(a);
  dispose(b);
});

test("an edit form opened before a split saves its text without putting the old anchor back", () => {
  const s = make();
  s.edit(() => putRecord(s.doc, createRecord("note", "Kettle", "Loud", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) })));
  const opened = records(s.doc, "note")[0]!;
  newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12]));
  const moved = records(s.doc, "note")[0]!.anchor!;
  assert.notEqual(moved.paragraphId, "a1");
  s.edit(() => putRecord(s.doc, { ...opened, text: "Too loud" }, opened.revision));
  const saved = records(s.doc, "note")[0]!;
  assert.equal(saved.text, "Too loud");
  assert.deepEqual(saved.anchor, moved);
  // Choosing other words is a reattachment, and it is kept.
  const other = anchorAt(s.doc, { paragraphId: "a2", offset: 4 }, { paragraphId: "a2", offset: 7 });
  s.edit(() => putRecord(s.doc, { ...saved, anchor: other }, saved.revision));
  assert.deepEqual(records(s.doc, "note")[0]!.anchor, other);
  dispose(s);
});

test("a number on a paragraph that is not a heading (a Final Draft shot number) does not block scene operations (Sol #6)", () => {
  const shot = paragraphs().map((p): Paragraph => p.id === "c1" ? { ...p, sceneNumber: "7" } : p.id === "s2" ? { ...p, sceneNumber: "2" } : p);
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: shot }));
  assert.equal(hasSceneNumbers(s.doc.paragraphs()), true);
  assert.throws(() => newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12])), /Remove Scene Numbers/);
  s.edit(() => removeSceneNumbers(s.doc));
  assert.equal(s.doc.paragraph("c1").sceneNumber, "7", "Remove Scene Numbers leaves the shot number");
  assert.equal(hasSceneNumbers(s.doc.paragraphs()), false);
  const id = newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12]));
  assert.equal(s.doc.paragraph(id).type, "sceneHeading");
  dispose(s);
});

test("a split while a co-writer edits the same project note keeps their edit and the moved anchor (Codex P1)", () => {
  for (const [one, two] of [[1, 2], [2, 1]]) {
    const a = make();
    a.edit(() => putRecord(a.doc, createRecord("note", "Kettle", "Loud", { anchor: anchorAt(a.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) })));
    const b = new DocumentSession(ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(a.doc.ydoc)));
    a.doc.ydoc.clientID = one!;
    b.doc.ydoc.clientID = two!;
    const sync = (from: DocumentSession, to: DocumentSession) => Y.applyUpdate(to.doc.ydoc, Y.encodeStateAsUpdate(from.doc.ydoc, Y.encodeStateVector(to.doc.ydoc)));
    newSceneAtSelection(a, select(["a1", SECOND], ["a1", SECOND + 12]));
    const opened = records(b.doc, "note")[0]!;
    b.edit(() => putRecord(b.doc, { ...opened, title: "Whistle", text: "Too loud" }, opened.revision));
    const revision = records(b.doc, "note")[0]!.revision;
    sync(a, b);
    sync(b, a);
    for (const s of [a, b]) {
      const [note] = records(s.doc, "note");
      assert.deepEqual([note!.title, note!.text, note!.revision], ["Whistle", "Too loud", revision], `clients ${one}, ${two}`);
      const at = resolveAnchor(s.doc, note!.anchor)!;
      assert.notEqual(at.paragraphId, "a1");
      assert.equal(text(s, at.paragraphId).slice(at.from, at.to), "kettle");
    }
    dispose(a);
    dispose(b);
  }
});

test("a co-writer's edit after a split, then Undo of the split, leaves the project note on its words, and typing in them keeps it there (Codex P2)", () => {
  for (const [one, two] of [[1, 2], [2, 1]]) {
    const a = make();
    a.edit(() => putRecord(a.doc, createRecord("note", "Kettle", "Loud", { anchor: anchorAt(a.doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) })));
    const b = new DocumentSession(ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(a.doc.ydoc)));
    a.doc.ydoc.clientID = one!;
    b.doc.ydoc.clientID = two!;
    const sync = (from: DocumentSession, to: DocumentSession) => Y.applyUpdate(to.doc.ydoc, Y.encodeStateAsUpdate(from.doc.ydoc, Y.encodeStateVector(to.doc.ydoc)));
    a.undo.clear();
    newSceneAtSelection(a, select(["a1", SECOND], ["a1", SECOND + 12]));
    sync(a, b);
    // B saves the moved note, which writes the moved anchor (the new paragraph's ID) into the record.
    const opened = records(b.doc, "note")[0]!;
    b.edit(() => putRecord(b.doc, { ...opened, title: "Whistle" }, opened.revision));
    sync(b, a);
    a.undo.undo();
    sync(a, b);
    assert.equal(text(a, "a1"), "Mara pours coffee. The kettle screams.", "the split is undone");
    for (const s of [a, b]) {
      const [note] = records(s.doc, "note");
      assert.equal(note!.title, "Whistle", `clients ${one}, ${two}`);
      assert.ok(!s.doc.has(note!.anchor!.paragraphId), "the record names the paragraph Undo removed");
      assert.deepEqual(resolveAnchor(s.doc, note!.anchor), { paragraphId: "a1", from: SECOND + 4, to: SECOND + 10 }, `clients ${one}, ${two}`);
    }
    // Typing inside the words still leaves the note on them, though they no longer match its quote.
    a.edit(() => a.doc.insertText("a1", SECOND + 7, "t"));
    sync(a, b);
    for (const s of [a, b]) {
      const at = resolveAnchor(s.doc, records(s.doc, "note")[0]!.anchor)!;
      assert.equal(text(s, at.paragraphId).slice(at.from, at.to), "ketttle", `clients ${one}, ${two}`);
      assert.equal(at.paragraphId, "a1");
    }
    dispose(a);
    dispose(b);
  }
});

test("a form holding a zero-width project note saves after a split at or before it without moving the note (Codex P2)", () => {
  for (const at of [SECOND, SECOND + 4]) {
    const s = make();
    s.edit(() => putRecord(s.doc, createRecord("bookmark", "Here", "", { anchor: anchorAt(s.doc, { paragraphId: "a1", offset: at }) })));
    const opened = records(s.doc, "bookmark")[0]!;
    newSceneAtSelection(s, select(["a1", SECOND], ["a1", SECOND + 12]));
    const tail = s.doc.paragraphs()[s.doc.indexOf("a1") + 2]!.id;
    s.edit(() => putRecord(s.doc, { ...opened, text: "Still here" }, opened.revision));
    const saved = records(s.doc, "bookmark")[0]!;
    assert.equal(saved.text, "Still here");
    assert.deepEqual(resolveAnchor(s.doc, saved.anchor), { paragraphId: tail, from: at - SECOND, to: at - SECOND }, `note at ${at}`);
    assert.deepEqual(resolveAnchor(s.doc, opened.anchor), { paragraphId: tail, from: at - SECOND, to: at - SECOND }, "the form's own copy resolves there too");
    dispose(s);
  }
});

/**
 * A splits a1 before "The kettle", B saves the moved item (which writes the new paragraph's ID into its record) and A
 * undoes the split. The record then names a paragraph that is gone, though its words are back in a1.
 */
function staleAfterUndo(one: number, two: number, item: (doc: ScreenplayDoc) => ProjectRecord, a = make()) {
  a.edit(() => putRecord(a.doc, item(a.doc)));
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(a.doc.ydoc)), { format: a.format });
  a.doc.ydoc.clientID = one;
  b.doc.ydoc.clientID = two;
  const sync = (from: DocumentSession, to: DocumentSession) => Y.applyUpdate(to.doc.ydoc, Y.encodeStateAsUpdate(from.doc.ydoc, Y.encodeStateVector(to.doc.ydoc)));
  a.undo.clear();
  newSceneAtSelection(a, select(["a1", SECOND], ["a1", SECOND + 12]));
  sync(a, b);
  const opened = records(b.doc, undefined, true)[0]!;
  b.edit(() => putRecord(b.doc, { ...opened, title: `${opened.title} (edited)` }, opened.revision));
  sync(b, a);
  a.undo.undo();
  sync(a, b);
  for (const s of [a, b]) {
    assert.equal(text(s, "a1"), "Mara pours coffee. The kettle screams.");
    assert.ok(!s.doc.has(records(s.doc, undefined, true)[0]!.anchor!.paragraphId), "the record names the paragraph Undo removed");
  }
  return { a, b, sync };
}

test("Swap into draft after a split, a co-writer's save and Undo of the split swaps into the paragraph the alternative is on now (Codex P2)", () => {
  for (const [one, two] of [[1, 2], [2, 1]]) {
    const { a, b, sync } = staleAfterUndo(one!, two!, (doc) => createRecord("alternative", "Calmer", "The kettle hums.", {
      anchor: anchorAt(doc, { paragraphId: "a1", offset: SECOND }, { paragraphId: "a1", offset: plainText(doc.paragraph("a1").runs).length }) }));
    for (const s of [a, b]) assert.equal(swapSource(s.doc, records(s.doc, "alternative")[0]!).id, "a1", `clients ${one}, ${two}`);
    b.edit(() => swapAlternative(b.doc, records(b.doc, "alternative")[0]!));
    sync(b, a);
    for (const s of [a, b]) {
      assert.equal(text(s, "a1"), "The kettle hums.");
      assert.equal(records(s.doc, "alternative")[0]!.text, "Mara pours coffee. The kettle screams.");
    }
    dispose(a);
    dispose(b);
  }
});

test("duplicating a scene with its notes, after a split, a co-writer's save and Undo, copies a note whose record names the removed paragraph", () => {
  for (const [one, two] of [[1, 2], [2, 1]]) {
    const { a, b } = staleAfterUndo(one!, two!, (doc) => createRecord("note", "Kettle", "Loud", {
      anchor: anchorAt(doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }) }));
    const first = applySceneOperation(a, a.version, { kind: "duplicate", sceneId: "s1", copyNotes: true });
    const notes = records(a.doc, "note");
    assert.equal(notes.length, 2, `clients ${one}, ${two}`);
    const copy = notes.map((n) => resolveAnchor(a.doc, n.anchor)!).find((at) => at.paragraphId !== "a1")!;
    const ps = a.doc.paragraphs();
    assert.equal(ps[ps.findIndex((p) => p.id === first) + 1]!.id, copy.paragraphId, "the copy is on the duplicated scene's action");
    assert.equal(text(a, copy.paragraphId).slice(copy.from, copy.to), "kettle");
    dispose(a);
    dispose(b);
  }
});

test("a listening note's table-read file, after a split, a co-writer's save and Undo, names the paragraph and words it is on now", () => {
  for (const [one, two] of [[1, 2], [2, 1]]) {
    const start = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs() }), { path: "/tmp/Draft.fdx", format: "fdx", name: "Draft" });
    const { a, b } = staleAfterUndo(one!, two!, (doc) => createRecord("note", "Kettle", "Pause.", {
      anchor: anchorAt(doc, { paragraphId: "a1", offset: SECOND + 4 }, { paragraphId: "a1", offset: SECOND + 10 }),
      ...({ readSession: { id: "read", revision: "revision" } } as object) }), start);
    for (const s of [a, b]) {
      const [note] = buildSidecar(s, { projectId: "project", created: "2026-12-19T00:00:00.000Z" }).notes;
      assert.deepEqual(note!.anchor, { paragraphId: "a1", from: SECOND + 4, to: SECOND + 10, quote: "kettle" }, `clients ${one}, ${two}`);
    }
    dispose(a);
    dispose(b);
  }
});
