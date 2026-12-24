import assert from "node:assert/strict";
import test from "node:test";
import { plainText, ScreenplayDoc, type Paragraph } from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { applyDialogueDrafts, dialogueDraft, saveDialogueDraft, unappliedDrafts } from "../src/renderer/features/dialogue-desk/drafts.ts";
import { needleRanges, segments, speechAt, transcripts } from "../src/renderer/features/dialogue-desk/transcript.ts";

const p = (id: string, type: Paragraph["type"], text: string, extra: Partial<Paragraph> = {}): Paragraph => ({ id, type, runs: [{ text }], ...extra });
const SCRIPT: Paragraph[] = [
  p("s1", "sceneHeading", "INT. BOATHOUSE - DAY", { sceneNumber: "4" }),
  p("a1", "action", "Rain on the roof."),
  p("m1", "character", "MAE"), p("m1d", "dialogue", "You're late."),
  p("o1", "character", "OTTO (V.O.)"), p("o1p", "parenthetical", "(wet)"), p("o1d", "dialogue", "The road's out."), p("o1e", "dialogue", "Again."),
  p("m2", "character", "MAE (O.S.) (CONT'D)"), p("m2d", "dialogue", "Since when?"), p("m2p", "parenthetical", "(beat)"), p("m2e", "dialogue", "Never mind."),
  p("o2", "character", "OTTO"), p("o2d", "dialogue", "Tuesday."),
  p("n1", "note", "Check the date."),
  p("a2", "action", "She turns away."),
  p("m3", "character", "MAE"), p("m3d", "dialogue", "Close the door."),
  p("a3", "action", "He does."),
  p("m4", "character", "MAE"), p("m4d", "dialogue", "Thanks."),
  p("s2", "sceneHeading", "EXT. DOCK - NIGHT"),
  p("m5", "character", "MAE"), p("m5d", "dialogue", "Otto?"),
  p("s3", "sceneHeading", "INT. CAR - NIGHT"),
  p("o3", "character", "OTTO"), p("o3d", "dialogue", "Mae?"),
];

const outline = (name: string) => transcripts(SCRIPT).get(name)!.map((scene) => [scene.heading, scene.speeches.map((s) =>
  [s.before && `${s.before.speaker ?? ""}: ${s.before.text}`, s.id, s.after && `${s.after.speaker ?? ""}: ${s.after.text}`])]);

test("a transcript gives each speech the action or line before it and the next line, once each and inside the scene", () => {
  assert.deepEqual(outline("MAE"), [
    ["4  INT. BOATHOUSE - DAY", [
      [": Rain on the roof.", "m1", "OTTO: The road's out. Again."],
      // Otto's line is already there under the speech above.
      [undefined, "m2", "OTTO: Tuesday."],
      // The next line after this is her own, which follows anyway.
      [": She turns away.", "m3", undefined],
      [": He does.", "m4", undefined],
    ]],
    ["EXT. DOCK - NIGHT", [[undefined, "m5", undefined]]],
  ]);
});

test("a speech keeps its parentheticals, separate stretches of dialogue and voice extension", () => {
  const speech = transcripts(SCRIPT).get("MAE")![0]!.speeches[1]!;
  assert.equal(speech.extension, "(O.S.)");
  assert.deepEqual(speech.lines.map(({ id, spoken }) => [id, spoken]), [["m2d", true], ["m2p", false], ["m2e", true]]);
});

test("cues without dialogue are left out and dialogue before any scene has its own group", () => {
  const all = transcripts([p("c", "character", "MAE"), p("a", "action", "Nothing."), p("c2", "character", "OTTO"), p("d", "dialogue", "Hm.")]);
  assert.deepEqual([...all.keys()], ["OTTO"]);
  assert.equal(all.get("OTTO")![0]!.heading, "Before the first scene");
});

test("the caret names its speech from any of its lines", () => {
  assert.deepEqual(speechAt(SCRIPT, "m2p"), { id: "m2", character: "MAE" });
  assert.equal(speechAt(SCRIPT, "a2"), undefined);
  assert.equal(speechAt(SCRIPT, null), undefined);
});

test("typed text matches anywhere in either apostrophe style, and runs are cut around it", () => {
  const found = (text: string, needle: string) => needleRanges(text, { text: needle }).map(({ from, to }) => text.slice(from, to));
  assert.deepEqual(found("It’s late. IT'S LATER.", "it's late"), ["It’s late", "IT'S LATE"]);
  assert.deepEqual(found("What? (no) a-b.", "? (no) a-b."), ["? (no) a-b."]);
  assert.deepEqual(found("anything", "  "), []);
  assert.deepEqual(segments([{ text: "ab" }, { text: "cd", bold: true }], [{ from: 1, to: 3 }]).map(({ text, found: hit }) => [text, hit]),
    [["a", false], ["b", true], ["c", true], ["d", false]]);
});

const session = () => new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: structuredClone(SCRIPT) }));
const text = (s: DocumentSession, id: string) => plainText(s.doc.paragraph(id).runs);

test("applying a speech's drafts is one undo step that brings the drafts back, and keeps formatting around the change", () => {
  const s = session();
  try {
    s.doc.format("m2d", 6, 4, { italic: true });
    s.undo.clear();
    saveDialogueDraft(s, "m2d", "Since when?", "And since when?");
    saveDialogueDraft(s, "m2e", "Never mind.", "Forget it.");
    assert.deepEqual([...unappliedDrafts(s).keys()].sort(), ["m2d", "m2e"]);
    applyDialogueDrafts(s, [{ paragraphId: "m2d" }, { paragraphId: "m2e" }, { paragraphId: "m1d" }]);
    assert.equal(text(s, "m2d"), "And since when?");
    assert.deepEqual(s.doc.paragraph("m2d").runs.filter((run) => run.italic).map((run) => run.text), ["when"]);
    assert.equal(text(s, "m2e"), "Forget it.");
    assert.equal(unappliedDrafts(s).size, 0);
    s.undo.undo();
    assert.equal(text(s, "m2d"), "Since when?");
    assert.equal(text(s, "m2e"), "Never mind.");
    assert.equal(dialogueDraft(s, "m2e")?.text, "Forget it.");
    s.undo.redo();
    assert.equal(text(s, "m2e"), "Forget it.");
  } finally { s.destroy(); }
});

test("a line that changed after its draft was started stops the whole speech from being applied", () => {
  const s = session();
  try {
    saveDialogueDraft(s, "m2d", "Since when?", "And since when?");
    saveDialogueDraft(s, "m2e", "Never mind.", "Forget it.");
    s.edit(() => s.doc.replaceText("m2e", 0, 5, "Don't"));
    assert.throws(() => applyDialogueDrafts(s, [{ paragraphId: "m2d" }, { paragraphId: "m2e" }]), /script changed/);
    assert.equal(text(s, "m2d"), "Since when?");
    assert.equal(unappliedDrafts(s).size, 2);
    s.setReadOnly(true);
    assert.throws(() => applyDialogueDrafts(s, [{ paragraphId: "m2d" }]), /read-only/);
  } finally { s.destroy(); }
});
