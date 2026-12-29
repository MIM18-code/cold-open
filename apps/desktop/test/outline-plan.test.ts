import assert from "node:assert/strict";
import { test } from "node:test";
import {
  lockPages, moveScenes, omitScene, outlineOf, paginate, sceneEndAnchor, sceneSummaries, ScreenplayDoc, setSceneNumbersLocked,
  type Paragraph, type Script,
} from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { changes, decide, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";
import { proposals } from "../src/renderer/features/compare/tracked.ts";
import { applySceneMove } from "../src/renderer/features/outline/move.ts";
import { actLengths, destinations, planningLengths, planningOutline, previewSceneMove, selectScenes, targetEighths } from "../src/renderer/features/outline/plan.ts";
import { paginateForPrint, readPrintSettings } from "../src/renderer/features/print/options.ts";

test("page targets accept printed eighths and decimal pages without rounding", () => {
  for (const [value, expected] of [["0", 0], ["1/8", 1], ["24 3/8", 195], [" 24 3 ⁄ 8 ", 195], ["1/2", 4],
    ["22 1/4", 178], ["24.375", 195], ["0,125", 1], [".50", 4], ["12", 96]] as const)
    assert.equal(targetEighths(value), expected, value);
  for (const value of ["", " ", "-1", "2 1/3", "1/0", "1.2", "10.", "2e3", "0.12499999999999999999", "9".repeat(18)])
    assert.equal(targetEighths(value), undefined, value);
});

const section = (id: string, depth = 1): Paragraph => ({ id, type: "section", depth, runs: [{ text: id }] });
const scene = (id: string): Paragraph[] => [
  { id: "heading-" + id, sceneId: id, type: "sceneHeading", runs: [{ text: "INT. " + id + " - DAY" }] },
  { id: "line-" + id, type: "action", runs: [{ text: "Look away. ".repeat(id === "b" ? 200 : 1), italic: true }] },
];
const script = (): Script => ({ titlePage: [], paragraphs: [
  ...scene("intro"), section("One"), ...scene("a"), section("Chase", 2), ...scene("b"),
  section("Two"), ...scene("c"), ...scene("d"), section("Three"),
] });
const intoTwo = { sectionId: "Two", beforeSceneId: "d" };
const ids = (s: Script) => s.paragraphs.map(p => p.id);

test("a noncontiguous move matches the preview, with the same printed eighths and a separate Undo", () => {
  const doc = ScreenplayDoc.fromScript(script());
  const session = new DocumentSession(doc);
  try {
    session.edit(() => doc.insertText("line-b", 0, "Keep this. "));
    const base = session.script();
    const move = previewSceneMove(base, ["b", "intro"], intoTwo);
    assert.deepEqual(move.sceneIds, ["intro", "b"]);
    assert.deepEqual(ids(move.script), ["One", "heading-a", "line-a", "Chase", "Two", "heading-c", "line-c",
      "heading-intro", "line-intro", "heading-b", "line-b", "heading-d", "line-d", "Three"]);
    const pages = (s: Script) => paginateForPrint(s, readPrintSettings({ "print.paper": "a4" }));
    const lengths = (s: Script) => actLengths(s, pages(s));
    const first = lengths(base);
    const scenes = sceneSummaries(base, { pagination: pages(base) });
    assert.equal(first[1]!.eighths, scenes[1]!.eighths + scenes[2]!.eighths);
    assert.equal(first[3]!.eighths, 0);
    const expected = lengths(move.script);
    assert.equal(expected[0]!.eighths, 0);
    assert.ok(expected[1]!.eighths < first[1]!.eighths);
    assert.ok(expected[2]!.eighths > first[2]!.eighths);
    assert.equal(session.script(), base);
    assert.equal(applySceneMove(session, move, false), true);
    assert.deepEqual(session.script(), move.script);
    assert.deepEqual(lengths(session.script()), expected);
    assert.deepEqual(doc.validate(), []);
    session.undo.undo();
    assert.deepEqual(session.script(), base);
  } finally { session.destroy(); doc.ydoc.destroy(); }
});

test("every section end and before-scene choice matches the engine, including empty sections and a nested sequence", () => {
  const base = script();
  const sections = destinations(outlineOf(base));
  assert.equal(sections[1]!.endsIn, "One › Chase");
  for (const { sectionId, sceneIds } of sections) {
    for (const beforeSceneId of [null, ...sceneIds.filter(id => id !== "c")]) {
      const doc = ScreenplayDoc.fromScript(base);
      try {
        const move = previewSceneMove(base, ["c"], { sectionId, beforeSceneId });
        const changed = moveScenes(doc, ["c"], move.beforeId);
        assert.equal(changed, move.script !== base);
        assert.deepEqual(ids(doc.toScript()), ids(move.script));
      } finally { doc.ydoc.destroy(); }
    }
  }
  assert.equal(previewSceneMove(base, ["c"], intoTwo).script, base);
  assert.equal(previewSceneMove(base, ["a"], { sectionId: "One", beforeSceneId: null }).beforeId, "Two");
  assert.equal(previewSceneMove(base, ["a"], { sectionId: null, beforeSceneId: null }).beforeId, "One");
  const plain = { titlePage: [], paragraphs: [...scene("a"), ...scene("b")] };
  assert.deepEqual(ids(previewSceneMove(plain, ["a"], { sectionId: null, beforeSceneId: null }).script),
    ["heading-b", "line-b", "heading-a", "line-a"]);
});

test("missing, repeated, omitted and ambiguous selections are refused before making a preview", () => {
  const base = script();
  for (const ids of [[], ["a", "a"], ["a", "missing"]]) assert.throws(() => previewSceneMove(base, ids, intoTwo), /selection/);
  assert.throws(() => previewSceneMove(base, ["d"], intoTwo), /destination/);
  assert.throws(() => previewSceneMove(base, ["a"], { ...intoTwo, sectionId: "One" }), /destination/);
  assert.throws(() => previewSceneMove(base, ["a"], { ...intoTwo, sectionId: "gone" }), /section is gone/);
  const doc = ScreenplayDoc.fromScript(base);
  try {
    omitScene(doc, "a");
    assert.throws(() => previewSceneMove(doc.toScript(), ["b", "a"], intoTwo), /omitted/);
  } finally { doc.ydoc.destroy(); }
});

test("a new edit, read-only mode, incompatible co-writer or production lock prevents committing a move", () => {
  function refused(prepare: (s: DocumentSession) => void, pattern: RegExp, olderWriter = false, stale = false) {
    const s = new DocumentSession(ScreenplayDoc.fromScript(script()));
    try {
      if (!stale) prepare(s);
      const move = previewSceneMove(s.script(), ["a"], intoTwo);
      if (stale) prepare(s);
      const before = s.script();
      assert.throws(() => applySceneMove(s, move, olderWriter), pattern);
      assert.equal(s.script(), before);
    } finally { s.destroy(); s.doc.ydoc.destroy(); }
  }
  refused(s => s.edit(() => s.doc.insertText("line-a", 0, "Wait. ")), /script changed/, false, true);
  refused(s => s.setReadOnly(true), /read-only/);
  refused(() => {}, /co-writer/, true);
  refused(s => s.edit(() => lockPages(s.doc, paginate(s.script()))), /Unlock Pages/);
  refused(s => s.edit(() => setSceneNumbersLocked(s.doc, true)), /Lock Scene Numbers/);
  refused(s => s.edit(() => s.doc.setField("heading-c", "sceneNumber", "5")), /Remove Scene Numbers/);
});

test("a range only adds or removes visible scenes and keeps unrelated selections", () => {
  const visible = ["a", "b", "c", "d"];
  const selected = selectScenes(new Set(["z", "c"]), visible, "a", "c");
  assert.deepEqual(selected, new Set(["a", "b", "c", "z"]));
  assert.deepEqual(selectScenes(selected, visible, "b", "a"), new Set(["c", "z"]));
  assert.deepEqual(selectScenes(selected, visible, "d", "hidden"), new Set(["a", "b", "c", "d", "z"]));
});

test("standalone action stays in its act when the preceding scene moves", () => {
  const base: Script = { titlePage: [], paragraphs: [
    section("One"), ...scene("a"), section("Two"), section("Opening", 2),
    { id: "water", type: "action", runs: [{ text: "A ship slips past. ".repeat(300) }] },
    ...scene("c"), section("Three"), ...scene("d"),
  ] };
  const pages = paginate(base);
  const { scenes, openings } = planningLengths(base, pages);
  assert.ok(openings.get("Opening")! > 8);
  assert.equal(actLengths(base, pages)[1]!.eighths, scenes.get("a"));
  assert.ok(scenes.get("a")! < 4);
  assert.equal(actLengths(base, pages)[2]!.eighths, openings.get("Opening")! + scenes.get("c")!);
  const { script: after } = previewSceneMove(base, ["a"], { sectionId: "Three", beforeSceneId: "d" });
  assert.equal(after.paragraphs.findIndex(p => p.id === "water"), 3);
  const result = actLengths(after, paginate(after));
  assert.equal(result[1]!.eighths, 0);
  assert.ok(result[2]!.eighths > 8 && result[3]!.eighths < 8);
});

test("TV act headings and closing lines stay put in a move, Undo and Reject", () => {
  const marker = (type: "newAct" | "endOfAct", text: string): Paragraph => ({ type, id: text, runs: [{ text }] });
  const draft: Script = { titlePage: [], paragraphs: [
    marker("newAct", "ONE"), ...scene("a"), marker("endOfAct", "END ONE"),
    marker("newAct", "TWO"), section("Chase"), ...scene("b"), marker("endOfAct", "END TWO"),
  ] };
  for (const tracked of [false, true]) {
    const doc = ScreenplayDoc.fromScript(draft);
    const session = new DocumentSession(doc);
    const stop = watchChanges(session, () => "Jo");
    try {
      if (tracked) setTracking(session, true);
      const base = session.script();
      assert.deepEqual(destinations(planningOutline(base)).map(section => section.title),
        ["Before first section", "ONE", "TWO", "TWO › Chase"]);
      const counts = (s: Script) => actLengths(s, paginateForPrint(s, readPrintSettings({})));
      assert.deepEqual(counts(base).map(a => a.title), ["Before first section", "ONE", "TWO"]);
      const move = previewSceneMove(base, ["a"], { sectionId: "TWO", beforeSceneId: null });
      assert.equal(move.beforeId, "END TWO");
      assert.deepEqual(ids(move.script), ["ONE", "END ONE", "TWO", "Chase", "heading-b", "line-b", "heading-a", "line-a", "END TWO"]);
      assert.equal(applySceneMove(session, move, false), true);
      assert.deepEqual(session.script(), move.script);
      assert.deepEqual(counts(session.script()), counts(move.script));
      if (tracked) {
        assert.equal(changes(doc).filter(c => c.move).length, 1);
        assert.equal(proposals(doc)[0]!.move?.wasAfter, "ONE");
        decide(session, changes(doc), "reject");
      } else session.undo.undo();
      assert.deepEqual(ids(session.script()), ids(base));
      assert.deepEqual(doc.validate(), []);
    } finally { stop(); session.destroy(); doc.ydoc.destroy(); }
  }
});

test("a scene that plays on after an act break is not split by a move", () => {
  const marker = (type: "newAct" | "endOfAct", text: string): Paragraph => ({ type, id: text, runs: [{ text }] });
  const line = (id: string, text: string): Paragraph => ({ type: "action", id, runs: [{ text }] });
  const draft = (after: Paragraph): Script => ({ titlePage: [], paragraphs: [
    marker("newAct", "ONE"), ...scene("a"), ...scene("b"), marker("endOfAct", "END ONE"), marker("newAct", "TWO"), after, ...scene("c"),
  ] });
  const base = draft(line("on", "A gun.")), doc = ScreenplayDoc.fromScript(base), before = ids(doc.toScript());
  const [a, b, c] = doc.toScript().paragraphs.filter(p => p.type === "sceneHeading").map(p => p.sceneId ?? p.id);
  assert.throws(() => moveScenes(doc, [b!], a!), /while it crosses an act break/);
  assert.throws(() => moveScenes(doc, [a!], "END ONE"), /Choose a spot before or after/);
  assert.throws(() => previewSceneMove(doc.toScript(), [b!], { sectionId: "ONE", beforeSceneId: a! }), /while it crosses an act break/);
  assert.throws(() => previewSceneMove(doc.toScript(), [a!], { sectionId: "ONE", beforeSceneId: null }), /Choose a spot before or after/);
  assert.deepEqual(ids(doc.toScript()), before);
  // After the scene means after all of it.
  assert.equal(moveScenes(doc, [a!], sceneEndAnchor(doc.toScript(), b!)), true);
  assert.deepEqual(ids(doc.toScript()).slice(3, 8), ["END ONE", "TWO", "on", "heading-a", "line-a"]);
  assert.equal(moveScenes(doc, [c!], a!), true);
  doc.ydoc.destroy();
  // The new act's own FADE IN does not make the scene before it play on.
  const usual = ScreenplayDoc.fromScript(draft(line("fade", "FADE IN:")));
  assert.equal(moveScenes(usual, [b!], a!), true);
  assert.deepEqual(ids(usual.toScript()), ["ONE", "heading-b", "line-b", "heading-a", "line-a", "END ONE", "TWO", "fade", "heading-c", "line-c"]);
  usual.ydoc.destroy();
});
