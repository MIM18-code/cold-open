import test from "node:test";
import assert from "node:assert/strict";
import { counted } from "../src/shared/channels/backlot.ts";
import { castLines, planGroups } from "../src/renderer/features/backlot/plan-text.ts";

test("Backlot's import plan reads as writer-facing groups", () => {
  const plan = { unresolved: [], matched: [{ number: "1", heading: "INT. ROOM - DAY" }], headingChanged: [{ number: "2", heading: "EXT. CUL-DE-SAC - NIGHT", previousHeading: "EXT. STREET - NIGHT" }],
    pagesChanged: [{ number: "3", heading: "INT. TRUCK - NIGHT", pagesChanged: { from: 9, to: 4 } }], castRemoved: [{ number: "4", heading: "EXT. LOT - NIGHT", castRemoved: ["MAYA", "JERRY"] }], revision: { label: "Blue", color: "blue" } };
  const groups = planGroups(plan, "add");
  assert.deepEqual(groups.map(g => g.key), ["headingChanged", "pagesChanged", "castRemoved", "matched"]);
  assert.deepEqual(groups[0]!.rows, ["2 · EXT. CUL-DE-SAC - NIGHT: was EXT. STREET - NIGHT"]);
  assert.deepEqual(groups[1]!.rows, ["3 · INT. TRUCK - NIGHT: 1 1/8 → 4/8 pages"]);
  assert.match(groups[2]!.title, /kept/);
  assert.match(groups[2]!.title, /only adds/);
  assert.match(planGroups(plan, "none")[2]!.title, /kept, because cast assignments are left unchanged/);
  assert.match(planGroups(plan, "sync")[2]!.title, /removes/);
  assert.deepEqual(groups[2]!.rows, ["4 · EXT. LOT - NIGHT: − MAYA, JERRY"]);
});

import { productionReviewGroup, partialListNote, PRODUCTION_SOURCE_LABELS } from "../src/renderer/features/backlot/plan-text.ts";

test("Backlot's own review of the changed scenes reads as one group, issued days named by their own numbers", () => {
  const group = productionReviewGroup([
    { sceneId: "a", number: "12", heading: "EXT. PIER - NIGHT", kinds: ["heading"], scheduled: true, issuedCallSheet: false, issuedNumbers: [] },
    // A change to 16 whose split part 16A is on the issued day.
    { sceneId: "b", number: "16", heading: "EXT. LIGHTHOUSE - NIGHT", kinds: ["length"], scheduled: true, issuedCallSheet: true, issuedNumbers: ["16A"] },
    { sceneId: "c", number: "20", heading: "INT. HUT - DAY", kinds: ["omitted"], scheduled: true, issuedCallSheet: true, issuedNumbers: ["20", "20A"] },
  ]);
  assert.match(group.title, /^Checked by Backlot/);
  assert.deepEqual(group.rows, [
    "12 · EXT. PIER - NIGHT: scheduled",
    "16 · EXT. LIGHTHOUSE - NIGHT: scheduled; 16A is on a day with an issued call sheet",
    "20 · INT. HUT - DAY: scheduled; 20, 20A are on a day with an issued call sheet",
  ]);
  assert.deepEqual(productionReviewGroup([]), { title: "Checked by Backlot: no changed scene is scheduled.", rows: [] });
});

test("the production panel names where its schedule flags came from", () => {
  assert.deepEqual(PRODUCTION_SOURCE_LABELS, { live: "Live from Backlot", service: "From Backlot on this Mac", file: "From the Backlot project file (update Backlot for live updates)", closed: "From the Backlot project file (Backlot isn’t running)" });
  assert.equal(partialListNote(0, 1), "Backlot sent part of the list (0 of 1 scene).");
  assert.equal(partialListNote(800, 1214), "Backlot sent part of the list (800 of 1,214 scenes).");
});

test("a cast change says who, and how they are in the scene now", () => {
  assert.deepEqual(castLines([
    { name: "ADA", from: "speaks", to: null }, { name: "BOB", from: null, to: "speaks" }, { name: "DOG", from: null, to: "silent" }, { name: "JO", from: null, to: "silent" },
    { name: "KIM", from: "silent", to: "speaks" }, { name: "LEE", from: "speaks", to: "silent" }, { name: "MAX", from: "silent", to: "absent" },
    { name: "NAN", from: "absent", to: null }, { name: "OLA", from: "silent", to: null },
  ]), [
    "Characters removed: ADA", "Characters added: BOB", "Characters added without a line: DOG, JO", "Characters who now have a line: KIM",
    "Characters now without a line: LEE", "Characters marked not in the scene: MAX", "Characters no longer marked not in the scene: NAN", "Characters without a line removed: OLA",
  ]);
});

test("the first import counts distinct roles, lists each new scene once and keeps decisions about other cast visible", () => {
  const rows = ["LEE", "JEN", "LEE", "MAY", "JO", "LEE"].map((name, i) => ({
    number: String(i + 1), heading: `SET ${i + 1}`, castAdded: [name], characterNames: [name],
  }));
  const plan = { added: rows, castAdded: rows, castApplied: rows };
  const review = planGroups(plan, "add");
  assert.deepEqual(review.map(group => group.title), ["New scenes", "4 roles across 6 scenes"]);
  assert.equal(review[0]!.rows[0], "1 · SET 1: LEE");
  assert.deepEqual(review[1]!.rows, ["LEE, JEN, MAY, JO"]);
  assert.match(planGroups(plan, "none")[1]!.title, /unchanged/);
  const change = { number: "2A", castAdded: ["KIM"], castRemoved: ["MAX"] };
  const later = planGroups({ ...plan, castApplied: [...rows, change], castRemoved: [change] }, "sync");
  assert.deepEqual(later.find(group => group.key === "castApplied")?.rows, ["2A: + KIM; − MAX"]);
  assert.deepEqual(later.find(group => group.key === "castRemoved")?.rows, ["2A: − MAX"]);
});

test("counts name one thing in the singular", () => {
  assert.equal(counted(1, "new breakdown element"), "1 new breakdown element");
  assert.equal(counted(0, "new scene"), "0 new scenes");
  assert.equal(counted(1214, "new scene"), "1,214 new scenes");
});
