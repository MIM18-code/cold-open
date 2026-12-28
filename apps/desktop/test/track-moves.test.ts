// Moving scenes with Track Changes on: one record per move, whatever happens to the scene before and after it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { moveScene, moveScenes, moveSection, numberScenes, omitScene, plainText, ScreenplayDoc, setSceneNumbersLocked, unomitScene, type Paragraph } from "@screenplay/engine";
import * as Y from "yjs";

import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { restoreDraft } from "../src/renderer/features/history/restore.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { reviewMarks } from "../src/renderer/features/track-changes/marks.ts";
import { CHANGE, changes, decide, fragmentText, setTracking, tracking, watchChanges, type Change } from "../src/renderer/features/track-changes/model.ts";
import { MOVE } from "../src/renderer/features/track-changes/moves.ts";

const scene = (n: number, place: string, lines: string[]): Paragraph[] => [
  { id: `h${n}`, type: "sceneHeading", sceneId: `s${n}`, runs: [{ text: `INT. ${place} - DAY` }] },
  ...lines.map((text, i): Paragraph => ({ id: "ab"[i]! + n, type: "action", runs: [{ text: text.slice(0, 4), italic: true }, { text: text.slice(4) }] })),
];
const original = (): Paragraph[] => [
  { id: "act1", type: "section", depth: 1, runs: [{ text: "One" }] },
  ...scene(1, "BARN", ["Hay falls slowly."]), ...scene(2, "DAIRY", ["Milk drips on tile.", "A pail tips over."]),
  { id: "act2", type: "section", depth: 1, runs: [{ text: "Two" }] },
  ...scene(3, "SILO", ["Grain shifts below.", "Dust settles."]), ...scene(4, "YARD", ["Hens scatter west."]), ...scene(5, "LOFT", ["Owls stir above."]),
];
const names = new WeakMap<DocumentSession, string>();
function writer(name = "Jo", doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: original() })): DocumentSession {
  const s = new DocumentSession(doc);
  names.set(s, name);
  trackSession(s);
  watchChanges(s, () => name);
  if (!tracking(doc)) setTracking(s, true);
  s.undo.clear();
  return s;
}
const edit = <T>(s: DocumentSession, change: (doc: ScreenplayDoc) => T): T => {
  s.undo.stopCapturing();
  const result = s.edit(() => change(s.doc));
  s.undo.stopCapturing();
  return result;
};
const reopen = (s: DocumentSession, name = "Jo") => writer(name, decodeNative(encodeNative(s.doc)).doc);
const together = (s: DocumentSession, name = "Bea") => writer(name, ScreenplayDoc.fromUpdate(s.doc.encodeState()));
const text = (s: DocumentSession) => structuredClone(s.doc.paragraphs() as Paragraph[]);
const ids = (s: DocumentSession) => s.doc.paragraphs().map(p => p.id).join(" ");
const line = (s: DocumentSession, id: string) => plainText(s.doc.paragraph(id).runs);
const read = (s: DocumentSession) => changes(s.doc).map(c => c.move ? [c.author, "moved", ...c.move.headings, "after", c.move.after] : [c.author, fragmentText(c.removed), c.added, !!c.range]);
const moved = (c: Change) => !!c.move;
const edited = (c: Change) => !c.move;
const reject = (s: DocumentSession, which: (c: Change) => boolean = () => true) => decide(s, changes(s.doc).filter(which), "reject");
const accept = (s: DocumentSession, which: (c: Change) => boolean = () => true) => decide(s, changes(s.doc).filter(which), "accept");
const cut = (s: DocumentSession, ...gone: string[]) => edit(s, doc => gone.forEach(id => doc.deleteParagraph(id)));
function sync(a: DocumentSession, b: DocumentSession): void {
  for (const [to, from] of [[a, b], [b, a], [a, b]] as const) to.doc.applyUpdate(from.doc.encodeState(), "sync");
  assert.deepEqual(text(a), text(b));
  assert.deepEqual(read(a), read(b));
}

/** Reject All gives the original and Accept All this draft, each as one Undo step, here, reopened and in a restored draft. */
function reviewAll(s: DocumentSession, before = original()): void {
  const restored = writer();
  restoreDraft(restored, ScreenplayDoc.fromUpdate(s.doc.encodeState()));
  for (const window of [s, reopen(s), restored]) {
    const now = text(window), pending = read(window);
    assert.deepEqual([now, pending], [text(s), read(s)]);
    if (!pending.length) return assert.deepEqual(now, before);
    for (const [decision, result] of [[reject, before], [accept, now]] as const) {
      const steps = window.undo.undoStack.length;
      decision(window);
      assert.deepEqual(text(window), result);
      assert.deepEqual(read(window), []);
      assert.equal(window.undo.undoStack.length, steps + 1);
      window.undo.undo();
      assert.deepEqual([text(window), read(window)], [now, pending]);
      window.undo.redo();
      assert.deepEqual([text(window), read(window)], [result, []]);
      window.undo.undo();
    }
  }
}
/** Reject every change one at a time in each order that starts with a different one, forwards and backwards. */
function rejectEach(s: DocumentSession, before = original()): void {
  const now = text(s), pending = read(s);
  for (let first = 0; first < pending.length; first++) for (const pick of [0, -1]) {
    let steps = 0;
    for (let left = changes(s.doc); left.length; left = changes(s.doc), steps++) {
      const open = left.filter(c => c.range), next = steps ? open.at(pick)! : open[Math.min(first, open.length - 1)]!;
      try { decide(s, [next], "reject"); }
      catch (error) {
        // The end of a split line can't go back while the start of it is elsewhere.
        const move = open.find(moved);
        if (!move) throw error;
        decide(s, [move], "reject");
      }
    }
    assert.deepEqual(text(s), before);
    while (steps--) s.undo.undo();
    assert.deepEqual([text(s), read(s)], [now, pending]);
  }
}
const review = (s: DocumentSession) => { reviewAll(s); rejectEach(s); };

const commands: Record<string, [(doc: ScreenplayDoc) => unknown, number]> = {
  "a scene up": [doc => moveScene(doc, "s4", "s1"), 1],
  "a scene down": [doc => moveScene(doc, "s1", null), 1],
  "a scene past its neighbor": [doc => moveScene(doc, "s4", null), 1],
  "several scenes": [doc => moveScenes(doc, ["s1", "s3"], null), 2],
  "an act": [doc => moveSection(doc, "act2", "act1"), 1],
};
for (const [name, [move, count]] of Object.entries(commands)) test(`moving ${name} is one change for each stretch that moved`, () => {
  const s = writer();
  edit(s, move);
  assert.equal(changes(s.doc).filter(moved).length, count);
  assert.equal(changes(s.doc).length, count);
  review(s);
});

const inScene: Record<string, (doc: ScreenplayDoc) => void> = {
  "a word changed": doc => doc.replaceText("a2", 0, 4, "Cream"),
  "a word cut at the start": doc => doc.deleteText("a2", 0, 5),
  "a word cut at the end": doc => doc.deleteText("b2", 11, 6),
  "a word added at the end": doc => doc.insertText("b2", 17, " Twice."),
  "the heading changed": doc => doc.replaceText("h2", 5, 10, "PARLOR"),
  "the first line cut": doc => doc.deleteParagraph("a2"),
  "the last line cut": doc => doc.deleteParagraph("b2"),
  "a line added": doc => { doc.insertParagraph(doc.indexOf("a2") + 1, { id: "new", type: "action", runs: [{ text: "A cat sits." }] }); },
  "a last line added": doc => { doc.insertParagraph(doc.indexOf("b2") + 1, { id: "new", type: "action", runs: [{ text: "A cat sits." }] }); },
  "the heading cut": doc => doc.deleteParagraph("h2"),
};
for (const [name, change] of Object.entries(inScene)) test(`a moved scene with ${name}: each is decided on its own, in either order`, () => {
  const alone = writer();
  edit(alone, change);
  const changed = text(alone);
  for (const [to, first] of [[null, "move"], [null, "edit"], ["s1", "move"], ["s4", "edit"]] as const) for (const who of ["Jo", "Bea"]) {
    if (name === "the heading cut" && first === "edit") continue;
    const jo = writer(), other = who === "Jo" ? jo : together(jo), step = () => { if (other !== jo) sync(jo, other); };
    if (first === "edit") { edit(other, change); step(); }
    edit(jo, doc => moveScene(doc, "s2", to));
    step();
    if (first === "move") { edit(other, change); step(); }
    assert.equal(changes(jo.doc).length, 2, JSON.stringify(read(jo)));
    const both = text(jo);
    review(jo);
    reject(jo, moved);
    assert.deepEqual(text(jo), changed);
    assert.deepEqual(read(jo), read(alone).map(([, ...rest]) => [who, ...rest]));
    step();
    jo.undo.undo();
    step();
    reject(other, edited);
    step();
    const only = writer();
    edit(only, doc => moveScene(doc, "s2", to));
    assert.deepEqual(text(jo), text(only));
    other.undo.undo();
    accept(other, edited);
    assert.deepEqual(text(other), both);
    reject(other);
    assert.deepEqual(text(other), changed);
  }
});

for (const [gone, scenes] of [["the scene before", ["h1", "a1"]], ["the scene after", ["h3", "a3", "b3"]], ["its new neighbor", ["h5", "a5"]], ["the last line before", ["a1"]], ["the heading after", ["h3"]]] as const) {
  test(`a moved scene beside ${gone}, cut before or after the move`, () => {
    for (const first of [true, false]) for (const who of ["Jo", "Bea"]) for (const to of [null, "s1", "s4"] as const) {
      if (first && to === "s1" && gone === "the scene before") continue;
      const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: original().filter(p => p.type !== "section") }));
      const before = text(s), other = who === "Jo" ? s : together(s);
      if (first) cut(other, ...scenes);
      if (other !== s) sync(s, other);
      edit(s, doc => moveScene(doc, "s2", to));
      if (other !== s) sync(s, other);
      if (!first) cut(other, ...scenes);
      if (other !== s) sync(s, other);
      reviewAll(s, before);
      rejectEach(s, before);
    }
  });
}

test("a cut from the end of one scene through the next: the first part goes along with its scene", () => {
  const s = writer();
  edit(s, doc => doc.deleteRange({ paragraphId: "a4", offset: 4 }, { paragraphId: "a5", offset: 16 }));
  edit(s, doc => moveScene(doc, "s4", "s1"));
  assert.deepEqual(read(s).map(c => c[1]), ["moved", " scatter west.", "\nINT. LOFT - DAY\nOwls stir above."]);
  review(s);
});

test("one of several scenes pasted together is moved", () => {
  const s = writer();
  edit(s, doc => [...scene(6, "GATE", ["It creaks."]), ...scene(7, "LANE", ["A cart rolls."]), ...scene(8, "POND", ["Frogs."])].forEach((p, i) => doc.insertParagraph(6 + i, p)));
  edit(s, doc => moveScene(doc, "s7", "s1"));
  assert.equal(changes(s.doc).length, 4);
  reviewAll(s);
  edit(s, doc => moveScene(doc, "s1", "s8"));
  reviewAll(s);
});

test("neighbors moved apart, and one scene moved twice, go back in any order", () => {
  for (const second of ["Jo", "Bea"]) for (const [id, to] of [["s4", null], ["s4", "s1"], ["s2", "s1"], ["s3", "s1"], ["s1", "s3"]] as const) {
    const first = writer();
    edit(first, doc => moveScene(doc, "s3", null));
    const s = second === "Jo" ? first : reopen(first, second);
    edit(s, doc => moveScene(doc, id, to));
    assert.equal(changes(s.doc).length, id === "s3" && second === "Jo" ? 1 : 2);
    review(s);
  }
  const s = writer();
  edit(s, doc => moveScene(doc, "s3", null));
  edit(s, doc => moveScene(doc, "s1", "s4"));
  edit(s, doc => moveScene(doc, "s3", "s1"));
  assert.deepEqual(read(s).map(c => c[4]), ["INT. BARN - DAY", "One"]);
  review(s);
});

test("a scene stays where its later move put it once that is accepted", () => {
  for (const second of ["Jo", "Bea"]) {
    const first = writer();
    edit(first, doc => moveScene(doc, "s2", null));
    const s = reopen(first, second);
    edit(s, doc => moveScene(doc, "s2", "s1"));
    accept(s, c => c.move?.after === "INT. LOFT - DAY");
    assert.deepEqual([ids(s), read(s)], ["act1 h2 a2 b2 h1 a1 act2 h3 a3 b3 h4 a4 h5 a5", []]);
  }
});

test("deleting a moved scene in a follow-up retires the move", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s2", null));
  const [change] = changes(s.doc);
  assert.ok(change?.move);
  s.followEdit(() => {
    for (const id of ["h2", "a2", "b2"]) s.doc.deleteParagraph(id);
  });
  assert.deepEqual(changes(s.doc), []);
  assert.equal(s.doc.meta.has(MOVE + change.id), false);
  s.destroy();
});

test("moving a scene home leaves nothing to review", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s1", null));
  edit(s, doc => moveScene(doc, "s1", "s2"));
  assert.deepEqual([text(s), read(s)], [original(), []]);
});

test("a scene moved into an act that then moves is not in it once its own move is rejected", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s2", "s4"));
  edit(s, doc => moveSection(doc, "act2", "act1"));
  review(s);
  reject(s, c => c.move?.headings.length === 1);
  assert.equal(ids(s), "act2 h3 a3 b3 h4 a4 h5 a5 act1 h1 a1 h2 a2 b2");
  s.undo.undo();
  accept(s, c => c.move!.headings.length > 1);
  reject(s);
  assert.equal(ids(s), "act2 h3 a3 b3 h4 a4 h5 a5 act1 h1 a1 h2 a2 b2");
});

test("a moved scene that is then deleted comes back from either decision", () => {
  for (const who of ["Jo", "Bea"]) for (const change of [undefined, ...Object.values(inScene)]) {
    let s = writer();
    if (change) edit(s, change);
    if (who === "Bea") s = reopen(s, who);
    edit(s, doc => moveScene(doc, change === inScene["the heading cut"] ? "s1" : "s2", "s4"));
    if (who === "Bea") s = reopen(s, "Cy");
    cut(s, ...["h2", "a2", "b2", "new"].filter(id => s.doc.has(id)));
    review(s);
    if (change) continue;
    const now = text(s);
    reject(s, moved);
    assert.deepEqual(text(s), now);
    accept(s);
    assert.deepEqual(read(s), []);
  }
});

test("a line added beside a moved scene, before or after the move, goes with the scene it is in", () => {
  // The last line of the scene before, a first line under the heading after, and the same at the scene's new place.
  for (const at of ["a1", "act2", "a5", "h4"]) for (const first of [true, false]) for (const who of ["Jo", "Bea"]) for (const to of [null, "s4", "s1"]) {
    const s = writer(), other = who === "Jo" ? s : together(s), alone = writer();
    const add = (t: DocumentSession) => edit(t, doc => { doc.insertParagraph(doc.indexOf(at) + 1, { id: "new", type: "action", runs: [{ text: "A bell rings." }] }); });
    const step = () => { if (other !== s) sync(s, other); };
    if (first) { add(other); step(); }
    edit(s, doc => moveScene(doc, "s2", to));
    step();
    if (!first) { add(other); step(); }
    add(alone);
    review(s);
    reject(s, moved);
    assert.deepEqual(text(s), text(alone));
  }
});

test("lines that lose their heading after a scene was moved above it stay where they are", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s2", "s4"));
  cut(s, "h4");
  accept(s, edited);
  reject(s);
  assert.equal(ids(s), "act1 h1 a1 h2 a2 b2 act2 h3 a3 b3 a4 h5 a5");
});

test("a scene split or written after the move stays whole", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s2", "s4"));
  edit(s, doc => { doc.splitParagraph("a2", 4); doc.insertParagraph(doc.indexOf("a2") + 1, { id: "h9", type: "sceneHeading", runs: [{ text: "INT. PORCH - DAY" }] }); });
  edit(s, doc => { doc.insertParagraph(doc.indexOf("h4"), { id: "h8", type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] }); });
  reviewAll(s);
  reject(s, moved);
  assert.match(ids(s), /^act1 h1 a1 h2 a2 h9 \S+ b2 act2 h3 a3 b3 h8 h4/);
  reject(s);
  assert.deepEqual(text(s), original());
});

const splitScene = (id: string, offset: number) => (doc: ScreenplayDoc) => {
  if (offset) doc.splitParagraph(id, offset);
  doc.insertParagraph(doc.indexOf(id) + (offset ? 1 : 0), { id: "h9", type: "sceneHeading", sceneId: "s9", runs: [{ text: "INT. PORCH - DAY" }] });
};
const titleCard = (): Paragraph[] => original().flatMap(p => p.id === "act2" ? [p, { id: "card", type: "action", runs: [{ text: "Later that year." }] }] : p);
const go = (id: string, before: string | null) => (doc: ScreenplayDoc) => moveScene(doc, id, before);
const boundaries: Record<string, [((doc: ScreenplayDoc) => unknown)[], (() => Paragraph[])?]> = {
  "a scene split after its move, then another put between the halves": [[go("s2", null), splitScene("b2", 0), go("s4", "s9")]],
  "a scene split, then its halves swapped and the new heading cut": [[splitScene("b2", 0), go("s9", "s2"), doc => doc.deleteParagraph("h9")]],
  "a scene split, another put between the halves and the new heading cut": [[splitScene("b2", 6), go("s4", "s9"), doc => doc.deleteParagraph("h9")]],
  "a line split by a heading, its first half moved away and its end cut": [[splitScene("a2", 4), doc => doc.deleteParagraph(doc.paragraphs()[doc.indexOf("h9") + 1]!.id), go("s2", "s4")]],
  "a line split by a scene that is moved and then deleted with the end of it": [[splitScene("b2", 6), go("s9", "s1"), doc => ["h9", doc.paragraphs()[2]!.id].forEach(id => doc.deleteParagraph(id))]],
  "a scene put above the first line of an act": [[doc => moveScene(doc, "s1", "card"), go("s1", "s4")], titleCard],
  "a scene moved out of an act that moved, past a heading that was there for a while": [[doc => moveSection(doc, "act2", "act1"), splitScene("a3", 0), go("s5", "s9"), doc => doc.deleteParagraph("h9")]],
  "a scene after the moved one that lost its heading's type": [[go("s1", "s3"), doc => doc.setType("h2", "action")], () => original().map(p => p.id === "h2" ? { ...p, type: "action" } : p)],
};
const replaceDairy = (doc: ScreenplayDoc) => {
  for (const id of ["b2", "a2", "h2"]) doc.deleteParagraph(id);
  for (const p of scene(2, "DAIRY", ["Milk pours."]).reverse()) doc.insertParagraph(doc.indexOf("a1") + 1, p);
};
const cutAfterSilo = (end: string, offset: number) => (doc: ScreenplayDoc) => doc.deleteRange({ paragraphId: "b3", offset: 13 }, { paragraphId: end, offset });
Object.assign(boundaries, {
  "a scene cut, the one before it moved, and words added where the cut is": [[cutAfterSilo("a4", 18), go("s3", "s2"), doc => doc.insertText("act2", 3, " Rain.")]],
  "words added above a scene that was cut after its move": [[go("s2", "s4"), cutAfterSilo("b2", 17), doc => doc.insertText("b3", 13, " Rain.")]],
  "a scene replaced by an older version, then moved": [[replaceDairy, go("s2", null)]],
  "a scene moved below one replaced by an older version": [[replaceDairy, go("s1", "s3")]],
  "a scene omitted, another moved above it, and the first restored": [[doc => omitScene(doc, "s3"), go("s5", "s3"), doc => unomitScene(doc, "h3")]],
} satisfies typeof boundaries);
for (const [name, [steps, before = original]] of Object.entries(boundaries)) test(`${name}: the original comes back`, () => {
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: before === titleCard ? before() : original() }));
  for (const step of steps) edit(s, step);
  assert.ok(changes(s.doc).length);
  reviewAll(s, before());
  rejectEach(s, before());
});

test("a scene that was omitted after its move goes back when the move is rejected", () => {
  const s = writer();
  edit(s, go("s2", null));
  edit(s, doc => omitScene(doc, "s2"));
  reject(s, moved);
  assert.deepEqual(text(s).map(p => plainText(p.runs)).slice(2, 5), ["Hay falls slowly.", "OMITTED", "Two"]);
  reject(s);
  assert.deepEqual(text(s), original());
});

test("with Track Changes off, a move carries the changes in the scene and the others still go home", () => {
  const s = writer();
  edit(s, inScene["the last line cut"]!);
  edit(s, inScene["a word changed"]!);
  edit(s, doc => moveScene(doc, "s4", "s1"));
  setTracking(s, false);
  edit(s, doc => moveScene(doc, "s2", null));
  edit(s, doc => moveScene(doc, "s5", "s1"));
  assert.equal(changes(s.doc).length, 3);
  reject(s);
  assert.equal(ids(s), "act1 h5 a5 h1 a1 act2 h3 a3 b3 h4 a4 h2 a2 b2");
  assert.equal(line(s, "a2"), "Milk drips on tile.");
});

test("what is written with Track Changes off, or undone, is no reason to refuse", () => {
  const s = writer();
  edit(s, doc => moveScene(doc, "s2", null));
  edit(s, doc => doc.deleteText("a2", 4, 6));
  setTracking(s, false);
  edit(s, doc => doc.insertText("a2", 13, " then"));
  edit(s, doc => doc.insertText("a3", 0, "Now "));
  setTracking(s, true);
  edit(s, doc => doc.deleteParagraph("b2"));
  s.undo.undo();
  reject(s, moved);
  reject(s);
  assert.deepEqual([ids(s), line(s, "a2"), line(s, "a3")], [original().map(p => p.id).join(" "), "Milk drips on tile. then", "Now Grain shifts below."]);
});

const short = (doc: ScreenplayDoc) => doc.paragraphs().map(p => p.id[0] === "h" || p.type === "section" ? p.id : plainText(p.runs)).join(" / ");
const pasted = (doc: ScreenplayDoc) => [8, 9].forEach(n => scene(n, "PORCH", ["Moss."]).reverse().forEach(p => doc.insertParagraph(doc.indexOf("act2") + (n - 8) * 2, p)));
/** What is accepted, what is rejected after it, some of the script then, and how many changes are left. */
const right: Record<string, [((doc: ScreenplayDoc) => unknown)[], (c: Change) => boolean, (c: Change) => boolean, string, number?]> = {
  "accepting the cut heading of the scene that followed the moved one": [[go("s3", null), doc => doc.deleteParagraph("h4")], edited, moved, "h3 / Grain shifts below. / Dust settles. / Hens scatter west. / h5"],
  "accepting new words before replaced ones": [[doc => doc.replaceText("a4", 5, 12, "run"), doc => doc.replaceText("a4", 0, 5, "Two ")], c => c.added === "Two ", edited, "h4 / Two scatter west. / h5"],
  "accepting a break before replaced words": [[doc => doc.replaceText("a4", 5, 12, "run"), doc => doc.splitParagraph("a4", 5)], c => c.added === "\n", edited, "h4 / Hens  / scatter west. / h5"],
  "accepting the last of three moves past each other": [[go("s3", "s5"), go("s4", null), go("s3", null)], c => c.move?.headings[0] === "INT. SILO - DAY", moved, "h4 / Hens scatter west. / h5 / Owls stir above. / h3"],
  "accepting one of two pasted scenes, with its move still open": [[pasted, go("s9", null)], c => c.added?.includes("\n") && c.breaks.includes("h9"), c => !!c.breaks?.includes("h8"), "act2 / h3", 1],
  "typing in front of the end of a line that is beside another one now": [[doc => doc.splitParagraph("h2", 5), doc => doc.insertText(doc.paragraphs()[4]!.id, 0, "OLD "), go("s2", "s3"),
    doc => doc.mergeWithPrevious(doc.paragraphs()[3]!.id)], () => false, c => c.added === "OLD ", "Hay falls slowly.DAIRY - DAY / Milk", 1],
};
for (const [name, [steps, first, then, result, left = 0]] of Object.entries(right)) test(`${name} is no reason to refuse the rest`, () => {
  const s = writer(), restored = writer();
  for (const step of steps) edit(s, step);
  accept(s, first);
  restoreDraft(restored, ScreenplayDoc.fromUpdate(s.doc.encodeState()));
  for (const window of [reopen(s), restored, s]) {
    reject(window, then);
    assert.ok(short(window.doc).includes(result), short(window.doc));
    assert.equal(changes(window.doc).length, left);
  }
});

const records = (s: DocumentSession) => [...s.doc.meta.keys()].filter(key => /^trackChanges\.(change|move|place|order|trace)/.test(key));
const over: Record<string, ((s: DocumentSession) => unknown)[]> = {
  "a scene is moved back": [s => edit(s, go("s1", "s3")), s => edit(s, go("s1", "s2"))],
  "a move is undone": [s => edit(s, go("s2", null)), s => s.undo.undo()],
  "typing is deleted again": [s => edit(s, doc => doc.insertText("a2", 4, " cold")), s => edit(s, doc => doc.deleteText("a2", 4, 5))],
  "all is rejected": [s => edit(s, go("s2", null)), s => cut(s, "a3"), s => reject(s)],
  "a moved scene is deleted with Track Changes off": [s => edit(s, go("s2", null)), s => setTracking(s, false), s => cut(s, "h2", "a2", "b2")],
  "the cut of a moved scene is accepted": [s => edit(s, go("s2", null)), s => cut(s, "h2", "a2", "b2"), s => accept(s, edited)],
};
for (const [name, steps] of Object.entries(over)) test(`no record stays when ${name}`, () => {
  const s = writer();
  for (const step of steps) step(s);
  assert.deepEqual([read(s), records(s)], [[], []]);
});

test("a cut in a scene goes back after Undo and Redo of the moves around it", () => {
  for (const which of [edited, () => true]) {
    const s = writer();
    edit(s, go("s4", "s2"));
    s.undo.undo();
    s.undo.redo();
    edit(s, doc => doc.deleteText("a4", 5, 8));
    edit(s, go("s4", "s5"));
    s.undo.undo();
    reject(s, which);
    assert.equal(line(s, "a4"), "Hens scatter west.");
  }
});

test("accepting the deletion of a scene settles what was cut in it", () => {
  for (const moves of [true, false]) for (const who of ["Jo", "Bea"]) for (const cutting of [cutRange("b2", 12, "b2", 17), cutRange("a2", 2, "a2", 6), cutRange("h2", 16, "a2", 19)]) {
    const s = writer(), other = who === "Jo" ? s : together(s);
    if (moves) edit(s, go("s2", null));
    if (other !== s) sync(s, other);
    cutting(other);
    if (other !== s) sync(s, other);
    cut(s, ...["h2", "a2", "b2"].filter(id => s.doc.has(id)));
    accept(s, c => edited(c) && !!c.range);
    assert.deepEqual(read(s).filter(c => c[1] !== "moved"), []);
  }
});

test("accepting a cut leaves another writer's cut beside it to be decided", () => {
  for (const [first, second, left, back] of [
    [cutRange("a2", 5, "b2", 7), cutRange("a2", 0, "a2", 6), "ips over.", "drips on tile. / A pail ips over."],
    [cutRange("a2", 5, "a2", 11), cutRange("a2", 0, "a2", 8), "tile. / A pail tips over.", "drips tile. / A pail tips over."],
  ] as const) {
    const jo = writer(), bea = together(jo), dairy = () => jo.doc.paragraphs().slice(4, -8).map(p => plainText(p.runs)).join(" / ");
    first(bea);
    sync(jo, bea);
    second(jo);
    accept(jo, c => c.author === "Jo");
    assert.equal(dairy(), left);
    assert.deepEqual(read(jo).map(([author, , , placed]) => [author, placed]), [["Bea", true]]);
    reject(jo);
    assert.equal(dairy(), back);
  }
});

test("a line that was cut goes back below what was added to the one above it", () => {
  for (const moves of [true, false]) {
    const s = writer(), bea = together(s);
    if (moves) { edit(s, go("s2", null)); accept(s); }
    sync(s, bea);
    cut(bea, "b2");
    sync(s, bea);
    type("a2", 19, " Soon.")(s);
    accept(s, c => !!c.added);
    reject(s);
    assert.ok(short(s.doc).includes("Milk drips on tile. Soon. / A pail tips over."), short(s.doc));
  }
});

test("a line split twice with words between goes back together", () => {
  const s = writer();
  const second = edit(s, doc => doc.splitParagraph("a3", 5));
  type("b3", 13, " Rain.")(s);
  type(second, 0, "Dark ")(s);
  edit(s, doc => doc.splitParagraph(second, 5));
  reviewAll(s);
});

test("the end of a split line goes back to the start of it, or stays until that is back", () => {
  const s = writer(), first = (c: Change) => c.added === "\n";
  edit(s, doc => doc.splitParagraph("b2", 6));
  edit(s, doc => doc.mergeWithPrevious("b2"));
  reject(s, first);
  assert.equal(line(s, "a2"), "Milk drips on tile.A pail tips over.");
  s.undo.undo();
  s.undo.undo();
  cut(s, "b2");
  assert.throws(() => reject(s, first));
  reject(s, c => !first(c));
  reject(s, first);
  assert.deepEqual(text(s), original());
});

test("a review that stays open doesn't grow with Undo, or with Backspace while Track Changes is off", () => {
  const s = writer();
  edit(s, go("s2", null));
  setTracking(s, false);
  const before = records(s).length;
  for (let i = 0; i < 5; i++) edit(s, doc => doc.deleteText("a3", 0, 1));
  assert.equal(records(s).length, before);
  edit(s, doc => doc.insertText("a3", 0, "Grain"));
  s.undo.undo();
  s.undo.redo();
  const size = JSON.stringify(records(s).map(key => s.doc.meta.get(key))).length;
  for (let i = 0; i < 100; i++) { s.undo.undo(); s.undo.redo(); }
  assert.ok(JSON.stringify(records(s).map(key => s.doc.meta.get(key))).length < size + 100);
  reject(s);
  assert.deepEqual([ids(s), line(s, "a3")], [original().map(p => p.id).join(" "), "Grain shifts below."]);
});

const letter = (s: DocumentSession, id: string, at: number) => Y.createRelativePositionFromTypeIndex(s.doc.body, s.doc.range(id).start + at).item!;
test("traces that lead in a circle or have too few characters are no reason to refuse", () => {
  const s = writer(), [a, b, c] = [0, 1, 2].map(i => { const id = letter(s, "a5", 13 + i); return [id.client, id.clock, 1]; });
  edit(s, go("s2", null));
  for (const [i, [from, to]] of [[[a], [b]], [[b], [c]], [[c], [a]], [[a], [a]], [[a], [[b![0], b![1], 2]]]].entries()) s.doc.meta.set("trackChanges.trace.x" + i, { from, to, why: i % 2 });
  review(s);
});

test("a decision that can't be carried out changes nothing", () => {
  const jo = writer();
  edit(jo, doc => doc.insertText("a2", 4, " and cream"));
  edit(jo, doc => moveScene(doc, "s2", null));
  const bea = together(jo);
  edit(bea, doc => doc.insertText("a2", 8, " good"));
  // A damaged record from another copy of the app is no reason to fail in another way.
  for (const [i, trace] of [null, { from: 1, to: [] }, { from: [[1, 2]], to: [] }, { from: [], to: [[1, 0, 1e15]] }].entries()) bea.doc.meta.set("trackChanges.trace.." + i, trace);
  sync(jo, bea);
  const before = [text(jo), read(jo), jo.doc.encodeState(), jo.undo.undoStack.length];
  assert.throws(() => reject(jo), /passage changed/);
  assert.deepEqual([text(jo), read(jo), jo.doc.encodeState(), jo.undo.undoStack.length], before);
  reject(jo, c => c.author === "Bea");
  review(jo);
});

test("two writers moving the same unchanged scene leave one scene and one review entry", () => {
  for (const [a, b] of [["s1", null], [null, "s1"], ["s4", null], [null, null], ["s1", "s1"]] as const) {
    const jo = writer(), bea = together(jo);
    edit(jo, doc => moveScene(doc, "s2", a));
    edit(bea, doc => moveScene(doc, "s2", b));
    sync(jo, bea);
    const copies = () => text(jo).filter(p => plainText(p.runs).startsWith("Milk")).length;
    assert.deepEqual([copies(), changes(jo.doc).length], [1, 1]);
    assert.equal(jo.undo.undoStack.length + bea.undo.undoStack.length, 1);
    assert.deepEqual(text(reopen(jo)), text(jo));
    reject(jo);
    assert.equal(copies(), 1);
    assert.deepEqual(text(jo), original());
    assert.deepEqual(read(jo), []);
  }
});

test("a word cut in a scene that another writer moved long before both were online is still in the script", () => {
  const jo = writer(), bea = together(jo);
  edit(jo, doc => doc.deleteText("a2", 0, 5));
  edit(bea, doc => moveScene(doc, "s2", null));
  // The engine keeps the last eight moves of a writer.
  for (let i = 0; i < 9; i++) edit(bea, doc => moveScene(doc, "s4", i % 2 ? "s1" : null));
  sync(jo, bea);
  reject(jo);
  assert.deepEqual([text(jo), read(jo)], [original(), []]);
});

// Files that beta 42 wrote: the scenes above, and what each one adds. It stored a move as a deletion and an addition.
const { "": scenes, ...old } = JSON.parse(readFileSync(new URL("./fixtures/tracked-moves-beta-42.json", import.meta.url), "utf8")) as Record<string, string>;
const saved = (name: string) => {
  const doc = ScreenplayDoc.fromUpdate(inflateSync(Buffer.from(scenes!, "base64")));
  doc.applyUpdate(inflateSync(Buffer.from(old[name]!, "base64")));
  return doc;
};
test("words changed in a line that beta 42 moved stay in review when the line was cut later", () => {
  const file = writer("Cy", saved("a scene with words changed before and after")), restored = writer("Cy");
  cut(file, "a2");
  restoreDraft(restored, ScreenplayDoc.fromUpdate(file.doc.encodeState()));
  for (const cy of [file, restored]) {
    const isListed = () => changes(cy.doc).some(c => fragmentText(c.removed) === "Milk" && c.added === "Cream");
    accept(cy, c => c.removed.paragraphs.some(p => p.id === "h2"));
    assert.ok(isListed());
    reject(cy, c => c.author === "Cy");
    assert.deepEqual([line(cy, "a2"), isListed()], ["Cream slowly drips on tile.", true]);
    accept(cy);
    assert.deepEqual([line(cy, "a2"), read(cy)], ["Cream slowly drips on tile.", []]);
  }
});
for (const name of Object.keys(old)) test(`beta 42 moved ${name}: every decision sends it home or is refused`, () => {
  const doc = saved(name), file = writer("Jo", doc), restored = writer(), now = text(file);
  restoreDraft(restored, ScreenplayDoc.fromUpdate(doc.encodeState()));
  for (const from of [file, restored]) {
    for (const [decision, result] of [[reject, original()], [accept, now]] as const) {
      const s = reopen(from);
      decision(s);
      assert.deepEqual([text(s), read(s)], [result, []]);
    }
    // Accepting one change decides nothing about words that were changed in a line that is still in the script.
    for (const { id } of changes(from.doc)) {
      const s = reopen(from), others = changes(s.doc).filter(c => c.id !== id && c.added && !c.breaks.length && s.doc.has(c.paragraphId)).map(c => c.id);
      accept(s, c => c.id === id);
      assert.deepEqual(others.filter(other => !changes(s.doc).some(c => c.id === other)), []);
    }
    const listed = changes(from.doc).map(c => c.id);
    for (const first of listed) for (const second of listed) {
      let s = reopen(from);
      // The two first, then from the top of the list for as long as one can be rejected. The file is saved in between.
      for (let next: string | undefined, order = [first, second], refused = new Set<string>(); (next = [...order, ...changes(s.doc).map(c => c.id)].find(id => !refused.has(id)));) {
        order = order.filter(id => id !== next);
        try { reject(s, c => c.id === next); refused = new Set([next]); } catch { refused.add(next); }
        const pending = changes(s.doc).flatMap(c => c.kept ? [] : c.removed.paragraphs.map(p => p.id));
        assert.deepEqual(original().filter(p => !s.doc.has(p.id) && !pending.includes(p.id)), []);
        s = reopen(s);
      }
      if (!read(s).length) assert.deepEqual(text(s), original());
    }
  }
});

/** The same numbers for the same seed. */
function random(seed: number): (below: number) => number {
  return below => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor(((t ^ (t >>> 14)) >>> 0) / 2 ** 32 * below);
  };
}
function write(s: DocumentSession, below: (n: number) => number): void {
  const all = s.doc.paragraphs(), p = all[below(all.length)]!, length = line(s, p.id).length, at = below(length + 1);
  const starts = all.filter(q => q.type === "sceneHeading" || q.type === "section"), from = starts[below(starts.length)], to = starts[below(starts.length + 1)]?.id;
  edit(s, doc => {
    switch (below(10)) {
      case 0: case 1: return doc.insertText(p.id, at, [" soon", "Now ", "x"][below(3)]!);
      case 2: return doc.deleteText(p.id, at, below(length - at + 1));
      case 3: return doc.replaceText(p.id, at, below(length - at + 1), "calm");
      case 4: return doc.insertParagraph(below(all.length + 1), below(3) ? { type: "action", runs: [{ text: "A bell rings." }] } : { type: "sceneHeading", runs: [{ text: "EXT. LANE - NIGHT" }] });
      case 5: return all.length > 3 && doc.deleteParagraph(p.id);
      case 6: {
        const end = all[Math.min(all.length - 1, all.indexOf(p) + below(5))]!;
        return doc.deleteRange({ paragraphId: p.id, offset: end === p ? 0 : at }, { paragraphId: end.id, offset: below(line(s, end.id).length + 1) });
      }
      default: if (!from) return;
        return from.type === "section" ? moveSection(doc, from.id, to ?? null) : moveScene(doc, from.sceneId!, to ?? null);
    }
  });
}

/**
 * Decide everything one change at a time, in a random order. Accepting changes no text. Rejecting an edit changes its own
 * paragraphs, and rejecting a move only their order. Returns how many decisions were refused.
 */
function decideEach(s: DocumentSession, below: (n: number) => number, always?: "reject"): number {
  const refused = new Set<string>();
  for (;;) {
    const left = changes(s.doc).filter(c => c.range && !refused.has(c.id));
    if (!left.length) return refused.size;
    // Once an added heading is gone, the lines under it are part of the scene that now comes before them.
    const early = left.filter(c => !always || c.move || !c.breaks.some(id => s.doc.paragraph(id).type === "sceneHeading")), open = early.length ? early : left;
    const c = open[below(open.length)]!, decision = always ?? (below(2) ? "accept" : "reject"), before = text(s), pending = read(s);
    const own = new Set([c.paragraphId, s.doc.positionAt(c.range!.from)?.paragraphId, ...c.breaks, ...c.removed.paragraphs.map(p => p.id)]);
    try { decide(s, [c], decision); }
    catch (error) {
      assert.match((error as Error).message, /^The passage changed/);
      assert.deepEqual([text(s), read(s)], [before, pending]);
      refused.add(c.id);
      continue;
    }
    refused.clear();
    const [was, is] = [before, text(s)].map(all => decision === "accept" ? all : c.move ? all.sort((a, b) => a.id < b.id ? -1 : 1) : all.filter(p => !own.has(p.id)));
    assert.deepEqual(is, was);
  }
}

const SEED = Number(process.env.SEED), seeds = SEED ? [SEED] : Array.from({ length: 150 }, (_, i) => i + 1);
for (const people of [1, 2]) test(`random writing and moves by ${people === 1 ? "one writer" : "two writers"}`, () => {
  for (const seed of seeds) try {
    const below = random(seed), jo = writer(), bea = people === 2 ? together(jo) : jo;
    for (let i = 3 + below(8); i > 0; i--) {
      write(below(2) ? jo : bea, below);
      if (bea !== jo) sync(jo, bea);
    }
    const now = [text(jo), read(jo)];
    // Reject All is refused, as without moves, when one writer changed what another added.
    try { reviewAll(jo); } catch (error) {
      if (people === 1 || !/^The passage changed/.test((error as Error).message)) throw error;
      assert.deepEqual([text(jo), read(jo)], now);
    }
    const steps = jo.undo.undoStack.length;
    if (!decideEach(jo, below, "reject")) assert.deepEqual(text(jo), original());
    else assert.equal(people, 2);
    while (jo.undo.undoStack.length > steps) jo.undo.undo();
    assert.deepEqual([text(jo), read(jo)], now);
    decideEach(jo, below);
  } catch (error) {
    throw new Error(`Run it again with SEED=${seed}`, { cause: error });
  }
});

test("a line added offline where another writer deleted some text comes after that text", () => {
  for (const gone of [["a3"], ["a3", "b3"], ["h3", "a3", "b3"]]) for (const mover of [false, true]) {
    const s = writer(), other = together(s);
    cut(s, ...gone);
    edit(other, doc => { doc.insertParagraph(doc.indexOf(gone.at(-1)!) + 1, { id: "new", type: "action", runs: [{ text: "A bell rings." }] }); });
    sync(s, other);
    if (mover) edit(s, doc => moveScene(doc, "s4", "s1"));
    review(s);
  }
});

/** Jo and Bea write while apart. Bea's version of an entry both wrote wins, or Jo's. */
function apart(beaWins: boolean, jo: (s: DocumentSession) => unknown, bea: (s: DocumentSession) => unknown, before: (jo: DocumentSession, bea: DocumentSession) => unknown = () => {}) {
  const s = writer(), other = together(s);
  s.doc.ydoc.clientID = beaWins ? 10 : 20;
  other.doc.ydoc.clientID = beaWins ? 20 : 10;
  before(s, other);
  sync(s, other);
  jo(s);
  bea(other);
  sync(s, other);
  return s;
}
const type = (id: string, at: number, words: string) => (s: DocumentSession) => edit(s, doc => doc.insertText(id, at, words));
const move = (id: string, to: string | null) => (s: DocumentSession) => edit(s, doc => moveScene(doc, id, to));
const cutRange = (from: string, start: number, to: string, end: number) => (s: DocumentSession) => edit(s, doc => doc.deleteRange({ paragraphId: from, offset: start }, { paragraphId: to, offset: end }));
/** First one step of each, with a sync between them. */
const inTurn = (first: (s: DocumentSession) => unknown, second: (s: DocumentSession) => unknown) => (jo: DocumentSession, bea: DocumentSession) => { first(jo); sync(jo, bea); second(bea); };
const removing: Record<string, (s: DocumentSession) => unknown> = {
  "a scene": s => cut(s, "h2", "a2", "b2"), "the last line of a scene": s => cut(s, "b2"), "a heading": s => cut(s, "h2"),
  "a word": s => edit(s, doc => doc.deleteText("a2", 4, 6)), "the last word of a scene": s => edit(s, doc => doc.deleteText("b2", 11, 6)),
  "a word for another": s => edit(s, doc => doc.replaceText("b2", 11, 16, " again")),
};
for (const [what, remove] of Object.entries(removing)) test(`one writer deletes ${what} while another moves that scene: nothing is in two places`, () => {
  for (const beaWins of [true, false]) for (const to of ["s1", "s4", null]) {
    const s = apart(beaWins, remove, move("s2", to)), now = read(s).length;
    const alone = apart(beaWins, () => {}, move("s2", to));
    reviewAll(s);
    rejectEach(s);
    reject(s, c => c.author === "Jo");
    assert.deepEqual([text(s), read(s).length], [text(alone), now - 1]);
  }
});

const crossed: Record<string, Parameters<typeof apart> extends [unknown, ...infer Rest] ? Rest : never> = {
  "a second line is cut above the first one while the scene below moves": [s => cut(s, "a3"), move("s4", "s1"), s => cut(s, "b3")],
  "typing goes on at the end of a scene while the scene below moves": [type("b3", 18, " hides."), move("s4", "s1"), type("b3", 13, " They")],
  "words are added to the first scene while it moves": [type("a1", 4, " seed"), move("s1", null), s => cut(s, "act1")],
  "a scene is cut while another one takes its place": [s => cut(s, "h2", "a2", "b2"), move("s5", "s3")],
  "two scenes move to one place": [move("s1", "s5"), move("s3", "s5")],
  "a scene goes home and the next one takes its place": [move("s5", "s3"), move("s4", "s5"), move("s3", "s5")],
  "a scene moves that ends in a cut with another cut in it": [move("s3", "s1"), () => {}, inTurn(cutRange("a4", 4, "a5", 4), cutRange("b3", 5, "a4", 4))],
};
for (const [name, steps] of Object.entries(crossed)) test(`at the same moment ${name}: the original comes back`, () => {
  for (const beaWins of [true, false]) {
    const s = apart(beaWins, ...steps);
    if (changes(s.doc).some(c => !c.range && !c.inside)) reject(s, c => !!c.range);
    reject(s);
    assert.deepEqual(text(s), original());
  }
});

test("changes that two writers decide at the same moment don't come back", () => {
  for (const beaWins of [true, false]) for (const [jo, bea] of [[accept, accept], [accept, reject], [reject, accept]] as const) {
    const s = apart(beaWins, s => jo(s, c => c.author === "Bea"), s => bea(s, c => c.author === "Jo"), (s, other) => {
      move("s2", "s5")(s);
      sync(s, other);
      move("s4", "s1")(other);
    });
    assert.deepEqual(read(s), []);
    const words = apart(beaWins, move("s2", "s5"), s => bea(s), type("a1", 17, " Then rain."));
    assert.deepEqual(read(words).filter(c => c[1] !== "moved"), []);
  }
});

test("with scene numbers locked, scenes moved beside a deleted one go back", () => {
  for (const go of [(doc: ScreenplayDoc, omitted: string) => moveScene(doc, "s5", omitted), (doc: ScreenplayDoc) => moveScene(doc, "s1", "s3")]) {
    const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: original() });
    numberScenes(doc);
    setSceneNumbersLocked(doc, true);
    const s = writer("Jo", doc), before = text(s);
    cut(s, "h2", "a2", "b2");
    edit(s, doc => go(doc, doc.scenes()[1]!.sceneId!));
    assert.equal(read(s).length, 2);
    reviewAll(s, before);
  }
});

test("the page still shows the other changes when a moved scene is deleted", () => {
  const s = writer();
  type("a1", 17, " Slowly.")(s);
  move("s2", null)(s);
  cut(s, "h2", "a2", "b2");
  assert.ok(reviewMarks(s.doc, changes(s.doc), undefined, new Map()).some(mark => mark.paragraphId === "a1"));
});

test("rejecting many moves at once doesn't freeze a long script", () => {
  const long = Array.from({ length: 120 }, (_, i) => scene(i, `ROOM ${i}`, ["They count.", "They leave."])).flat();
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: long }));
  for (let i = 0; i < 90; i += 3) edit(s, doc => { const ids = doc.scenes().map(scene => scene.sceneId!); moveScene(doc, "s" + i, ids[(ids.indexOf("s" + i) + 7) % 120]!); });
  const start = performance.now();
  reject(s);
  assert.ok(performance.now() - start < 1500);
  assert.deepEqual(text(s), long);
});

test("reading the pending changes doesn't go through the text of every move again for each of them", (t) => {
  const long = Array.from({ length: 40 }, (_, i) => scene(i, `ROOM ${i}`, ["They count.", "They leave."])).flat();
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: long }));
  for (let i = 0; i < 40; i++) edit(s, doc => doc.replaceText("a" + i, 5, 10, "wait"));
  for (let i = 0; i < 30; i += 3) edit(s, doc => { moveScene(doc, "s" + i, "s" + (i + 2)); });
  const { toSorted } = Array.prototype;
  let sorted = 0;
  Array.prototype.toSorted = function(compare) { sorted += this.length; return toSorted.call(this, compare); };
  t.after(() => { Array.prototype.toSorted = toSorted; });
  changes(s.doc);
  assert.ok(sorted < 400, `sorted ${sorted} pieces of text for 40 changes`);
});

test("the last scene is cut, and the one before it after the file was opened again", () => {
  const s = writer();
  cut(s, "h5", "a5");
  const again = reopen(s);
  cut(again, "h4", "a4");
  review(again);
});

test("words added and deleted again while the scene moves stay out", () => {
  const s = apart(true, s => cut(s, "b3"), move("s3", null), type("b3", 13, " They"));
  assert.doesNotMatch(text(s).map(p => p.runs.map(run => run.text).join("")).join("|"), /They/);
  reject(s);
  assert.deepEqual(text(s), original());
});

test("what was left unclear is refused, and nothing changes", () => {
  const unclear = [
    // Jo moves a scene back while Bea moves the one it goes beside. Bea's move never knew them in the old order.
    apart(true, move("s1", "s2"), move("s2", null), move("s1", "s3")),
    // A cut in the middle of a line, inside two more. The next two are in different lines that a third cut joined.
    apart(true, cutRange("h1", 0, "a1", 2), () => {}, inTurn(cutRange("a2", 2, "a2", 7), cutRange("a1", 1, "a2", 5))),
    apart(true, cutRange("a1", 3, "a1", 6), () => {}, inTurn(cutRange("a1", 12, "a1", 17), cutRange("a1", 3, "h2", 4))),
    // Bea takes back a line she had added while Jo deletes a letter in it.
    apart(true, s => edit(s, doc => doc.deleteText("new", 6, 1)), s => cut(s, "new"), (_, bea) => edit(bea, doc => doc.insertParagraph(3, { id: "new", type: "action", runs: [{ text: "A bell rings." }] }))),
    // A new heading split a line, and the end of that moved away for good. Without its break it would join another line.
    ...[() => {}, (s: DocumentSession) => restoreDraft(s, ScreenplayDoc.fromUpdate(s.doc.encodeState()))].map(first =>
      apart(true, s => { edit(s, splitScene("b2", 6)); edit(s, go("s9", "s4")); first(s); accept(s, moved); }, () => {})),
    // The same with a heading that was accepted between the halves, before the scene moved away.
    apart(true, s => {
      edit(s, doc => doc.splitParagraph("b2", 6));
      edit(s, doc => doc.insertParagraph(doc.indexOf("b2") + 1, scene(9, "PORCH", [])[0]!));
      accept(s, c => c.added.includes("PORCH"));
      edit(s, go("s2", null));
      accept(s, moved);
    }, () => {}),
  ];
  for (const s of unclear) {
    const now = text(s), pending = read(s);
    assert.throws(() => reject(s));
    assert.deepEqual([text(s), read(s)], [now, pending]);
    accept(s, moved);
    assert.deepEqual(text(s), now);
  }
});
