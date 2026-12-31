import assert from "node:assert/strict";
import { test } from "node:test";
import { moveScene, plainText, ScreenplayDoc, setSceneNumbersLocked, numberScenes, resolveSceneNumberConflicts } from "@screenplay/engine";
import { sceneCopies } from "../src/renderer/core/scene-copies.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { differentLines, pairLines } from "../src/renderer/features/revisions/compare-lines.ts";
import { keepCopy, onlyIn } from "../src/renderer/features/revisions/keep-copy.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { anchorAt, createRecord, putRecord, records, resolveAnchor } from "../src/renderer/features/rewrite/records.ts";

const line = (id: string, type: "action" | "character" | "dialogue", text: string) => ({ id, type, runs: [{ text }] });
const heading = (id: string, text: string) => ({ id, type: "sceneHeading" as const, sceneId: id, runs: [{ text }] });

/** The pier scene, moved to the top by one writer and to the end by another, each with words of their own. */
function twoCopies(locked = false) {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    heading("h1", "INT. HALL - DAY"), heading("h2", "EXT. PIER - DAY"), line("boat", "action", "The boat drifts."),
    line("who", "character", "ADA"), line("say", "dialogue", "Hold on."), heading("h3", "INT. OFFICE - NIGHT"),
  ] });
  if (locked) { numberScenes(a); setSceneNumbersLocked(a, true); }
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1");
  moveScene(b, "h2", null);
  a.insertText("boat", 15, " north");
  b.insertText("say", 8, " Please.");
  b.insertParagraph(b.indexOf("say") + 1, line("gull", "action", "A gull circles."));
  a.applyUpdate(b.encodeState(), "net");
  if (locked) resolveSceneNumberConflicts(a);
  const session = new DocumentSession(a), [pair] = sceneCopies(a);
  assert.ok(pair, "both versions are in the script");
  return { session, doc: a, pair };
}
const read = (doc: ScreenplayDoc) => doc.paragraphs().map((p) => plainText(p.runs));

test("lines of the two copies go together, and only the ones that differ are marked", () => {
  const { pair: { original, copy } } = twoCopies();
  assert.deepEqual(pairLines(original, copy).map(([i, j]) => [original[i]!.type, copy[j]!.type]), [
    ["sceneHeading", "sceneHeading"], ["action", "action"], ["character", "character"], ["dialogue", "dialogue"],
  ]);
  const different = differentLines(original, copy);
  assert.deepEqual(original.filter((p) => different.has(p.id)).map((p) => plainText(p.runs)), ["The boat drifts north.", "Hold on."]);
  assert.deepEqual(onlyIn(copy, original), ["Hold on. Please.", "A gull circles."], "what keeping the first copy would lose");
  assert.deepEqual(onlyIn(original, copy), ["The boat drifts north."], "what keeping the second would");
  assert.deepEqual(onlyIn(original, original), []);
});

test("keeping the first copy takes the second out in one Undo step", () => {
  const { session, doc, pair } = twoCopies(), before = doc.toScript();
  keepCopy(session, pair, "first");
  assert.deepEqual(read(doc), ["EXT. PIER - DAY", "The boat drifts north.", "ADA", "Hold on.", "INT. HALL - DAY", "INT. OFFICE - NIGHT"]);
  assert.equal(sceneCopies(doc).length, 0);
  session.undo.undo();
  assert.deepEqual(doc.toScript(), before);
  assert.equal(sceneCopies(doc).length, 1);
});

test("keeping the second copy keeps the scene's own identity, number and notes at the second place", () => {
  const { session, doc, pair } = twoCopies(true);
  assert.deepEqual(doc.validate(), []);
  const stop = trackSession(session);
  const note = createRecord("note", "Boat", "Which boat?", { anchor: anchorAt(doc, { paragraphId: "boat", offset: 4 }, { paragraphId: "boat", offset: 8 }) });
  const gull = pair.copy.at(-1)!.id;
  const bird = createRecord("note", "Bird", "Why a gull?", { anchor: anchorAt(doc, { paragraphId: gull, offset: 2 }, { paragraphId: gull, offset: 6 }) });
  session.edit(() => { putRecord(doc, note); putRecord(doc, bird); });
  session.undo.stopCapturing();
  const before = doc.toScript(), number = doc.paragraph("h2").sceneNumber;
  assert.equal(number, "2");
  keepCopy(session, pair, "second");
  assert.deepEqual(read(doc), ["INT. HALL - DAY", "INT. OFFICE - NIGHT", "EXT. PIER - DAY", "The boat drifts.", "ADA", "Hold on. Please.", "A gull circles."]);
  assert.deepEqual(doc.paragraphs().slice(2, 6).map((p) => p.id), ["h2", "boat", "who", "say"]);
  assert.deepEqual(doc.scenes().map((s) => s.number), ["1", "3", "2"], "with the number it had, and no OMITTED line");
  assert.deepEqual(doc.validate(), []);
  const anchored = Object.fromEntries(records(doc).map((r) => {
    const place = resolveAnchor(doc, r.anchor);
    return [r.title, place && plainText(doc.paragraph(place.paragraphId).runs).slice(place.from, place.to)];
  }));
  assert.deepEqual(anchored, { Boat: "boat", Bird: "gull" });
  assert.equal(sceneCopies(doc).length, 0);
  session.undo.undo();
  assert.deepEqual(doc.toScript(), before, "one Undo brings both back");
  stop();
});

test("keeping the first copy of a scene with a locked number leaves no OMITTED line, and its notes stay with their words", () => {
  const { session, doc, pair } = twoCopies(true), stop = trackSession(session), other = pair.copy[1]!.id;
  assert.notEqual(pair.copy[0]!.sceneNumber, pair.original[0]!.sceneNumber);
  session.edit(() => putRecord(doc, createRecord("note", "Boat", "Which boat?", { anchor: anchorAt(doc, { paragraphId: other, offset: 4 }, { paragraphId: other, offset: 8 }) })));
  keepCopy(session, pair, "first");
  assert.deepEqual(read(doc), ["EXT. PIER - DAY", "The boat drifts north.", "ADA", "Hold on.", "INT. HALL - DAY", "INT. OFFICE - NIGHT"]);
  assert.deepEqual(doc.scenes().map((s) => s.number), ["2", "1", "3"]);
  assert.equal(resolveAnchor(doc, records(doc)[0]!.anchor)?.paragraphId, "boat");
  stop();
});

test("with three versions, keeping the second of a pair leaves the third to compare with it", () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    heading("h1", "INT. HALL - DAY"), heading("h2", "EXT. PIER - DAY"), line("boat", "action", "The boat drifts."), heading("h3", "INT. OFFICE - NIGHT"), heading("h4", "EXT. ROAD - NIGHT"),
  ] });
  const b = ScreenplayDoc.fromUpdate(a.encodeState()), c = ScreenplayDoc.fromUpdate(a.encodeState());
  moveScene(a, "h2", "h1"); moveScene(b, "h2", "h4"); moveScene(c, "h2", null);
  b.insertText("boat", 15, " north");
  c.insertText("boat", 15, " south");
  a.applyUpdate(b.encodeState(), "net");
  a.applyUpdate(c.encodeState(), "net");
  const session = new DocumentSession(a), north = sceneCopies(a).find((pair) => plainText(pair.copy[1]!.runs).includes("north"))!;
  keepCopy(session, north, "second");
  assert.deepEqual(read(a), ["INT. HALL - DAY", "INT. OFFICE - NIGHT", "EXT. PIER - DAY", "The boat drifts north.", "EXT. ROAD - NIGHT", "EXT. PIER - DAY", "The boat drifts south."]);
  const left = sceneCopies(a);
  assert.equal(left.length, 1);
  assert.equal(left[0]!.original[0]!.id, "h2");
});
