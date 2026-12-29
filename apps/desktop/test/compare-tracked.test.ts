import assert from "node:assert/strict";
import { test } from "node:test";
import { ScreenplayDoc } from "@screenplay/engine";
import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { draftFromFile, nativeDraft } from "../src/renderer/features/compare/load.ts";
import { compareProposals, filterEdits, proposals, type Proposal } from "../src/renderer/features/compare/tracked.ts";
import { changes, decide, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

test("the same wording can have different pending edits in two drafts", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "scene", sceneId: "one", sceneNumber: "7A", type: "sceneHeading", runs: [{ text: "INT. CABIN - NIGHT" }] },
    { id: "line", type: "action", runs: [{ text: "Red light." }] },
  ] });
  const session = new DocumentSession(doc);
  const stop = watchChanges(session, () => "Mira");
  try {
    setTracking(session, true);
    session.edit(() => doc.replaceText("line", 0, 3, "Blue"));
    const earlier = nativeDraft(encodeNative(doc), "First pass");
    assert.equal(earlier.pending?.length, 1);
    assert.equal(compareProposals(earlier.pending!, proposals(doc))[0]!.inDraft, "both");
    decide(session, changes(doc), "accept");
    const later = nativeDraft(encodeNative(doc), "Second pass");
    assert.deepEqual(later.script, earlier.script);
    const [edit] = compareProposals(earlier.pending!, later.pending!);
    assert.equal(edit!.author, "Mira");
    assert.equal(edit!.inDraft, "earlier");
    assert.equal(edit!.removed, "Red");
    assert.equal(edit!.added, "Blue");
    assert.equal(edit!.scene, "7A  INT. CABIN - NIGHT");
    assert.deepEqual(changes(doc), []);
  } finally {
    stop();
    session.destroy();
    doc.ydoc.destroy();
  }
});

test("a Fountain author credit gives no information about individual edits", () => {
  const file = { path: "/tmp/Cabin.fountain", name: "Cabin.fountain", data: new TextEncoder().encode("Author: Mira\n\nINT. CABIN - NIGHT\n\nRed light.") };
  assert.equal(draftFromFile(file).pending, undefined);
});

const sample: Proposal = {
  id: "one", sessionId: "ours", author: "Mira", time: new Date(2026, 2, 8, 0, 0).getTime(), added: "Red", removed: "",
};

test("a proposal carried across a save stays shared. Retyping into it shows the two recorded versions", () => {
  const move = { ...sample, id: "move", added: "", move: { headings: ["EXT. RIVER - NIGHT"], wasAfter: "INT. CABIN - NIGHT" } };
  const earlier = [sample, move];
  const renamed = { ...move.move, headings: ["EXT. HARBOR - NIGHT"] };
  const later = [{ ...sample, added: "Red light." }, { ...move, move: renamed, at: { paragraphId: "b", offset: 0 } }];
  const rows = compareProposals(earlier, later);
  assert.deepEqual(rows.map(row => [row.inDraft, row.added]), [["later", "Red light."], ["both", ""], ["earlier", "Red"]]);
  assert.deepEqual(rows[1]!.move, renamed);
  assert.equal(compareProposals([sample], [{ ...sample, author: "Jo" }]).length, 2);
  assert.equal(compareProposals([sample], [{ ...sample, id: "other" }]).length, 2);
});

test("writer and inclusive local edit dates work together across a clock change", () => {
  const day = "2026-03-08";
  const filter = { from: day, through: day, author: "Mira", includeShared: false };
  const shared = { ...sample, id: "both" };
  const rows = compareProposals([shared], [
    { ...sample, id: "previous", time: sample.time - 1 }, sample,
    { ...sample, id: "other writer", author: "Jo" }, shared,
    { ...sample, id: "end", time: new Date(2026, 2, 8, 23, 59, 59, 999).getTime() },
    { ...sample, id: "next", time: new Date(2026, 2, 9).getTime() },
    { ...sample, id: "invalid", time: Number.MAX_VALUE },
  ]);
  assert.deepEqual(filterEdits(rows, filter).map(edit => edit.id), ["end", "one"]);
  assert.equal(filterEdits(rows, { ...filter, includeShared: true }).length, 3);
  assert.deepEqual(filterEdits(rows, { ...filter, author: "Jo" }).map(edit => edit.id), ["other writer"]);
  assert.deepEqual(filterEdits(rows, { ...filter, through: "2026-03-07" }), []);
  assert.deepEqual(filterEdits(rows, { ...filter, from: "", through: "2026-03-07" }).map(edit => edit.id), ["previous"]);
});

test("a leading hard break navigates to the added scene and a deletion names the removed heading", () => {
  for (const adding of [true, false]) {
    const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
      { id: "h", type: "sceneHeading", runs: [{ text: "INT. CABIN - NIGHT" }] },
      { id: "a", type: "action", runs: [{ text: "Below deck." }] },
      { id: "next", type: "sceneHeading", runs: [{ text: "EXT. DOCK - DAY" }] },
    ] });
    const session = new DocumentSession(doc);
    const stop = watchChanges(session, () => "Jo");
    try {
      setTracking(session, true);
      if (adding) session.edit(() => doc.insertParagraph(2, {
        id: "inserted", type: "sceneHeading", runs: [{ text: "INT. GALLEY - DAY" }],
      }));
      else session.edit(() => doc.deleteParagraph("next"));
      const [edit] = proposals(doc);
      assert.equal(edit?.scene, adding ? "INT. GALLEY - DAY" : "EXT. DOCK - DAY");
      if (adding) assert.deepEqual(edit.at, { paragraphId: "inserted", offset: 0 });
    } finally { stop(); session.destroy(); }
  }
});
