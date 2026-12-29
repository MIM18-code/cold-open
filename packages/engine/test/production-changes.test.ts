import test from "node:test";
import assert from "node:assert/strict";
import { BACKLOT_BASELINE, ScreenplayDoc, castChanges, applyTag, omitScene, productionSnapshot, backlotChanges, changedSceneLines, backlotBaseline, isProductionSnapshot, isPhoneProduction, productionChanges, newRevisionSet, updateRevisionState, type Script, type BacklotBaseline } from "../src/index.ts";

const script = (): Script => ({ titlePage: [], paragraphs: [
  { id: "h1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] },
  { id: "a1", type: "action", runs: [{ text: "A red car." }] },
  { id: "c1", type: "character", runs: [{ text: "ADA (V.O.)" }] },
  { id: "d1", type: "dialogue", runs: [{ text: "Hello." }] },
  { id: "h2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "EXT. ROAD - NIGHT" }] },
] });
const baseline = (s = script()): BacklotBaseline => ({ ...productionSnapshot(s), projectId: "project", sentAt: "2026-11-01T00:00:00Z" });

test("unchanged scenes and inserted or removed neighbours do not count as moved", () => {
  const b = baseline(), s = script();
  assert.deepEqual(backlotChanges(b, productionSnapshot(s)).scenes, []);
  s.paragraphs.unshift({ id: "new", type: "sceneHeading", runs: [{ text: "EXT. FIELD - DAY" }] });
  assert.deepEqual(backlotChanges(b, productionSnapshot(s)).scenes.map(s => s.kinds), [["added"]]);
  const removed = script(); removed.paragraphs.splice(0, 4);
  const changes = backlotChanges(b, productionSnapshot(removed));
  assert.deepEqual(changes.scenes[0]!.kinds, ["omitted"]);
  assert.equal(changes.scenes[0]!.after, null);
  assert.equal(changes.baselineSentAt, b.sentAt);
  assert.equal(backlotChanges(null, productionSnapshot(script())).scenes.length, 2);
});

test("same-length prop and dialogue rewrites and printed renumbers reach the schedule check", () => {
  const before = script();
  before.paragraphs[0]!.sceneNumber = "3";
  before.paragraphs[1]!.runs = [{ text: "A flashlight." }];
  const b = baseline(before);
  for (const [index, text] of [[1, "A brass bell."], [3, "Later."]] as const) {
    const after = structuredClone(before);
    after.paragraphs[index]!.runs = [{ text }];
    const changes = backlotChanges(b, productionSnapshot(after)).scenes;
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.sceneId, "s1");
    assert.equal(changes[0]!.textChanged, true);
    assert.equal(changes[0]!.eighthsDelta, 0);
    assert.ok(!JSON.stringify(b).includes("A flashlight."), "the baseline does not store the body text");
    assert.doesNotMatch(JSON.stringify(changes), /bodyHash|lineHashes/, "line fingerprints stay in Cold Open");
    assert.equal(changedSceneLines(after, b, productionSnapshot(after)).get("s1"), text);
  }
  before.paragraphs[0]!.sceneNumber = "3A";
  const renumbered = backlotChanges(b, productionSnapshot(before)).scenes[0]!;
  assert.equal(renumbered.numberChanged, true);
  assert.equal(renumbered.textChanged, undefined);
});

test("body comparison ignores notes and run splitting, and old baselines remain readable", () => {
  const b = baseline(), s = script();
  s.paragraphs[1]!.runs = [{ text: "A red ", bold: true }, { text: "for prep", note: true }, { text: "car." }];
  s.paragraphs.splice(2, 0, { id: "note", type: "note", runs: [{ text: "A private note" }] });
  assert.deepEqual(backlotChanges(b, productionSnapshot(s)).scenes, []);
  delete b.scenes[0]!.bodyHash;
  assert.equal(backlotBaseline(b), b);
  assert.deepEqual(backlotChanges(b, productionSnapshot(s)).scenes, []);
  b.scenes[0]!.bodyHash = "not a fingerprint";
  assert.equal(backlotBaseline(b), null);
});

test("a changed-line excerpt excludes private notes and does not mislabel the line after a deletion", () => {
  const b = baseline(), s = script();
  s.paragraphs[3]!.runs = [{ text: "My " }, { text: "private edit", note: true }, { text: "line." }];
  s.paragraphs.splice(1, 0, { id: "note", type: "note", runs: [{ text: "A private note" }] });
  assert.deepEqual([...changedSceneLines(s, b, productionSnapshot(s))], [["s1", "My line."]]);
  const cut = script();
  cut.paragraphs.splice(1, 1);
  assert.deepEqual([...changedSceneLines(cut, b, productionSnapshot(cut))], [["s1", "Text removed"]]);
  cut.paragraphs[2]!.runs = [{ text: "Goodbye." }];
  assert.deepEqual([...changedSceneLines(cut, b, productionSnapshot(cut))], [["s1", "Goodbye."]]);
  const added = script();
  added.paragraphs.splice(1, 0, { id: "a0", type: "action", runs: [{ text: "A".repeat(240) }] });
  assert.equal(changedSceneLines(added, b, productionSnapshot(added)).get("s1"), "A".repeat(179) + "…");
  b.scenes[0]!.lineHashes = new Array(2 ** 32 - 1);
  assert.equal(backlotBaseline(b), null);
});

test("stable scene identities detect reordering, heading, cast and eighths changes", () => {
  const b = baseline(), s = script();
  s.paragraphs[0]!.runs = [{ text: "INT. KITCHEN - NIGHT" }];
  s.paragraphs[2]!.runs = [{ text: "BOB" }];
  const snapshot = productionSnapshot(s);
  snapshot.scenes[0]!.eighths = b.scenes[0]!.eighths + 3;
  snapshot.scenes.reverse();
  const changed = backlotChanges(b, snapshot).scenes.find(s => s.sceneId === "s1")!;
  assert.deepEqual(changed.kinds, ["moved", "heading", "characters", "length"]);
  assert.deepEqual(changed.before!.characters, ["ADA"]);
  assert.deepEqual(changed.after!.characters, ["BOB"]);
  assert.equal(changed.eighthsDelta, 3);
  assert.equal(changed.position, 2);
});

test("people without a line, or marked not in the scene, count as cast changes", () => {
  const said = (silentCast: Record<string, boolean>, s = script()): Script => { s.paragraphs[0]!.silentCast = silentCast; return s; };
  const change = (from: BacklotBaseline, to: Script) => {
    const scenes = backlotChanges(from, productionSnapshot(to)).scenes;
    assert.deepEqual(scenes.map((s) => [s.sceneId, s.kinds, s.textChanged]), scenes.map(() => ["s1", ["characters"], undefined]));
    return scenes[0] && castChanges(scenes[0].before!, scenes[0].after!).map(({ name, from, to }) => `${name} ${from} ${to}`);
  };
  const b = baseline();
  assert.deepEqual([b.scenes[0]!.characters, b.scenes[0]!.silent, b.scenes[0]!.absent], [["ADA"], [], []]);
  assert.deepEqual(change(b, said({ JO: true })), ["JO null silent"]);
  assert.deepEqual(change(b, said({ JO: false })), ["JO null absent"]);
  assert.deepEqual(change(baseline(said({ JO: true })), said({ JO: false })), ["JO silent absent"]);
  assert.deepEqual(change(baseline(said({ JO: true })), said({})), ["JO silent null"]);
  // A cue in the scene says it already, whatever was said before.
  assert.equal(change(b, said({ ADA: true })), undefined);
  assert.equal(change(b, said({ ADA: false })), undefined);

  // Handoffs up to beta 43 said nothing about them, so nobody can tell whether this is new.
  const old = structuredClone(b);
  for (const scene of old.scenes) { delete scene.silent; delete scene.absent; }
  assert.equal(backlotBaseline(old), old);
  assert.equal(change(old, said({ JO: true, BOB: false })), undefined);
  const recast = said({ JO: true });
  recast.paragraphs[2]!.runs = [{ text: "BOB" }];
  assert.deepEqual(castChanges(old.scenes[0]!, productionSnapshot(recast).scenes[0]!).map((c) => c.name), ["ADA", "BOB"]);
  for (const bad of ["JO", [1], new Array(2)]) {
    assert.equal(isProductionSnapshot({ ...b, scenes: [{ ...b.scenes[0], silent: bad }] }), false);
    assert.equal(isProductionSnapshot({ ...b, scenes: [{ ...b.scenes[0], absent: bad }] }), false);
  }
});

test("joining two names moves nobody, and separating them does", () => {
  const s = script(), castNames = { ADA: "ADELAIDE", "A WOMAN": "ADELAIDE" };
  s.paragraphs[0]!.silentCast = { "A WOMAN": true };
  s.paragraphs[4]!.silentCast = { "A WOMAN": true };
  const before = baseline(s), after = productionSnapshot({ ...s, castNames });
  assert.deepEqual(after.scenes.map((scene) => [scene.characters, scene.silent]), [[["ADELAIDE"], []], [[], ["ADELAIDE"]]]);
  assert.equal(isProductionSnapshot(after), true);
  assert.deepEqual(backlotChanges(before, after).scenes, []);
  const apart = backlotChanges({ ...before, ...after }, productionSnapshot(s)).scenes;
  assert.deepEqual(apart.map((scene) => scene.kinds), [["characters"], ["characters"]]);
  assert.equal(isProductionSnapshot({ ...after, castNames: "ADA" }), false);
  // A snapshot from elsewhere can hold anything there.
  assert.doesNotThrow(() => backlotChanges(before, { ...after, castNames: JSON.parse('{"__proto__":"X","A":7,"B":"B"}') }));
});

test("tags resolve definitions, ignore run splitting, and report removal and omission", () => {
  const doc = new ScreenplayDoc(); doc.load(script());
  const b = baseline(doc.toScript());
  applyTag(doc, { paragraphId: "a1", offset: 2 }, { paragraphId: "a1", offset: 9 }, "Vehicles", "Red car");
  const tagged = productionSnapshot(doc.toScript());
  assert.equal(tagged.scenes[0]!.tags[0]!.label, "Red car");
  assert.ok(backlotChanges(b, tagged).scenes[0]!.kinds.includes("tags"));
  const next = { ...b, scenes: tagged.scenes };
  const split = doc.toScript();
  const run = split.paragraphs[1]!.runs.find(r => r.fdx?.TagNumber)!;
  split.paragraphs[1]!.runs = [{ ...run, text: "red " }, { ...run, text: "car" }];
  assert.deepEqual(productionSnapshot(split).scenes[0]!.tags, tagged.scenes[0]!.tags);
  assert.ok(backlotChanges(next, productionSnapshot(script())).scenes[0]!.kinds.includes("tags"));
  omitScene(doc, "s1");
  const omitted = productionSnapshot(doc.toScript());
  assert.ok(backlotChanges(next, omitted).scenes[0]!.kinds.includes("omitted"));
  assert.ok(backlotChanges({ ...b, scenes: omitted.scenes }, tagged).scenes[0]!.kinds.includes("restored"));
  // Drafts sent before beta 50 gave the omitted scene an eighth. That is no change in the script.
  assert.deepEqual(backlotChanges({ ...b, scenes: omitted.scenes.map(s => s.omitted ? { ...s, eighths: 1 } : s) }, omitted).scenes, []);
});

test("baseline survives document reopen and malformed metadata is ignored", () => {
  const doc = new ScreenplayDoc(); doc.load(script());
  const b = baseline(); doc.meta.set(BACKLOT_BASELINE, b);
  const reopened = ScreenplayDoc.fromUpdate(doc.encodeState());
  assert.deepEqual(backlotBaseline(reopened.meta.get(BACKLOT_BASELINE)), b);
  assert.equal(backlotBaseline({ version: 1, scenes: [null], sentAt: "x", projectId: "x" }), null);
  assert.equal(isProductionSnapshot({ version: 1, scenes: [b.scenes[0], b.scenes[0]] }), false);
  assert.equal(backlotBaseline(null), null);
  assert.equal(backlotBaseline({ ...b, revision: -1 }), null);
  assert.equal(backlotBaseline({ ...b, revision: 1.5 }), null);
  assert.equal(backlotBaseline({ ...b, revision: "2" }), null);
  assert.deepEqual(backlotBaseline({ ...b, revision: 2 }), { ...b, revision: 2 });
});

test("a scene that plays on after an act break keeps its cast, tags and revision marks", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. BAR - DAY" }] },
    { id: "c1", type: "character", runs: [{ text: "ANN" }] }, { id: "d1", type: "dialogue", runs: [{ text: "Wait." }] },
    { id: "end", type: "endOfAct", runs: [{ text: "END OF ACT ONE" }] }, { id: "two", type: "newAct", runs: [{ text: "ACT TWO" }] },
    { id: "c2", type: "character", runs: [{ text: "BEN" }] }, { id: "d2", type: "dialogue", runs: [{ text: "A gun." }] },
  ] });
  applyTag(doc, { paragraphId: "d2", offset: 2 }, { paragraphId: "d2", offset: 5 }, "Props", "gun");
  const [scene] = productionSnapshot(doc.toScript()).scenes;
  assert.deepEqual(scene!.characters, ["ANN", "BEN"]);
  assert.deepEqual(scene!.tags.map((t) => t.label), ["gun"]);
  updateRevisionState(doc, (state) => ({ ...state, sets: [newRevisionSet(state)] }));
  doc.formatRuns("two", 0, 7, { "fdx:RevisionID": "1" });
  assert.ok(productionChanges(doc).marks.two, "the act line shows as revised");
  doc.ydoc.destroy();
});

test("a production summary with holes in its lists is not accepted", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "Maya waits." }] },
  ] });
  const good = productionChanges(doc);
  assert.equal(isPhoneProduction(good), true);
  // every() skips holes, so a list with nothing in its slots used to pass and then break whoever read it.
  for (const key of ["sets", "scenes", "lockedPages"] as const) {
    const holes = new Array(3);
    assert.equal(isPhoneProduction({ ...good, [key]: holes }), false, key);
  }
  if (good.scenes[0]) assert.equal(isPhoneProduction({ ...good, scenes: [{ ...good.scenes[0], changes: new Array(2) }] }), false, "changes");
  // A list that only claims a huge length is refused at its first hole, without being walked or copied.
  const started = performance.now();
  assert.equal(isPhoneProduction({ ...good, lockedPages: new Array(2 ** 32 - 1) }), false);
  assert.ok(performance.now() - started < 1000);
  doc.ydoc.destroy();
});
