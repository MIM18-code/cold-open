// What a production office learns from each kind of edit: the FDX it is sent, and the comparison with the last draft.
// The script and the edits are the ones docs/backlot-beta-43.md was tested with.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CAST_FIELD_PREFIX, ScreenplayDoc, applyTag, backlotChanges, castChanges, characterPresence, moveScene, omitScene, omittedParagraphs, paginate, parseFdx, plainText, printedTagPlacements,
  productionSnapshot, renameSilentCast, sceneSummaries, setSilentCast, tagDefinitions, unomitScene, withCastNames, writeBacklotFdx, writeFdx, writeFountain, type BacklotBaseline, type Paragraph, type Script,
} from "../src/index.ts";

const line = (id: string, type: Paragraph["type"], text: string, more: Partial<Paragraph> = {}): Paragraph => ({ id, type, runs: [{ text }], ...more });
const heading = (number: string, text: string) => line(`s${number}`, "sceneHeading", text, { sceneId: `s${number}`, sceneNumber: number });
const script = (action = "A brass key turns."): Script => ({ titlePage: [], paragraphs: [
  heading("10", "INT. HALL - DAY"), line("a10", "action", action),
  heading("20", "INT. STAIRS - DAY"), line("a20", "action", "Dust settles."),
  heading("30", "EXT. YARD - DAY"), line("c30", "character", "JO"), line("d30", "dialogue", "Hi."),
] });

/** Edits the script, then gives what the file says once read back and what the comparison with the draft before reports. */
function send(edit: (doc: ScreenplayDoc) => void, before = script()) {
  const doc = ScreenplayDoc.fromScript(before);
  const snapshot = () => { const now = withCastNames(doc.toScript(), doc); return productionSnapshot(now, paginate(now)); };
  const baseline: BacklotBaseline = { ...snapshot(), projectId: "film", sentAt: "2026-12-24T00:00:00Z" };
  assert.deepEqual(baseline.scenes.map((scene) => [scene.number, scene.eighths]), [["10", 1], ["20", 1], ["30", 1]]);
  doc.ydoc.transact(() => edit(doc));
  const now = withCastNames(doc.toScript(), doc), file = parseFdx(writeBacklotFdx(now, paginate(now)));
  const changes = backlotChanges(baseline, snapshot()).scenes;
  assert.deepEqual(backlotChanges(baseline, productionSnapshot(file)).scenes, changes, "the file and the live script say the same");
  return {
    file, changes: changes.map(({ sceneId, kinds, textChanged }) => ({ sceneId, kinds, ...(textChanged ? { textChanged } : {}) })),
    cast: changes.flatMap(({ before, after }) => castChanges(before!, after!)),
    scenes: sceneSummaries(file).map(({ number, characters, silent }) => ({ number, characters, silent })),
  };
}
const unchanged = [{ number: "10", characters: [], silent: [] }, { number: "20", characters: [], silent: [] }, { number: "30", characters: ["JO"], silent: [] }];

test("Jo added to scene 10 without a line", () => {
  const sent = send((doc) => setSilentCast(doc, "s10", "JO", true));
  assert.deepEqual(sent.scenes, [{ number: "10", characters: [], silent: ["JO"] }, ...unchanged.slice(1)]);
  assert.deepEqual(sent.changes, [{ sceneId: "s10", kinds: ["characters"] }]);
  assert.deepEqual(sent.cast, [{ name: "JO", from: null, to: "silent" }]);
});

test("Jo's jacket hangs in scene 10 and Jo is marked absent", () => {
  const jacket = script("Jo's jacket hangs on the door.");
  const where = (file: Script) => characterPresence(file).find((row) => row.name === "JO")!.scenes.map((scene) => scene.how);
  assert.deepEqual(where(send(() => {}, jacket).file), ["named", "speaks"], "a mention, until the writer says");
  const sent = send((doc) => setSilentCast(doc, "s10", "JO", false), jacket);
  assert.deepEqual(where(sent.file), ["speaks"]);
  assert.deepEqual(sent.file.paragraphs[0]!.silentCast, { JO: false });
  assert.deepEqual(sent.scenes, unchanged);
  assert.deepEqual(sent.changes, [{ sceneId: "s10", kinds: ["characters"] }]);
  assert.deepEqual(sent.cast, [{ name: "JO", from: null, to: "absent" }]);
});

/** Final Draft's notes on her arc in scene 10 are under JO SMITH, whom the writer joined to JO, who is not there. */
function joinedAway(action: string): ScreenplayDoc {
  const before = script(action);
  before.paragraphs[0]!.fdx = parseFdx(`<FinalDraft><Content><Paragraph Type="Scene Heading"><SceneProperties><SceneArcBeats><CharacterArcBeat Name="JO SMITH"><Paragraph><Text>She wants it back.</Text></Paragraph></CharacterArcBeat></SceneArcBeats></SceneProperties><Text>X</Text></Paragraph></Content></FinalDraft>`).paragraphs[0]!.fdx;
  const doc = ScreenplayDoc.fromScript(before);
  doc.meta.set(`${CAST_FIELD_PREFIX}["c30","name"]`, "JO");
  doc.meta.set(`${CAST_FIELD_PREFIX}["c30","alias.JO SMITH"]`, true);
  setSilentCast(doc, "s10", "JO", false);
  return doc;
}

test("Jo is marked absent where Final Draft's notes on her arc are under her full name", () => {
  // With the full name in the action too, and with the notes as the only place it stands.
  for (const action of ["Jo Smith's jacket hangs on the door.", "Jo's jacket hangs on the door."]) {
    const doc = joinedAway(action), live = withCastNames(doc.toScript(), doc), file = parseFdx(writeBacklotFdx(live, paginate(live)));
    for (const now of [live, file, parseFdx(writeBacklotFdx(file, paginate(file)))]) {
      assert.deepEqual(now.castNames, { "JO SMITH": "JO" });
      const { characters, silent, absent } = productionSnapshot(now, paginate(now)).scenes[0]!;
      assert.deepEqual({ characters, silent, absent }, { characters: [], silent: [], absent: ["JO"] });
    }
    assert.match(JSON.stringify(file.paragraphs[0]!.fdx), /She wants it back/, "her notes stay in the file");
  }
});

test("Jo stays absent from a scene that was omitted, saved and restored", () => {
  const doc = joinedAway("Jo Smith's jacket hangs on the door.");
  // The full name stands in another scene too, so the file carries it.
  setSilentCast(doc, "s20", "JO SMITH", true);
  omitScene(doc, "s10");
  const again = ScreenplayDoc.fromScript(parseFdx(writeFdx(withCastNames(doc.toScript(), doc))));
  assert.ok(unomitScene(again, again.paragraphs()[0]!.id));
  const { silent, absent } = productionSnapshot({ ...again.toScript(), castNames: { "JO SMITH": "JO" } }).scenes[0]!;
  assert.deepEqual({ silent, absent }, { silent: [], absent: ["JO"] });
});

test("a mark follows a rename to a name that ends in a quote or bracket", () => {
  for (const [typed, name] of [["THE JONES'", "THE JONES"], ["JO (YOUNG)", "JO"]] as const) for (const there of [true, false]) {
    const doc = ScreenplayDoc.fromScript(script("A jacket."));
    setSilentCast(doc, "s10", "JOAN", there);
    renameSilentCast(doc, "JOAN", typed);
    assert.deepEqual(doc.paragraphs()[0]!.silentCast, { [name]: there });
  }
});

test("reading an omitted scene leaves its marks for the next file", () => {
  const doc = ScreenplayDoc.fromScript(script("Jo's jacket hangs on the door."));
  setSilentCast(doc, "s10", "JO", false);
  omitScene(doc, "s10");
  const file = parseFdx(writeFdx(doc.toScript())), heading = file.paragraphs[0]!;
  for (let i = 0; i < 2; i++) assert.deepEqual(omittedParagraphs(heading)[0]!.silentCast, { JO: false });
  writeFountain(file);
  assert.match(writeFdx(file), /ColdOpenNotInScene/);
});

test("a mark an older version left on a heading does not reach the file", () => {
  const doc = ScreenplayDoc.fromScript(script("Jo's jacket hangs on the door."));
  setSilentCast(doc, "s10", "JO", false);
  const marked = parseFdx(writeFdx(doc.toScript())), [first, ...rest] = marked.paragraphs, { silentCast: _, ...old } = first!;
  const properties = old.fdx!.before!.find((node) => node.name === "SceneProperties")!;
  const left = { ...marked, paragraphs: [{ ...old, fdx: { ...old.fdx, before: [{ ...properties, attrs: [...properties.attrs, ["ColdOpenNotInScene", '["JO"]'] satisfies [string, string]] }] } }, ...rest] };
  assert.doesNotMatch(writeFdx(left), /ColdOpenNotInScene/);
  assert.deepEqual(productionSnapshot(parseFdx(writeFdx(left))).scenes, productionSnapshot(left).scenes);
});

test("scene 10 moved after 20", () => {
  const sent = send((doc) => moveScene(doc, "s10", "s30"));
  assert.deepEqual(sent.scenes.map((scene) => scene.number), ["20", "10", "30"]);
  assert.deepEqual(sent.changes, [{ sceneId: "s20", kinds: ["moved"] }, { sceneId: "s10", kinds: ["moved"] }]);
  assert.deepEqual(sent.cast, []);
});

test("the brass key tagged as a prop", () => {
  const sent = send((doc) => applyTag(doc, { paragraphId: "a10", offset: 2 }, { paragraphId: "a10", offset: 11 }, "Props", "brass key"));
  const [placed] = printedTagPlacements(sent.file.paragraphs[1]!);
  assert.deepEqual(tagDefinitions(sent.file).filter((d) => d.number === placed!.number).map((d) => [d.category, d.label]), [["Props", "brass key"]]);
  assert.deepEqual(sent.changes, [{ sceneId: "s10", kinds: ["tags"] }]);
});

test("brass changed to steel", () => {
  const sent = send((doc) => { doc.deleteText("a10", 2, 5); doc.insertText("a10", 2, "steel"); });
  assert.equal(plainText(sent.file.paragraphs[1]!.runs), "A steel key turns.");
  assert.deepEqual(sent.scenes, unchanged);
  assert.deepEqual(sent.changes, [{ sceneId: "s10", kinds: [], textChanged: true }]);
});
