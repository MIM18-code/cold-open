import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  changeScriptNote, lockPages, moveScene, newRevisionSet, omittedHeading, pageLocks, paginate,
  parseFdx, plainText, revisedRanges, ScreenplayDoc, scriptNotes, setSceneNumbersLocked, updateRevisionState, writeFdx,
  type ElementType, type Paragraph,
} from "@screenplay/engine";
import { DocumentSession, ReadOnlyError } from "../src/renderer/core/session.ts";
import { applyRewrite, beginRewrite, resumePoints, rewriteHeading, rewriteSession, suggestedResume } from "../src/renderer/features/scene-rewrite/model.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";

const line = (id: string, type: ElementType, text: string): Paragraph => ({ id, type, runs: text ? [{ text }] : [] });
const heading: Paragraph = {
  ...line("h", "sceneHeading", "INT. HALL - DAY"), sceneNumber: "8A", sceneId: "hall",
  fdx: { before: [{ name: "SceneProperties", attrs: [["Color", "#eeeeee"]], children: [] }] },
};
const body = [
  line("a", "action", "Three sharp knocks."), line("c", "character", "MAE"), line("p", "parenthetical", "(quietly)"),
  line("d", "dialogue", "Let me in."), line("b", "action", "The lock clicks."),
];
const next = [{ ...line("h2", "sceneHeading", "EXT. ROOF - DAY"), sceneNumber: "9", sceneId: "roof" }, line("r", "action", "Rain.")];
const rewritten = [heading, line("new", "action", "Glass shatters.")];
const make = (paragraphs = [heading, ...body, ...next]) => new DocumentSession(
  ScreenplayDoc.fromScript({ titlePage: [{ key: "Title", values: ["The Hall"] }], paragraphs }), { name: "The Hall" });
const texts = (s: DocumentSession) => s.doc.paragraphs().map(p => plainText(p.runs));

test("a new draft has the numbered heading, a blank Action, and the script's SmartType lists without its title or production data", () => {
  const source = make(), before = source.script();
  const { seed } = beginRewrite(source, "h", { names: ["JAY"], excluded: ["BO"] });
  const draft = rewriteSession(seed);
  const [h, action] = draft.doc.paragraphs();
  assert.deepEqual(texts(draft), ["INT. HALL - DAY", ""]);
  assert.equal(h?.sceneNumber, "8A");
  assert.notEqual(h?.id, "h");
  assert.equal(h?.fdx, undefined);
  assert.equal(action?.type, "action");
  assert.deepEqual(draft.script().titlePage, []);
  assert.deepEqual(seed.smartType, { names: ["JAY", "MAE"], excluded: ["BO"], locations: ["HALL", "ROOF"] });
  assert.equal(draft.dirty, false);
  assert.equal(draft.path, null);
  draft.edit(() => draft.doc.insertText(action!.id, 0, "Knock."));
  assert.deepEqual(source.script(), before);
  assert.equal(source.dirty, false);
});

test("a full rewrite leaves the original heading, synopsis, notes and following scene intact, with independent Undo and Redo", () => {
  const s = make([heading, line("sy", "synopsis", "The visit"), ...body.slice(0, 2), line("aside", "note", "Keep quiet"), ...body.slice(2), ...next]);
  s.edit(() => s.doc.insertText("a", 0, "Suddenly, "));
  const before = s.script(), { target } = beginRewrite(s, "h", {});
  const changed = [{ ...line("other", "action", "Glass shatters."), runs: [{ text: "Glass", bold: true as const }, { text: " shatters." }] }, line("r", "action", "")];
  applyRewrite(s, target, { paragraphs: [heading, ...changed], resumeAt: null });
  const after = s.script();
  assert.deepEqual(texts(s), ["INT. HALL - DAY", "The visit", "Glass shatters.", "Keep quiet", "EXT. ROOF - DAY", "Rain."]);
  assert.deepEqual(after.paragraphs[0], before.paragraphs[0]);
  assert.deepEqual(after.paragraphs[2]!.runs, changed[0]!.runs);
  assert.deepEqual(after.paragraphs.slice(-2), before.paragraphs.slice(-2));
  assert.equal(s.undo.undoStack.length, 2);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  s.undo.redo();
  assert.deepEqual(s.script(), after);
});

test("a partial rewrite keeps the original speech, tags and anchored notes in place", () => {
  const s = make();
  s.edit(() => {
    s.doc.formatRuns("d", 0, 3, { "fdx:TagNumber": "22" });
    changeScriptNote(s.doc, null, { text: "Stay outside", author: "J", color: "" }, {
      from: { paragraphId: "d", offset: 0 }, to: { paragraphId: "d", offset: 3 },
    });
  });
  const { target, seed } = beginRewrite(s, "h", {});
  assert.deepEqual(seed.annotated, ["d"]);
  assert.deepEqual(resumePoints(seed.original).map(p => p.id), ["c", "b"]);
  const before = s.doc.paragraphs();
  assert.throws(() => applyRewrite(s, target, { paragraphs: rewritten, resumeAt: "d" }), /continue/);
  applyRewrite(s, target, { paragraphs: rewritten, resumeAt: "c" });
  assert.deepEqual(s.doc.paragraphs().slice(2), before.slice(2));
  assert.deepEqual(scriptNotes(s.doc)[0]?.from, { paragraphId: "d", offset: 0 });
  assert.equal(scriptNotes(s.doc)[0]?.state, "anchored");
});

test("neither an act break nor a section and its preamble belong to the preceding scene", () => {
  for (const kind of ["section", "newAct", "endOfAct"] as const) {
    const s = make([heading, ...body, line("break", kind, "Act two"), line("pre", "general", "Music up."), ...next]);
    assert.equal(rewriteHeading(s.doc, "a")?.id, "h");
    assert.equal(rewriteHeading(s.doc, "break"), null);
    assert.equal(rewriteHeading(s.doc, "pre"), null);
    const { target } = beginRewrite(s, "h", {});
    const after = s.doc.paragraphs().slice(6);
    applyRewrite(s, target, { paragraphs: rewritten, resumeAt: null });
    assert.deepEqual(s.doc.paragraphs().slice(2), after);
  }
});

test("the same target follows a moved scene, even with an identical heading elsewhere", () => {
  const s = make([heading, ...body, { ...next[0]!, runs: heading.runs }, next[1]!]);
  const { target } = beginRewrite(s, "h", {});
  s.edit(() => moveScene(s.doc, "hall", null));
  applyRewrite(s, target, { paragraphs: rewritten, resumeAt: null });
  assert.deepEqual(texts(s), ["INT. HALL - DAY", "Rain.", "INT. HALL - DAY", "Glass shatters."]);
});

test("a new heading or an empty draft cannot erase the original, even via a forged request", () => {
  const s = make(), before = s.script(), { target } = beginRewrite(s, "h", {});
  for (const paragraphs of [
    [], [heading], [heading, line("x", "action", "   ")], [heading, line("x", "note", "Try again")],
    [line("h", "action", "Not a heading."), ...body], [...rewritten, ...next], [...rewritten, line("x", "newAct", "Act I")],
    [...rewritten, line("x", "section", "Part II")], [{ ...heading, runs: [] }, ...body],
  ]) {
    assert.throws(() => applyRewrite(s, target, { paragraphs, resumeAt: null }));
    assert.deepEqual(s.script(), before);
    assert.equal(s.dirty, false);
  }
});

test("read-only, omitted, deleted, edited or switched sources never take the rewrite", () => {
  const s = make(), { target } = beginRewrite(s, "h", {});
  const apply = (session = s) => applyRewrite(session, target, { paragraphs: rewritten, resumeAt: null });
  assert.throws(() => apply(make()), /no longer open/);
  s.setReadOnly(true);
  assert.throws(() => beginRewrite(s, "h", {}), ReadOnlyError);
  assert.throws(() => apply(), ReadOnlyError);
  s.setReadOnly(false);
  s.edit(() => s.doc.insertText("b", 0, "Careful. "));
  const edited = s.script();
  assert.throws(() => apply(), /scene changed/);
  assert.deepEqual(s.script(), edited);
  s.edit(() => s.doc.deleteParagraph("h"));
  assert.throws(() => apply(), /removed/);
  assert.equal(rewriteHeading(s.doc, "a"), null);
  const omitted = make([{ id: "omitted", ...omittedHeading("8A", "hall", [heading, ...body]) }, ...next]);
  assert.equal(rewriteHeading(omitted.doc, "omitted"), null);
  assert.throws(() => beginRewrite(omitted, "omitted", {}), /omitted/);
});

test("a changed heading retains its ID and scene properties, while a pasted dual block gets fresh IDs", () => {
  const dual: Paragraph[] = [line("c", "character", "MAE"), line("d", "dialogue", "Stop!"), line("o", "character", "JAY"), line("z", "dialogue", "Go!")];
  dual.forEach((p, i) => p.dual = { block: "both", side: i < 2 ? 1 : 2 });
  const s = make([heading, body[0]!, ...dual, ...next]);
  const { seed, target } = beginRewrite(s, "h", {});
  assert.deepEqual(resumePoints(seed.original).map(p => p.id), ["c"]);
  const changed = line("temp", "sceneHeading", "INT. HALL - NIGHT");
  const revised = dual.map(p => p.id === "d" ? { ...p, runs: [{ text: "Slow down!" }] } : p);
  applyRewrite(s, target, { paragraphs: [changed, ...revised], resumeAt: null });
  assert.deepEqual(s.doc.paragraph("h"), { ...heading, runs: changed.runs });
  const added = s.doc.paragraphs().slice(1, 5);
  assert.equal(new Set(added.map(p => p.dual?.block)).size, 1);
  assert.notEqual(added[0]!.dual?.block, "both");
  assert.deepEqual(added.map(p => p.dual?.side), [1, 1, 2, 2]);
  for (const p of dual) assert.equal(s.doc.has(p.id), false);
});

test("a new speaker saying the same words does not keep a deleted speaker's line or tags", () => {
  const s = make([heading, ...body.slice(0, 4), ...next]);
  s.edit(() => s.doc.formatRuns("d", 0, 3, { "fdx:TagNumber": "5" }));
  const { target, seed } = beginRewrite(s, "h", {});
  const other = [line("new-cue", "character", "JAY"), ...body.slice(2, 4)];
  assert.equal(suggestedResume(seed.original, other), null);
  applyRewrite(s, target, { paragraphs: [heading, ...other], resumeAt: null });
  assert.equal(s.doc.has("d"), false);
  assert.deepEqual(s.doc.paragraphs()[3]!.runs, [{ text: "Let me in." }]);
});

test("the same draft is a no-op, and a heading edit can keep the entire body", () => {
  const s = make(), before = s.doc.paragraphs();
  const { target } = beginRewrite(s, "h", {});
  assert.throws(() => applyRewrite(s, target, { paragraphs: [heading, ...body], resumeAt: null }), /already match/);
  assert.equal(s.dirty, false);
  const changed = { ...heading, runs: [{ text: "INT. HALL - DAY", bold: true as const }] };
  applyRewrite(s, target, { paragraphs: [changed, ...body], resumeAt: null });
  assert.deepEqual(s.doc.paragraph("h"), changed);
  assert.deepEqual(s.doc.paragraphs().slice(1), before.slice(1));
});

test("a numbered draft with locked pages keeps its locks and revision marks follow Undo", () => {
  const s = make();
  setSceneNumbersLocked(s.doc, true);
  lockPages(s.doc, paginate(s.script()));
  updateRevisionState(s.doc, state => {
    const set = newRevisionSet(state);
    return { sets: [set], currentSetId: set.id, tracking: true };
  });
  const stop = trackSession(s), before = s.script();
  const { target } = beginRewrite(s, "h", {});
  applyRewrite(s, target, { paragraphs: rewritten, resumeAt: null });
  assert.deepEqual(s.doc.scenes().map(sc => sc.number), ["8A", "9"]);
  assert.equal(pageLocks(s.doc)?.[0]?.paragraphId, "h");
  assert.equal(revisedRanges(s.doc.paragraphs()[1]!)[0]?.setId, "1");
  s.undo.undo();
  assert.deepEqual(s.script(), before);
  stop();
});

test("an exact, unique final speech suggests the next line, leaving the matching text and its tags untouched", () => {
  const s = make();
  s.edit(() => s.doc.formatRuns("d", 0, 3, { "fdx:TagNumber": "5" }));
  const { seed, target } = beginRewrite(s, "h", {});
  const sameSpeech = [line("cue", "character", "MAE"), line("paren", "parenthetical", "(quietly)"), line("words", "dialogue", "Let me in.")];
  const paragraphs = [...rewritten, ...sameSpeech];
  const resumeAt = suggestedResume(seed.original, paragraphs.slice(1));
  assert.equal(resumeAt, "b");
  assert.equal(suggestedResume(seed.original, [line("who", "character", "MAX"), ...sameSpeech.slice(1)]), null);
  assert.equal(suggestedResume([...seed.original, ...sameSpeech], sameSpeech), null, "repeated speech is ambiguous");
  const before = s.doc.paragraphs();
  const caret = applyRewrite(s, target, { paragraphs, resumeAt });
  assert.deepEqual(caret, { paragraphId: "d", offset: "Let me in.".length });
  assert.equal(texts(s)[1], "Glass shatters.");
  assert.deepEqual(s.doc.paragraphs().slice(2), before.slice(2));
  s.undo.undo();
  assert.deepEqual(s.doc.paragraphs(), before);
});

test("an empty final scene takes a rewrite without consuming a leading synopsis or the previous scene", () => {
  const s = make([...next, heading, line("sy", "synopsis", "The visit")]);
  const before = s.script(), { target } = beginRewrite(s, "h", {});
  applyRewrite(s, target, { paragraphs: rewritten, resumeAt: null });
  assert.deepEqual(texts(s), ["EXT. ROOF - DAY", "Rain.", "INT. HALL - DAY", "The visit", "Glass shatters."]);
  s.undo.undo();
  assert.deepEqual(s.script(), before);
});

test("a tagged FDX keeps the rest of the script on export and Undo restores the prior XML", () => {
  const file = new URL("../../../docs/guide/sample/Night-Ferry-tagged.fdx", import.meta.url);
  const s = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(readFileSync(file, "utf8"))), { name: "Night Ferry" });
  const before = writeFdx(s.script());
  const { target, seed } = beginRewrite(s, s.doc.paragraphs()[0]!.id, {});
  applyRewrite(s, target, {
    paragraphs: [seed.script.paragraphs[0]!, line("fresh", "action", "The gates lift.")], resumeAt: seed.original[1]!.id,
  });
  const exported = parseFdx(writeFdx(s.script())).paragraphs;
  assert.equal(plainText(exported[1]!.runs), "The gates lift.");
  assert.equal(exported[2]!.runs.find(r => r.text === "flashlight")?.fdx?.TagNumber, "3");
  assert.deepEqual(exported.slice(2), parseFdx(before).paragraphs.slice(2));
  s.undo.undo();
  assert.equal(writeFdx(s.script()), before);
});

test("rewriting a scene with an empty heading and an empty last line keeps the heading and its number", () => {
  const s = make([{ ...heading, runs: [] }, body[0]!, line("blank", "action", ""), ...next]);
  const { target } = beginRewrite(s, "h", {});
  applyRewrite(s, target, { paragraphs: rewritten, resumeAt: null });
  assert.deepEqual(texts(s), ["INT. HALL - DAY", "Glass shatters.", "EXT. ROOF - DAY", "Rain."]);
  assert.deepEqual(s.doc.paragraph("h"), heading);
  s.undo.undo();
  assert.deepEqual(texts(s), ["", "Three sharp knocks.", "", "EXT. ROOF - DAY", "Rain."]);
});
