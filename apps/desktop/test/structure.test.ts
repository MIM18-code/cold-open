import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenplayDoc, moveScenes, moveSection, paginate, parseFountain, plainText } from "@screenplay/engine";

import { dropAnchor, dropWouldMove, flattenOutline, newSectionAnchor, structureOf, writtenScript, type Edge, type ItemRef } from "../src/renderer/features/navigator/structure-model.ts";

const SCRIPT = `INT. COLD OPEN - NIGHT

Wind.

# ACT ONE

= Setup.

INT. OFFICE - DAY

= Nell waits.

NELL
Well?

EXT. YARD - NIGHT

Rain.

# ACT TWO

INT. DINER - DAY

Coffee.
`;

const make = () => ScreenplayDoc.fromScript(parseFountain(SCRIPT));
const headings = (doc: ScreenplayDoc) => doc.scenes().map((s) => s.heading);
const scene = (id: string): ItemRef => ({ kind: "scene", id });
const section = (doc: ScreenplayDoc, title: string): ItemRef => ({
  kind: "section", id: doc.toScript().paragraphs.find((p) => plainText(p.runs) === title)!.id,
});

/** What the views do on a drop, minus the app. */
function drop(doc: ScreenplayDoc, source: ItemRef, target: ItemRef, edge: Edge): void {
  const before = dropAnchor(doc.toScript(), source, target, edge);
  if (source.kind === "scene") moveScenes(doc, [source.id], before);
  else moveSection(doc, source.id, before);
}

test("structureOf gathers summaries, the outline and each paragraph's scene", () => {
  const doc = make();
  const structure = structureOf(doc.toScript());
  assert.equal(structure.summaries.length, 4);
  assert.equal(structure.scenes.get(structure.summaries[1]!.sceneId)!.synopsis, "Nell waits.");
  const office = doc.scenes()[1]!;
  for (const id of office.paragraphIds.slice(0, 4)) assert.equal(structure.sceneOfParagraph(id), office.sceneId);
  // The ACT TWO title belongs to no scene, so moving a scene never drags it along.
  assert.equal(structure.sceneOfParagraph(section(doc, "ACT TWO").id), undefined);
});

test("the empty heading a new script starts with is no scene until it has text, a number or company", () => {
  const blank = { titlePage: [], paragraphs: [{ id: "a", type: "sceneHeading" as const, runs: [] }] };
  assert.deepEqual(writtenScript(blank).paragraphs, []);
  assert.equal(structureOf(blank).summaries.length, 0);
  for (const paragraphs of [
    [{ ...blank.paragraphs[0]!, runs: [{ text: "I" }] }], [{ ...blank.paragraphs[0]!, sceneNumber: "1" }],
    [...blank.paragraphs, { id: "b", type: "action" as const, runs: [] }],
  ]) {
    const script = { ...blank, paragraphs };
    assert.equal(writtenScript(script), script);
  }
});

test("the structure is computed once per script object", () => {
  const script = make().toScript();
  assert.equal(structureOf(script), structureOf(script));
});

test("a new script can use the previous pages without replacing the previous script's structure", () => {
  const doc = make(), before = doc.toScript(), pages = paginate(before);
  const original = structureOf(before, pages);
  doc.insertText(doc.scenes()[1]!.headingId, 0, "I");
  const after = doc.toScript(), interim = structureOf(after, pages);
  assert.equal(interim.summaries[1]!.heading, `I${original.summaries[1]!.heading}`);
  assert.equal(structureOf(before, pages), original);

  const updated = paginate(after);
  assert.equal(structureOf(after, updated).pagination, updated);
  assert.equal(structureOf(after, pages), interim);
});

test("flattenOutline lists sections and scenes in reading order with levels", () => {
  const items = flattenOutline(structureOf(make().toScript()).outline);
  assert.deepEqual(items.map((i) => [i.kind, i.level]), [
    ["scene", 0], ["section", 0], ["scene", 1], ["scene", 1], ["section", 0], ["scene", 1],
  ]);
});

test("dropping a scene on the edges of scenes and sections", () => {
  const doc = make();
  const [, office, yard, diner] = doc.scenes();

  // After Yard, the last scene of Act One, lands before the ACT TWO title.
  drop(doc, scene(office!.sceneId), scene(yard!.sceneId), "after");
  assert.deepEqual(headings(doc), ["INT. COLD OPEN - NIGHT", "EXT. YARD - NIGHT", "INT. OFFICE - DAY", "INT. DINER - DAY"]);
  assert.ok(doc.indexOf(office!.headingId) < doc.indexOf(section(doc, "ACT TWO").id));

  // The lower half of ACT TWO puts a scene first inside it, after the title.
  drop(doc, scene(yard!.sceneId), section(doc, "ACT TWO"), "after");
  assert.deepEqual(headings(doc), ["INT. COLD OPEN - NIGHT", "INT. OFFICE - DAY", "EXT. YARD - NIGHT", "INT. DINER - DAY"]);
  assert.ok(doc.indexOf(yard!.headingId) > doc.indexOf(section(doc, "ACT TWO").id));
  assert.ok(doc.indexOf(yard!.headingId) < doc.indexOf(diner!.headingId));

  // The upper half of ACT ONE puts a scene ahead of the title, out of the act.
  drop(doc, scene(diner!.sceneId), section(doc, "ACT ONE"), "before");
  assert.deepEqual(headings(doc), ["INT. COLD OPEN - NIGHT", "INT. DINER - DAY", "INT. OFFICE - DAY", "EXT. YARD - NIGHT"]);
  assert.ok(doc.indexOf(diner!.headingId) < doc.indexOf(section(doc, "ACT ONE").id));
  assert.deepEqual(doc.validate(), []);
});

test("dropping a section moves it with its scenes", () => {
  const doc = make();
  drop(doc, section(doc, "ACT TWO"), section(doc, "ACT ONE"), "before");
  assert.deepEqual(headings(doc), ["INT. COLD OPEN - NIGHT", "INT. DINER - DAY", "INT. OFFICE - DAY", "EXT. YARD - NIGHT"]);
  // After ACT ONE means after all of its scenes, which is back where it started.
  drop(doc, section(doc, "ACT TWO"), section(doc, "ACT ONE"), "after");
  assert.deepEqual(headings(doc), ["INT. COLD OPEN - NIGHT", "INT. OFFICE - DAY", "EXT. YARD - NIGHT", "INT. DINER - DAY"]);
});

test("dropWouldMove is true only when a drop changes script order", () => {
  const doc = make();
  const script = doc.toScript();
  const [open, office, yard, diner] = doc.scenes();
  const actOne = section(doc, "ACT ONE"), actTwo = section(doc, "ACT TWO");

  // Adjacent scenes in ACT ONE: no-op on the shared boundary, move on the far edge.
  assert.equal(dropWouldMove(script, scene(office!.sceneId), scene(yard!.sceneId), "before"), false);
  assert.equal(dropWouldMove(script, scene(office!.sceneId), scene(yard!.sceneId), "after"), true);
  assert.equal(dropWouldMove(script, scene(yard!.sceneId), scene(office!.sceneId), "after"), false);
  assert.equal(dropWouldMove(script, scene(yard!.sceneId), scene(office!.sceneId), "before"), true);

  // Across a section header: open is right before ACT ONE, office is right after ACT ONE.
  assert.equal(dropWouldMove(script, scene(open!.sceneId), actOne, "before"), false);
  assert.equal(dropWouldMove(script, scene(open!.sceneId), actOne, "after"), true);
  assert.equal(dropWouldMove(script, scene(office!.sceneId), actOne, "after"), false);
  assert.equal(dropWouldMove(script, scene(office!.sceneId), actOne, "before"), true);

  // End of script: moves any scene except the one already last.
  assert.equal(dropWouldMove(script, scene(open!.sceneId), null, "after"), true);
  assert.equal(dropWouldMove(script, scene(diner!.sceneId), null, "after"), false);

  // Sections cannot drop into themselves or before their immediate following section.
  assert.equal(dropWouldMove(script, actOne, scene(office!.sceneId), "before"), false);
  assert.equal(dropWouldMove(script, actOne, actTwo, "before"), false);
  assert.equal(dropWouldMove(script, actOne, actTwo, "after"), true);
});

test("a new section goes before the scene being written, and acts added one after another stay in order", () => {
  const at = (fountain: string, caret: string | null): string | null => {
    const script = parseFountain(fountain), find = (text: string) => script.paragraphs.find((p) => plainText(p.runs) === text)!.id;
    const id = newSectionAnchor(script, caret && find(caret)), i = script.paragraphs.findIndex((p) => (p.sceneId ?? p.id) === id);
    return id && plainText(script.paragraphs[i]!.runs);
  };
  const plain = "FADE IN:\n\nINT. ONE - DAY\n\nWind.\n\nINT. TWO - DAY\n\nRain.\n\nINT. THREE - DAY\n\nSnow.\n";
  assert.equal(at(plain, "Rain."), "INT. TWO - DAY");
  assert.equal(at(plain, "INT. THREE - DAY"), "INT. THREE - DAY");
  // What leads into the first scene goes with it.
  assert.equal(at(plain, "Wind."), "FADE IN:");
  assert.equal(at(plain, "FADE IN:"), "FADE IN:");
  assert.equal(at(plain, null), null);
  // The scene already opens a section, so this is the next one.
  assert.equal(at(plain.replace("INT. TWO", "# Act Two\n\nINT. TWO"), "Rain."), null);
  // Writing on at the end of an outline.
  assert.equal(at(plain.replace("INT. TWO", "# Act Two\n\nINT. TWO"), "Snow."), null);
  assert.equal(at(plain.replace("INT. TWO", "# Act Two\n\nINT. TWO"), "Wind."), "FADE IN:");
});
