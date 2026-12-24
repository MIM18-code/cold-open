import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText, ScreenplayDoc, type Run } from "@screenplay/engine";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { saveDialogueDraft } from "../src/renderer/features/dialogue-desk/drafts.ts";
import { fdxText, fountainText, readSession } from "../src/renderer/features/file/formats.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";
import { anchorAt, createRecord, putRecord, records, swapAlternative, swapSource, RECORD_PREFIX } from "../src/renderer/features/rewrite/records.ts";
import { changes, decide, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

// Observed in a throwaway script written in Final Draft. Current is a position, not an Alt Id.
const sample = `<FinalDraft DocumentType="Script" Version="5"><Content>
  <Paragraph Type="Character" id="mae"><Text>MAE</Text></Paragraph>
  <Paragraph Type="Dialogue" id="first"><Text>Not again.</Text><Alts Current="2"><AltId>1</AltId><AltId>2</AltId></Alts></Paragraph>
  <Paragraph Type="Character" id="dan"><Text>DAN</Text></Paragraph>
  <Paragraph Type="Dialogue" id="last"><Text>Try the gate.</Text><Alts Current="1"><AltId>3</AltId></Alts></Paragraph>
</Content><AltCollection>
  <Alt Id="1"><Paragraph Alignment="Left" id="a"><Text Style="Italic">My ticket?</Text></Paragraph></Alt>
  <Alt Id="2"><Paragraph id="b"><Text>My pass is gone.</Text></Paragraph></Alt>
  <Alt Id="3"><Paragraph id="c"><Text>Check your pocket.</Text></Paragraph></Alt>
</AltCollection></FinalDraft>`;
const open = (xml: string) => readSession({ name: "Sample.fdx", path: "/tmp/Sample.fdx", data: new TextEncoder().encode(xml) });
const alts = (s: DocumentSession) => records(s.doc, "alternative").map(r => [swapSource(s.doc, r).id, r.text]).sort();

test("FDX dialogue keeps the active take, other speakers' takes and formatting through a native save, swap, Undo and re-export", () => {
  const { session, warnings } = open(sample);
  assert.deepEqual(warnings, []);
  const original = [["first", "My pass is gone."], ["first", "My ticket?"], ["last", "Check your pocket."]];
  assert.deepEqual(alts(session), original);
  assert.deepEqual(exchangeLosses(session.doc, "fdx"), []);
  assert.equal(session.dirty, false);
  assert.doesNotMatch(fountainText(session.script()), /ticket|pocket/);
  const s = new DocumentSession(decodeNative(encodeNative(session.doc)).doc);
  const item = records(s.doc, "alternative").find(r => r.text === "My ticket?")!;
  s.edit(() => swapAlternative(s.doc, item));
  assert.equal(s.doc.paragraph("first").runs[0]!.italic, true);
  const output = fdxText(s).xml;
  assert.match(output, /<Alts Current="0">\s*<AltId>2<\/AltId>\s*<AltId>1<\/AltId>/);
  const returned = open(output).session;
  assert.equal(plainText(returned.doc.paragraph("first").runs), "My ticket?");
  assert.deepEqual(alts(returned), [["first", "My pass is gone."], ["first", "Not again."], ["last", "Check your pocket."]]);
  assert.equal((fdxText(returned).xml.match(/<Alt Id=/g) ?? []).length, 3);
  s.undo.undo();
  assert.deepEqual(alts(s), original);
  assert.equal(plainText(s.doc.paragraph("first").runs), "Not again.");
});

test("rejecting a tracked swap restores both takes, even after saving and reopening", () => {
  const s = open(sample).session;
  watchChanges(s, () => "Mae");
  setTracking(s, true);
  const original = alts(s);
  const take = records(s.doc, "alternative").find(r => r.text === "My ticket?")!;
  s.edit(() => swapAlternative(s.doc, take));
  const reopened = new DocumentSession(decodeNative(encodeNative(s.doc)).doc);
  assert.equal(changes(reopened.doc).length, 1);
  decide(reopened, changes(reopened.doc), "reject");
  assert.equal(plainText(reopened.doc.paragraph("first").runs), "Not again.");
  assert.deepEqual(alts(reopened), original);
  assert.match(fdxText(reopened).xml, /<Text Style="Italic">My ticket\?<\/Text>/);
  reopened.undo.undo();
  assert.deepEqual(alts(reopened), alts(s));
  const newer = records(reopened.doc, "alternative").find(r => r.id === take.id)!;
  reopened.edit(() => putRecord(reopened.doc, { ...newer, text: "Wait!" }, newer.revision));
  assert.throws(() => decide(reopened, changes(reopened.doc), "reject"), /alternate/i);
  assert.equal(plainText(reopened.doc.paragraph("first").runs), take.text);
});

test("new attached dialogue alternatives go to FDX, while private drafts, removed takes and non-dialogue wording stay out", () => {
  const s = open(sample).session;
  const old = records(s.doc, "alternative").find(r => r.text === "My ticket?")!;
  const newLine = "This & that <again>.";
  s.edit(() => {
    s.doc.meta.delete(RECORD_PREFIX + old.id);
    putRecord(s.doc, createRecord("alternative", "Another take", newLine, { anchor: anchorAt(s.doc, { paragraphId: "first", offset: 3 }) }));
    const id = s.doc.insertParagraph(0, { type: "action", runs: [{ text: "Wait." }] });
    putRecord(s.doc, createRecord("alternative", "A cut", "Another action.", { anchor: anchorAt(s.doc, { paragraphId: id, offset: 0 }) }));
  });
  saveDialogueDraft(s, "first", "Not again.", "Private draft.");
  assert.ok(exchangeLosses(s.doc, "fdx").length);
  const xml = fdxText(s).xml;
  assert.doesNotMatch(xml, /My ticket|Private draft|Another action/);
  assert.ok(alts(open(xml).session).some(([id, text]) => id === "first" && text === newLine));
  assert.doesNotMatch(JSON.stringify(s.script()), /AltId/);
});

test("a missing take leaves the entire original FDX group intact and editable groups still open", () => {
  const { session, warnings } = open(sample.replace("<AltId>2", "<AltId>77"));
  assert.match(warnings.join(" "), /alternate dialogue/);
  assert.deepEqual(alts(session), [["last", "Check your pocket."]]);
  const xml = fdxText(session).xml;
  assert.match(xml, /<AltId>77<\/AltId>/);
  assert.match(xml, /My ticket\?/);
  assert.match(xml, /My pass is gone/);
});

test("retyping the entire active take after a swap keeps the other lines on that speech", () => {
  const s = open(sample).session;
  const take = records(s.doc, "alternative").find(r => r.text === "My ticket?")!;
  s.edit(() => swapAlternative(s.doc, take));
  s.edit(() => s.doc.replaceText("first", 0, take.text.length, "A new line."));
  const again = open(fdxText(s).xml).session;
  assert.equal(plainText(again.doc.paragraph("first").runs), "A new line.");
  assert.deepEqual(alts(again), [["first", "My pass is gone."], ["first", "Not again."], ["last", "Check your pocket."]]);
});

test("a dangling AltId never picks up another speaker's newly added take", () => {
  const s = open(sample.replace(/<Alt Id="1">.*<\/Alt>/, "")).session;
  s.edit(() => putRecord(s.doc, createRecord("alternative", "Another", "Where is it?", {
    anchor: anchorAt(s.doc, { paragraphId: "last", offset: 0 }),
  })));
  const xml = fdxText(s).xml;
  assert.doesNotMatch(xml, /<Alt Id="1">/);
  assert.match(xml, /<AltId>1<\/AltId>/);
  assert.match(xml, /Where is it\?/);
  assert.ok(exchangeLosses(s.doc, "fdx").some((loss) => loss.kind === "alternative-names"));
  const ids = [...xml.matchAll(/<Paragraph[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test("an empty Current attribute keeps the original FDX group intact and warns", () => {
  const { session, warnings } = open(sample.replace('Current="2"', 'Current=""'));
  assert.match(warnings.join(" "), /alternate dialogue/);
  assert.deepEqual(alts(session), [["last", "Check your pocket."]]);
  assert.match(fdxText(session).xml, /<Alts Current="">/);
});

test("swapping in an alternate written as plain text keeps the formatting of the words both have, as one tracked change", () => {
  for (const type of ["action", "dialogue"] as const) {
    const runs: Run[] = [{ text: "The", underline: true }, { text: " last", italic: true }, { text: " bus never came." }];
    const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "p", type, runs }] }));
    watchChanges(s, () => "Mae");
    s.edit(() => putRecord(s.doc, createRecord("alternative", "", "The last bus never left.", { anchor: anchorAt(s.doc, { paragraphId: "p", offset: 0 }) })));
    setTracking(s, true);
    s.edit(() => swapAlternative(s.doc, records(s.doc, "alternative")[0]!));
    assert.deepEqual(s.doc.paragraph("p").runs, [...runs.slice(0, 2), { text: " bus never left." }]);
    assert.equal(changes(s.doc).length, 1);
    decide(s, changes(s.doc), "reject");
    assert.deepEqual(s.doc.paragraph("p").runs, runs);
    assert.equal(records(s.doc, "alternative")[0]!.text, "The last bus never left.");
  }
});
