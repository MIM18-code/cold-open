import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { ScreenplayDoc, moveScene, omitScene, parseFountain, plainText } from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { SUMMARY_ID, followHeading, writeSummary, type WrittenSummary } from "../src/renderer/features/cards/anchor.ts";

const SCRIPT = `INT. ONE - DAY

Ann waits.

EXT. TWO - NIGHT

Bo runs to the dock and jumps.

INT. THREE - DAY

Cy sleeps.`;

function replicas() {
  const a = ScreenplayDoc.fromScript(parseFountain(SCRIPT));
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  const pull = (x: ScreenplayDoc, y: ScreenplayDoc) => x.applyUpdate(Y.encodeStateAsUpdate(y.ydoc, Y.encodeStateVector(x.ydoc)), "remote");
  return { a, b, sync: () => { pull(a, b); pull(b, a); pull(a, b); } };
}

/** Each scene's heading followed by its paragraphs' types and text, to compare replicas. */
const outline = (doc: ScreenplayDoc) => doc.paragraphs().map((p) => `${p.type}:${plainText(p.runs)}`);
const sceneOf = (doc: ScreenplayDoc, heading: string) => doc.scenes().find((s) => s.heading.includes(heading))!;
const synopsisAfter = (doc: ScreenplayDoc, heading: string) => {
  const paragraphs = doc.paragraphs(), at = paragraphs.findIndex((p) => p.type === "sceneHeading" && plainText(p.runs).includes(heading));
  return paragraphs[at + 1]?.type === "synopsis" ? plainText(paragraphs[at + 1]!.runs) : "";
};
/** The paragraph IDs a remote update added, as the Cards view collects them. */
function arrivedFrom(doc: ScreenplayDoc, apply: () => void): Set<string> {
  const ids = new Set<string>();
  const observer = (event: Y.YTextEvent) => {
    for (const op of event.delta) if (typeof op.insert === "string" && op.insert.includes("\n") && typeof op.attributes?.id === "string") ids.add(op.attributes.id);
  };
  doc.body.observe(observer);
  apply();
  doc.body.unobserve(observer);
  return ids;
}

test("a summary written before a co-writer's move reached this replica follows its heading", () => {
  const { a, b } = replicas();
  const two = sceneOf(b, "TWO");
  // Replica A moves scene TWO to the end; replica B, which hasn't seen that, writes TWO's summary.
  moveScene(a, sceneOf(a, "TWO").sceneId, null);
  const result = writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Bo escapes.");
  assert.equal(result.kind, "written");
  const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "", text: "Bo escapes.", paragraphId: result.kind === "written" ? result.paragraphId : "" };
  const arrived = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
  // Without a fix the summary sits where TWO used to be, under ONE.
  assert.equal(synopsisAfter(b, "TWO"), "");
  assert.ok(outline(b).includes("synopsis:Bo escapes."));
  const follow = followHeading(b, written, arrived, (change) => b.ydoc.transact(change));
  assert.equal(follow.kind, "moved");
  assert.equal(synopsisAfter(b, "TWO"), "Bo escapes.");
  assert.equal(outline(b).filter((line) => line === "synopsis:Bo escapes.").length, 1);
  // Both replicas agree, and a later check finds nothing to do.
  a.applyUpdate(Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc)), "remote");
  assert.deepEqual(outline(a), outline(b));
  assert.deepEqual(outline(b).slice(0, 5), ["sceneHeading:INT. ONE - DAY", "action:Ann waits.", "sceneHeading:INT. THREE - DAY", "action:Cy sleeps.", "sceneHeading:EXT. TWO - NIGHT"]);
  if (follow.kind === "moved") written.paragraphId = follow.paragraphId;
  assert.equal(followHeading(b, written, new Set(), (change) => b.ydoc.transact(change)).kind, "ok");
});

test("a rewrite left behind by a late move is written again on the moved synopsis", () => {
  const { a, b, sync } = replicas();
  const two = sceneOf(a, "TWO");
  writeSummary(a, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Old line.");
  sync();
  moveScene(a, two.sceneId, sceneOf(a, "ONE").sceneId);
  const result = writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line." }, "Bo jumps off the dock.");
  assert.equal(result.kind, "written");
  const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line.", text: "Bo jumps off the dock.",
    paragraphId: result.kind === "written" ? result.paragraphId : "" };
  b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
  assert.equal(followHeading(b, written, new Set(), (change) => b.ydoc.transact(change)).kind, "moved");
  assert.equal(synopsisAfter(b, "TWO"), "Bo jumps off the dock.");
  assert.equal(outline(b).filter((line) => line.startsWith("synopsis:")).length, 1, "no leftover text in another scene");
  assert.ok(!outline(b).some((line) => line.includes("Bo jumps") && !line.startsWith("synopsis:")));
  sync();
  assert.deepEqual(outline(a), outline(b));
});

test("a co-writer's synopsis written at the same time wins", () => {
  const { a, b, sync } = replicas();
  const two = sceneOf(b, "TWO");
  // A types a synopsis for TWO by hand while B's summary for TWO is written.
  a.insertParagraph(a.indexOf(two.headingId) + 1, { type: "synopsis", runs: [{ text: "Theirs." }] });
  const result = writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Ours.");
  const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "", text: "Ours.", paragraphId: result.kind === "written" ? result.paragraphId : "" };
  const arrived = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
  assert.equal(followHeading(b, written, arrived, (change) => b.ydoc.transact(change)).kind, "dropped");
  sync();
  assert.equal(synopsisAfter(a, "TWO"), "Theirs.");
  assert.equal(synopsisAfter(b, "TWO"), "Theirs.");
  assert.ok(!outline(b).includes("synopsis:Ours."));
});

test("two co-writers summarizing the same empty card at once keep exactly one summary, the same on both", () => {
  for (let round = 0; round < 8; round++) {
    const { a, b, sync } = replicas();
    const two = sceneOf(a, "TWO");
    const anchor = { headingId: two.headingId, sceneId: two.sceneId, baseline: "" };
    const write = (doc: ScreenplayDoc, text: string): WrittenSummary => {
      const result = writeSummary(doc, anchor, text);
      assert.equal(result.kind, "written");
      return { ...anchor, text, paragraphId: result.kind === "written" ? result.paragraphId : "" };
    };
    const ours = write(a, "Bo flees."), theirs = write(b, "Bo jumps.");
    assert.ok(ours.paragraphId.startsWith(SUMMARY_ID) && theirs.paragraphId.startsWith(SUMMARY_ID));
    const follow = (doc: ScreenplayDoc, written: WrittenSummary, arrived: Set<string>) => followHeading(doc, written, arrived, (change) => doc.ydoc.transact(change)).kind;
    // Each replica gets the other's summary and checks its own, as the Cards view does.
    const intoA = arrivedFrom(a, () => a.applyUpdate(Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc)), "remote"));
    const intoB = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
    const kinds = [follow(a, ours, intoA), follow(b, theirs, intoB)];
    const winner = ours.paragraphId < theirs.paragraphId ? ours : theirs;
    assert.deepEqual(kinds, winner === ours ? ["ok", "dropped"] : ["dropped", "ok"]);
    sync();
    assert.deepEqual(outline(a), outline(b));
    assert.equal(outline(a).filter((line) => line.startsWith("synopsis:")).length, 1);
    assert.equal(synopsisAfter(a, "TWO"), winner.text);
    // The summary that stayed is still watched, and later checks leave it alone.
    assert.equal(follow(a, ours, new Set()), winner === ours ? "ok" : "done");
    assert.equal(follow(b, theirs, new Set()), winner === theirs ? "ok" : "done");
    assert.equal(synopsisAfter(b, "TWO"), winner.text);
  }
});

test("a rewrite of the first scene's synopsis left at the start of the script by a late move goes back under its heading", () => {
  const { a, b, sync } = replicas();
  const one = sceneOf(a, "ONE");
  writeSummary(a, { headingId: one.headingId, sceneId: one.sceneId, baseline: "" }, "Old line.");
  sync();
  // A moves scene ONE below TWO while B, which hasn't seen that, rewrites ONE's synopsis.
  moveScene(a, one.sceneId, sceneOf(a, "THREE").sceneId);
  const result = writeSummary(b, { headingId: one.headingId, sceneId: one.sceneId, baseline: "Old line." }, "Ann waits for the ferry.");
  assert.equal(result.kind, "written");
  const written: WrittenSummary = { headingId: one.headingId, sceneId: one.sceneId, baseline: "Old line.", text: "Ann waits for the ferry.",
    paragraphId: result.kind === "written" ? result.paragraphId : "" };
  const arrived = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
  // The rewrite is a paragraph of its own, so nothing is left before the first line break and TWO's heading is whole.
  assert.equal(b.lead(), 0);
  assert.ok(outline(b).includes("sceneHeading:EXT. TWO - NIGHT"));
  const follow = followHeading(b, written, arrived, (change) => b.ydoc.transact(change));
  assert.equal(follow.kind, "moved");
  sync();
  assert.deepEqual(outline(a), outline(b));
  assert.equal(b.lead(), 0);
  assert.deepEqual(outline(b), ["sceneHeading:EXT. TWO - NIGHT", "action:Bo runs to the dock and jumps.", "sceneHeading:INT. ONE - DAY",
    "synopsis:Ann waits for the ferry.", "action:Ann waits.", "sceneHeading:INT. THREE - DAY", "action:Cy sleeps."]);
  if (follow.kind === "moved") written.paragraphId = follow.paragraphId;
  assert.equal(followHeading(b, written, new Set(), (change) => b.ydoc.transact(change)).kind, "ok");
});

test("two co-writers rewriting the same synopsis at once keep exactly one summary, the same on both", () => {
  for (let round = 0; round < 8; round++) {
    const { a, b, sync } = replicas();
    const two = sceneOf(a, "TWO");
    writeSummary(a, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Old line.");
    sync();
    const anchor = { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line." };
    const write = (doc: ScreenplayDoc, text: string): WrittenSummary => {
      const result = writeSummary(doc, anchor, text);
      assert.equal(result.kind, "written");
      return { ...anchor, text, paragraphId: result.kind === "written" ? result.paragraphId : "" };
    };
    const ours = write(a, "Bo flees."), theirs = write(b, "Bo jumps.");
    const follow = (doc: ScreenplayDoc, written: WrittenSummary, arrived: Set<string>) => followHeading(doc, written, arrived, (change) => doc.ydoc.transact(change)).kind;
    const intoA = arrivedFrom(a, () => a.applyUpdate(Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc)), "remote"));
    const intoB = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
    const kinds = [follow(a, ours, intoA), follow(b, theirs, intoB)];
    const winner = ours.paragraphId < theirs.paragraphId ? ours : theirs;
    assert.deepEqual(kinds, winner === ours ? ["ok", "dropped"] : ["dropped", "ok"]);
    sync();
    assert.deepEqual(outline(a), outline(b));
    assert.deepEqual(outline(a).filter((line) => line.startsWith("synopsis:")), [`synopsis:${winner.text}`], "one summary, not the two run together");
    assert.equal(synopsisAfter(a, "TWO"), winner.text);
    assert.ok(!outline(a).some((line) => line.includes("Old line.")));
  }
});

for (const [what, heading, change] of [
  ["deletes", "TWO", (doc: ScreenplayDoc, scene: string) => doc.ydoc.transact(() => { for (const id of doc.scenes().find((s) => s.sceneId === scene)!.paragraphIds) doc.deleteParagraph(id); })],
  ["omits", "TWO", (doc: ScreenplayDoc, scene: string) => omitScene(doc, scene)],
  ["deletes", "ONE", (doc: ScreenplayDoc, scene: string) => doc.ydoc.transact(() => { for (const id of doc.scenes().find((s) => s.sceneId === scene)!.paragraphIds) doc.deleteParagraph(id); })],
] as const) {
  test(`a rewrite of scene ${heading} that a co-writer ${what} at the same time leaves no text behind`, () => {
    const { a, b, sync } = replicas();
    const scene = sceneOf(a, heading);
    writeSummary(a, { headingId: scene.headingId, sceneId: scene.sceneId, baseline: "" }, "Old line.");
    sync();
    change(a, scene.sceneId);
    const expected = outline(a);
    const result = writeSummary(b, { headingId: scene.headingId, sceneId: scene.sceneId, baseline: "Old line." }, "Nobody is here.");
    assert.equal(result.kind, "written");
    const written: WrittenSummary = { headingId: scene.headingId, sceneId: scene.sceneId, baseline: "Old line.", text: "Nobody is here.",
      paragraphId: result.kind === "written" ? result.paragraphId : "" };
    const arrived = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
    assert.equal(followHeading(b, written, arrived, (edit) => b.ydoc.transact(edit)).kind, "gone");
    sync();
    assert.deepEqual(outline(a), outline(b));
    assert.deepEqual(outline(b), expected, "the neighbouring paragraphs and headings read as the co-writer left them");
    assert.equal(b.lead(), 0);
  });
}

test("typing into a synopsis while it is rewritten stays in the synopsis, never in the heading, and the summary is left to the writers", () => {
  const { a, b, sync } = replicas();
  const two = sceneOf(a, "TWO");
  writeSummary(a, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Old line.");
  sync();
  const old = a.paragraphs()[a.indexOf(two.headingId) + 1]!;
  a.insertText(old.id, "Old line.".length, " More.");
  const result = writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line." }, "Bo jumps.");
  const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line.", text: "Bo jumps.",
    paragraphId: result.kind === "written" ? result.paragraphId : "" };
  const arrived = arrivedFrom(b, () => b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote"));
  assert.equal(followHeading(b, written, arrived, (edit) => b.ydoc.transact(edit)).kind, "done");
  sync();
  assert.deepEqual(outline(a), outline(b));
  assert.ok(outline(b).includes("sceneHeading:EXT. TWO - NIGHT"));
  assert.equal(synopsisAfter(b, "TWO"), "Bo jumps. More.");
});

test("the write refuses a changed synopsis and a deleted heading", () => {
  const { b } = replicas();
  const two = sceneOf(b, "TWO");
  assert.equal(writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "Something." }, "X.").kind, "changed");
  assert.equal(writeSummary(b, { headingId: "missing", sceneId: two.sceneId, baseline: "" }, "X.").kind, "gone");
});

test("the repair after a late move is its own Undo step, and two Undos take the summary back", () => {
  const a = ScreenplayDoc.fromScript(parseFountain(SCRIPT));
  const session = new DocumentSession(ScreenplayDoc.fromUpdate(a.encodeState()));
  try {
    const b = session.doc, two = sceneOf(b, "TWO");
    moveScene(a, sceneOf(a, "TWO").sceneId, null);
    session.undo.stopCapturing();
    const result = session.edit(() => writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Bo escapes."));
    session.undo.stopCapturing();
    const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "", text: "Bo escapes.", paragraphId: result.kind === "written" ? result.paragraphId : "" };
    b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
    const repair = (change: () => void) => { session.undo.stopCapturing(); session.edit(change); session.undo.stopCapturing(); };
    assert.equal(followHeading(b, written, new Set(), repair).kind, "moved");
    assert.equal(synopsisAfter(b, "TWO"), "Bo escapes.");
    assert.equal(session.undo.undoStack.length, 2);
    session.undo.undo();
    assert.equal(synopsisAfter(b, "TWO"), "", "the first Undo takes back the repair");
    session.undo.undo();
    assert.ok(!outline(b).some((line) => line.startsWith("synopsis:")), "the second takes back the summary");
  } finally { session.destroy(); }
});

test("the same words pasted at the end of another paragraph survive a late move", () => {
  const { a, b, sync } = replicas();
  const two = sceneOf(a, "TWO");
  writeSummary(a, { headingId: two.headingId, sceneId: two.sceneId, baseline: "" }, "Old line.");
  sync();
  // The writer has pasted the exact summary at the end of a paragraph above the first scene, which comes before the
  // leftover in the script, and at the end of scene THREE's action.
  b.insertParagraph(0, { type: "action", runs: [{ text: "Prologue. Bo jumps off the dock." }] });
  const three = sceneOf(b, "THREE");
  b.insertText(three.paragraphIds.at(-1)!, plainText(b.paragraph(three.paragraphIds.at(-1)!).runs).length, " Bo jumps off the dock.");
  sync();
  moveScene(a, two.sceneId, sceneOf(a, "ONE").sceneId);
  const result = writeSummary(b, { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line." }, "Bo jumps off the dock.");
  assert.equal(result.kind, "written");
  const written: WrittenSummary = { headingId: two.headingId, sceneId: two.sceneId, baseline: "Old line.", text: "Bo jumps off the dock.",
    paragraphId: result.kind === "written" ? result.paragraphId : "" };
  b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
  assert.equal(followHeading(b, written, new Set(), (change) => b.ydoc.transact(change)).kind, "moved");
  assert.equal(synopsisAfter(b, "TWO"), "Bo jumps off the dock.");
  assert.ok(outline(b).includes("action:Prologue. Bo jumps off the dock."), "the pasted words stay");
  assert.ok(outline(b).includes("action:Cy sleeps. Bo jumps off the dock."), "the pasted words stay");
  assert.ok(outline(b).includes("action:Ann waits."), "the paragraph before the heading is untouched");
  sync();
  assert.deepEqual(outline(a), outline(b));
});
