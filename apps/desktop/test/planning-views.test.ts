import assert from "node:assert/strict";
import test from "node:test";
import { ScreenplayDoc, addStructurePoint, removeStructurePoint, structurePoints, type Paragraph } from "@screenplay/engine";

import { DocumentSession } from "../src/renderer/core/session.ts";
import { requestReveal, takeReveal } from "../src/renderer/core/reveal.ts";
import {
  CANVAS_PREFIX, CARD, beatName, beatSynopsis, beatToSynopsis, createBeat, createBeatFromNote, editBeat, freeSpot, placeBeat, placement, removeBeat, takenSpots,
} from "../src/renderer/features/beat-canvas/model.ts";
import { joinNames } from "../src/renderer/features/characters/names.ts";
import { listed, planningLoss } from "../src/renderer/features/navigator/planning-loss.ts";
import { createRecord, putRecord, records } from "../src/renderer/features/rewrite/records.ts";

const p = (id: string, type: Paragraph["type"], text: string): Paragraph => ({ id, type, runs: text ? [{ text }] : [], ...(type === "sceneHeading" ? { sceneId: id } : {}) });
const scene = [p("s1", "sceneHeading", "INT. ROOM - DAY"), p("y1", "synopsis", "Dana waits."), p("a1", "action", "Rain.")];
const loss = (paragraphs: Paragraph[], format = "fdx", change?: (doc: ScreenplayDoc) => void) => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
  change?.(doc);
  return planningLoss(doc, doc.toScript().paragraphs, format);
};

test("a script with nothing a Final Draft file would drop has no loss to report", () => {
  assert.deepEqual(loss(scene), []);
  // An empty synopsis holds no words to lose.
  assert.deepEqual(loss([...scene, p("y2", "synopsis", "")]), []);
  // A note is not a beat.
  assert.deepEqual(loss(scene, "fdx", (doc) => putRecord(doc, createRecord("note", "Check", "The rig."))), []);
});

test("each kind of planning material a Final Draft file drops is named", () => {
  assert.deepEqual(loss([p("x", "section", "ACT ONE"), ...scene]), ["sections"]);
  assert.deepEqual(loss([...scene, p("y2", "synopsis", "Then she leaves.")]), ["extra synopses"]);
  assert.deepEqual(loss([p("x", "section", "ACT ONE"), p("y0", "synopsis", "Dana loses the boat."), ...scene]), ["sections", "extra synopses"]);
  assert.deepEqual(loss(scene, "fdx", (doc) => addStructurePoint(doc, { name: "Midpoint", position: 0.5 })), ["structure points"]);
  assert.deepEqual(loss(scene, "fdx", (doc) => createBeat(doc, { x: 0, y: 0 })), ["beats"]);
  // Gone again once the writer takes it out.
  assert.deepEqual(loss(scene, "fdx", (doc) => { addStructurePoint(doc, { name: "Midpoint" }); removeStructurePoint(doc, structurePoints(doc)[0]!.id); }), []);
});

test("Fountain keeps sections and synopses, and a .screenplay file keeps everything", () => {
  const all = (format: string) => loss([p("x", "section", "ACT ONE"), ...scene], format, (doc) => { addStructurePoint(doc, { name: "Midpoint" }); createBeat(doc, { x: 0, y: 0 }); });
  assert.deepEqual(all("fountain"), ["structure points", "beats"]);
  assert.deepEqual(all("screenplay"), []);
});

test("joined names and what a scene says about someone without a line are named when the format drops them", () => {
  const cast = [p("s1", "sceneHeading", "INT. ROOM - DAY"), p("a1", "action", "DANA REYES (30s) waits. Bob naps."), p("c1", "character", "DANA"), p("d1", "dialogue", "Hm.")];
  const said = (silentCast: Record<string, boolean>) => cast.map((paragraph) => paragraph.id === "s1" ? { ...paragraph, silentCast } : paragraph);
  // FDX holds who is there without a line and who is not there; Fountain holds neither.
  assert.deepEqual(loss(said({ BOB: true })), []);
  assert.deepEqual(loss(said({ BOB: true }), "fountain"), ["silent appearances"]);
  assert.deepEqual(loss(said({ BOB: false })), []);
  assert.deepEqual(loss(said({ BOB: false }), "fountain"), ["names marked as not in a scene"]);
  const joined = (doc: ScreenplayDoc) => void joinNames(new DocumentSession(doc), "DANA REYES", "DANA");
  assert.deepEqual(loss(cast, "fdx", joined), []);
  assert.deepEqual(loss(cast, "fountain", joined), ["joined names"]);
  assert.deepEqual(loss(said({ BOB: false }), "screenplay", joined), []);
});

test("losses read as one sentence", () => {
  assert.equal(listed(["beats"]), "beats");
  assert.equal(listed(["sections", "beats"]), "sections and beats");
  assert.equal(listed(["sections", "structure points", "beats"]), "sections, structure points and beats");
});

test("a new beat and its place are one Undo, and removing it takes both away", () => {
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: scene }));
  const before = s.script();
  const id = s.edit(() => createBeat(s.doc, { x: 412.4, y: 99999 }));
  assert.equal(records(s.doc, "beat").length, 1);
  const placed = placement(s.doc.meta.get(CANVAS_PREFIX + id));
  assert.deepEqual([placed.x, placed.y, placed.lane, placed.sceneId], [412, 1800, "", undefined]);
  s.undo.undo();
  assert.equal(records(s.doc, "beat").length, 0);
  assert.equal(s.doc.meta.has(CANVAS_PREFIX + id), false);
  s.undo.redo();
  s.undo.stopCapturing();

  s.edit(() => placeBeat(s.doc, id, { ...placed, lane: "B story", sceneId: "s1" }, placed.revision));
  s.undo.stopCapturing();
  assert.equal(s.edit(() => removeBeat(s.doc, id)), true);
  assert.equal(removeBeat(s.doc, id), false);
  assert.equal(s.doc.meta.has(CANVAS_PREFIX + id), false);
  s.undo.undo();
  const back = placement(s.doc.meta.get(CANVAS_PREFIX + id));
  assert.deepEqual([back.x, back.y, back.lane, back.sceneId], [412, 1800, "B story", "s1"]);
  assert.deepEqual(s.script(), before);
  s.destroy();
  s.doc.ydoc.destroy();
});

test("editing a beat changes only the field typed in, and never brings back a removed one", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: scene });
  const id = createBeat(doc, { x: 24, y: 24 });
  editBeat(doc, id, () => ({ title: "Opening image" }));
  editBeat(doc, id, () => ({ text: "An empty road." }));
  const [beat] = records(doc, "beat");
  assert.deepEqual([beat!.title, beat!.text], ["Opening image", "An empty road."]);
  removeBeat(doc, id);
  assert.throws(() => editBeat(doc, id, () => ({ title: "Back" })), /removed/);
  assert.equal(records(doc, "beat").length, 0);
});

test("a new card goes to the first open place in the part of the board on screen", () => {
  assert.deepEqual(freeSpot([]), { x: 24, y: 24 });
  assert.deepEqual(freeSpot([], { x: 600, y: 400 }), { x: 624, y: 424 });
  const taken: { x: number; y: number }[] = [];
  for (let n = 0; n < 12; n++) {
    const spot = freeSpot(taken);
    assert(taken.every((card) => Math.abs(card.x - spot.x) >= CARD.width || Math.abs(card.y - spot.y) >= CARD.height), "cards do not overlap");
    taken.push(spot);
  }
  // A row ends where the board on screen does, and a board narrower than a card still finds open places.
  assert.deepEqual(freeSpot([{ x: 24, y: 24 }, { x: 304, y: 24 }], undefined, 700), { x: 24, y: 224 });
  assert.deepEqual(freeSpot([{ x: 24, y: 24 }], undefined, 200), { x: 24, y: 224 });
});

const session = (paragraphs: Paragraph[]) => new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
const end = (s: DocumentSession) => { s.destroy(); s.doc.ydoc.destroy(); };

test("a note becomes a beat with its words and a link to it, in one Undo, and the note stays", () => {
  const s = session(scene);
  const note = createRecord("note", "", " Dana hides the key under the tarp. ");
  s.edit(() => { putRecord(s.doc, note); createBeat(s.doc, { x: 24, y: 24 }); });
  s.undo.stopCapturing();
  const id = s.edit(() => createBeatFromNote(s.doc, note));
  const beat = records(s.doc, "beat").find((record) => record.id === id)!;
  assert.deepEqual([beat.title, beat.text, beat.noteId], ["", "Dana hides the key under the tarp.", note.id]);
  assert.equal(beatName(beat), "Dana hides the key under the tarp.");
  assert.equal(records(s.doc, "note")[0]!.text, note.text);
  const [first, second] = takenSpots(s.doc);
  assert(Math.abs(first!.x - second!.x) >= CARD.width || Math.abs(first!.y - second!.y) >= CARD.height, "the cards do not overlap");
  s.undo.undo();
  assert.deepEqual([records(s.doc, "beat").length, records(s.doc, "note").length], [1, 1]);
  assert.throws(() => createBeatFromNote(s.doc, { ...note, id: "gone" }), /removed/);
  end(s);
});

test("a beat without a title goes by its opening words", () => {
  assert.equal(beatName({ title: "The key", text: "Dana hides it." }), "The key");
  assert.equal(beatName({ title: "", text: "  " }), "Untitled");
  assert.equal(beatName({ title: "", text: `${"long ".repeat(20)}end` }).length, 40);
  assert.equal(beatSynopsis({ title: "The key", text: " " }), "The key");
});

test("a beat fills an empty synopsis in one Undo and never replaces a written one", () => {
  const s = session([p("s1", "sceneHeading", "INT. ROOM - DAY"), p("a1", "action", "Rain."), p("s2", "sceneHeading", "EXT. YARD - DAY"), p("y2", "synopsis", "Taken.")]);
  const id = s.edit(() => createBeat(s.doc, { x: 24, y: 24 }, { title: "The key", text: "Dana hides the key." }));
  const link = (sceneId?: string) => s.edit(() => {
    const now = placement(s.doc.meta.get(CANVAS_PREFIX + id));
    placeBeat(s.doc, id, { ...now, sceneId }, now.revision);
  });
  assert.throws(() => beatToSynopsis(s.doc, id), /scene was removed/);
  link("s1");
  s.undo.stopCapturing();
  const before = s.script();
  s.edit(() => beatToSynopsis(s.doc, id));
  const [, synopsis] = s.script().paragraphs;
  assert.deepEqual([synopsis!.type, synopsis!.runs[0]!.text], ["synopsis", "Dana hides the key."]);
  assert.throws(() => beatToSynopsis(s.doc, id), /already has a synopsis/);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  link("s2");
  assert.throws(() => beatToSynopsis(s.doc, id), /already has a synopsis/);
  end(s);
});

test("a jump waits for the next editor of the same document, once", () => {
  const s = session(scene), other = session(scene);
  requestReveal(s, { paragraphId: "a1" });
  assert.deepEqual(takeReveal(s), { paragraphId: "a1" });
  assert.equal(takeReveal(s), null);
  requestReveal(s, { paragraphId: "a1" });
  assert.equal(takeReveal(other), null);
  assert.equal(takeReveal(s), null);
  requestReveal(s, { paragraphId: "gone" });
  assert.equal(takeReveal(s), null);
  end(s); end(other);
});
