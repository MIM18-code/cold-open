// Other names the writer confirmed, for readers of a document and for readers of the FDX it makes.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CAST_FIELD_PREFIX, DEFAULT_EXTRAS, ScreenplayDoc, applyTextEdits, characterReport, namesInUse, omitScene, otherNames, paginate, parseFdx, parseFountain, sidesScript, withCastNames, writeBacklotFdx, writeFdx,
} from "../src/index.ts";

const SCRIPT = `INT. KITCHEN - DAY

DANA REYES (30s) waits by the door.

DANA
Well?

EXT. YARD - DAY

THE VOICE
Who is there?
`;
const field = (id: string, name: string) => `${CAST_FIELD_PREFIX}${JSON.stringify([id, name])}`;

function joined(): ScreenplayDoc {
  const doc = ScreenplayDoc.fromScript(parseFountain(SCRIPT));
  const cue = doc.paragraphs().find((p) => p.type === "character")!.id;
  // As the app writes them, with a voice only the app knows.
  for (const [key, value] of [["name", "DANA"], ["alias.DANA REYES", true], ["alias.THE VOICE", true], ["alias.DEE", true], ["voice.qwen", "low"]] as const) doc.meta.set(field(cue, key), value);
  return doc;
}

test("other names come from the document's stored cast", () => {
  const doc = joined();
  assert.deepEqual(Object.fromEntries(otherNames(doc)), { "DANA REYES": "DANA", "THE VOICE": "DANA", DEE: "DANA" });
  assert.equal(otherNames(doc), otherNames(doc));
  assert.equal(otherNames(ScreenplayDoc.fromScript(parseFountain(SCRIPT))).size, 0);
});

test("a name typed over on its only cue joins nobody", () => {
  const doc = joined(), voice = doc.paragraphs().filter((p) => p.type === "character")[1]!;
  doc.meta.delete(field(doc.paragraphs().find((p) => p.type === "character")!.id, "alias.THE VOICE"));
  // THE VOICE has a voice of its own in the reader, then the cue is retyped and someone else is called THE VOICE.
  for (const [key, value] of [["name", "THE VOICE"], [`cue.${voice.id}`, true], ["voice.qwen", "high"]] as const) doc.meta.set(field(voice.id, key), value);
  applyTextEdits(doc, [{ paragraphId: voice.id, from: 0, to: 9, text: "MARLA", kind: "cue" }]);
  assert.deepEqual(Object.fromEntries(otherNames(doc)), { "DANA REYES": "DANA", DEE: "DANA" });
});

test("the names that stand in the script go through FDX and the handoff", () => {
  const doc = joined(), script = withCastNames(doc.toScript(), doc);
  const castNames = { "DANA REYES": "DANA", "THE VOICE": "DANA" };
  assert.deepEqual(script.castNames, castNames);
  for (const xml of [writeFdx(script), writeBacklotFdx(script, paginate(script)), writeFdx(parseFdx(writeFdx(script)))]) {
    const back = parseFdx(xml);
    assert.deepEqual(back.castNames, castNames);
    // One place only, so a change is never written beside what the file said before.
    assert.doesNotMatch(JSON.stringify(back.fdx), /ColdOpenNames/);
    assert.deepEqual(characterReport(back, null, new Map(Object.entries(back.castNames!))).map((row) => [row.name, row.speeches, row.scenes]), [["DANA", 2, 2]]);
  }
  const yard = doc.scenes()[1]!.sceneId;
  assert.deepEqual(withCastNames(sidesScript(doc.toScript(), [yard]), doc).castNames, { "THE VOICE": "DANA" });
});

test("a name that stands only in an omitted scene goes through the file, for when the scene comes back", () => {
  const doc = joined();
  omitScene(doc, doc.scenes()[0]!.sceneId);
  assert.deepEqual(namesInUse(otherNames(doc), doc.paragraphs()), ["DANA REYES", "THE VOICE"]);
  assert.deepEqual(parseFdx(writeFdx(withCastNames(doc.toScript(), doc))).castNames, { "DANA REYES": "DANA", "THE VOICE": "DANA" });
});

test("a script with no other names writes the same file as before", () => {
  const doc = ScreenplayDoc.fromScript(parseFountain(SCRIPT)), script = doc.toScript();
  assert.equal(withCastNames(script, doc), script);
  assert.match(writeFdx(script), /<FinalDraft DocumentType="Script" Template="No" Version="5">/);
  const source = parseFdx(writeFdx({ ...script, fdx: { ...DEFAULT_EXTRAS, rootAttrs: [["DocumentType", "Script"], ["Template", "No"], ["Version", "6"]] } }));
  assert.equal("castNames" in source, false);
  assert.equal(writeFdx(source), writeFdx(parseFdx(writeFdx(source))));
});

test("names in a file edited by hand lead to one main name or are left out", () => {
  const plain = writeFdx(parseFountain(SCRIPT));
  const read = (value: string) => parseFdx(plain.replace("<FinalDraft ", `<FinalDraft ColdOpenNames="${value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}" `));
  for (const value of ["", "{", "null", "7", '["A","B"]', "{}", '{"A":1,"B":null,"C":["D"],"":"E","F":"","G":"g (V.O.)"}', '{"A":"B","B":"A"}', JSON.stringify({ A: "X".repeat(161) }), "[".repeat(100_000)]) {
    const script = read(value);
    assert.equal(script.castNames, undefined, value.slice(0, 40));
    assert.equal(writeFdx(script), plain);
  }
  assert.deepEqual(read('{"young  jo":"Jo (V.O.)","JO":"JOAN","IN":"A","A":"B","B":"A"}').castNames, { JO: "JOAN", "YOUNG JO": "JOAN" });
  const odd = read('{"__proto__":"JO","constructor":"JO"}').castNames!;
  assert.deepEqual(Object.entries(odd), [["CONSTRUCTOR", "JO"], ["__PROTO__", "JO"]]);
  assert.equal(Object.getPrototypeOf(odd), Object.prototype);
  const chain = Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`N${i}`, `N${i + 1}`]));
  const many = read(JSON.stringify(chain)).castNames!;
  assert.equal(Object.keys(many).length, 500);
  assert.deepEqual(new Set(Object.values(many)), new Set(["N500"]));
});
