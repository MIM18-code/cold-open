import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { moveScene, ScreenplayDoc, setSceneNumbersLocked, type Paragraph } from "@screenplay/engine";
import { cliArguments, CliError, EXIT, parseCommand } from "../src/main/cli/args.ts";
import { describePlanning, runPlanning } from "../src/main/cli/planning.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { previewSceneMove } from "../src/renderer/features/outline/plan.ts";
import { applySceneMove } from "../src/renderer/features/outline/move.ts";
import { CHANGE, changes, decide, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { force: true, recursive: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cold-open-plan-"));
  scratch.push(dir);
  const scene = (id: string): Paragraph[] => [
    { id: "h" + id, type: "sceneHeading", sceneId: id, runs: [{ text: `INT. ${id} - DAY` }] },
    { id: "a" + id, type: "action", runs: [{ text: "Red light.", italic: true }] },
  ];
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "one", type: "section", depth: 1, runs: [{ text: "One" }] },
    ...scene("A"), ...scene("B"), ...scene("C"),
    { id: "two", type: "section", depth: 1, runs: [{ text: "Two" }] },
    ...scene("D"),
  ] });
  const session = new DocumentSession(doc);
  const input = "Harbor.screenplay";
  const save = (file = input) => writeFileSync(join(dir, file), encodeNative(doc));
  save();
  const run = (...args: string[]) => {
    const command = parseCommand(args);
    if (command.kind !== "outline" && command.kind !== "review") throw new Error("Unexpected command");
    return runPlanning(command, dir);
  };
  const outline = async (...args: string[]) => {
    const result = await run("outline", input, ...args);
    assert.equal(result.kind, "outline");
    return result;
  };
  const plan = (value: unknown) => writeFileSync(join(dir, "plan.json"), JSON.stringify(value));
  return { dir, input, save, run, outline, plan, session, doc };
}

test("Terminal planning commands require explicit file names and valid local dates", () => {
  for (const name of ["review", "outline"]) {
    assert.deepEqual(cliArguments(["Cold Open", "--no-sandbox", name, "a"], true), [name, "a"]);
    assert.equal(cliArguments(["Cold Open", "script.fdx", name], true), null);
    assert.deepEqual(parseCommand([name, "--help"]), { kind: "help" });
  }
  for (const args of [
    ["outline", "A.fdx", "--out", "B.screenplay"], ["outline", "A.fdx", "--plan", "plan", "--out", "B.pdf"],
    ["review", "a.fdx", "b.screenplay"], ["review", "a.screenplay", "b.screenplay", "--from", "2026-02-29"],
    ["review", "a.screenplay", "b.screenplay", "--from", "2026-03-01", "--through", "2026-02-28"],
    ["outline", "A.fdx", "--force"], ["outline", "A.fdx", "--plan", "--out"],
  ]) assert.throws(() => parseCommand(args), (e: unknown) => e instanceof CliError && e.code === EXIT.usage, args.join(" "));
});

test("a saved scene plan matches the preview, keeps rich text, tracks the move, and never replaces a file", async () => {
  const { dir, session, doc, save, outline, plan, input } = setup();
  const stop = watchChanges(session, () => "Eli");
  try {
    setTracking(session, true);
    save();
    const original = readFileSync(join(dir, input));
    const first = await outline();
    assert.deepEqual(first.scenes.map(s => s.line), [2, 4, 6, 9]);
    assert.deepEqual(first.sections.map(s => s.sectionLine), [null, 1, 8]);
    plan({ sourceHash: first.sourceHash, sceneLines: [6, 2], sectionLine: 8, beforeSceneLine: 9,
      targets: [{ sectionLine: 8, eighths: 32 }] });
    const args = ["--plan", "plan.json"];
    const preview = await outline(...args);
    assert.equal(preview.output, undefined);
    assert.equal(preview.changed, true);
    assert.deepEqual(preview.afterSceneLines, [4, 2, 6, 9]);
    assert.ok(preview.acts[2]!.afterEighths > preview.acts[2]!.eighths);
    assert.equal(preview.acts[2]!.overTargetEighths, preview.acts[2]!.afterEighths - 32);
    const written = await outline(...args, "--out", "Plan.screenplay");
    assert.deepEqual(written.acts, preview.acts);
    const copy = decodeNative(readFileSync(written.output!)).doc;
    try {
      assert.deepEqual(copy.paragraphs().map(p => p.id), ["one", "hB", "aB", "two", "hA", "aA", "hC", "aC", "hD", "aD"]);
      assert.deepEqual(copy.paragraph("aC").runs, doc.paragraph("aC").runs);
      assert.ok(changes(copy).some(c => c.move && c.author === "Cold Open CLI"));
    } finally { copy.ydoc.destroy(); }
    for (const path of [input, "Plan.screenplay"]) {
      await assert.rejects(outline(...args, "--out", path), (e: unknown) => e instanceof CliError && e.code === EXIT.output);
    }
    assert.deepEqual(readFileSync(join(dir, input)), original);
  } finally { stop(); session.destroy(); }
});

test("outline hides inline notes in act, section and heading labels but preserves them in the copy", async () => {
  const { session, doc, save, outline, plan } = setup();
  try {
    session.edit(() => {
      doc.insertFormatted("one", 0, "Private act", { note: true });
      doc.insertFormatted("hA", 0, "Private heading", { note: true });
    });
    save();
    const first = await outline();
    assert.equal(first.sections[1]?.title, "One");
    assert.equal(first.acts[1]?.title, "One");
    assert.equal(first.scenes[0]?.heading, "INT. A - DAY");
    plan({ sourceHash: first.sourceHash, sceneLines: [2], sectionLine: 8, beforeSceneLine: 9 });
    const written = await outline("--plan", "plan.json", "--out", "Copy.screenplay");
    assert.doesNotMatch(JSON.stringify([written, first]), /Private (act|heading)/i);
    const copy = decodeNative(readFileSync(written.output!)).doc;
    try {
      for (const id of ["one", "hA"]) assert.deepEqual(copy.paragraph(id).runs, doc.paragraph(id).runs);
    } finally { copy.ydoc.destroy(); }
  } finally { session.destroy(); }
});

test("Fountain section annotations never reach act names or nested paths", async () => {
  const { dir, run, session } = setup();
  try {
    writeFileSync(join(dir, "Boat.fountain"), "# Act One [[private casting note]]\n\n## Ferry [[phone]]\n\nINT. CABIN - DAY\n\nA light blinks.\n");
    const outline = await run("outline", "Boat.fountain");
    assert.equal(outline.kind, "outline");
    assert.doesNotMatch(JSON.stringify(outline), /private casting note|phone/);
    assert.equal(outline.sections[2]?.title, "Act One › Ferry");
    assert.equal(outline.acts[1]?.title, "Act One");
  } finally { session.destroy(); }
});

test("stale, repeated and misplaced scene lines and production locks leave no output", async () => {
  const { dir, session, doc, save, outline, plan } = setup();
  try {
    const { sourceHash } = await outline();
    const move = { sourceHash, sceneLines: [2], sectionLine: 8, beforeSceneLine: null };
    const run = () => outline("--plan", "plan.json", "--out", "Copy.screenplay");
    for (const change of [
      { sourceHash: "0".repeat(64) }, { sceneLines: [2, 2] }, { sceneLines: [3] }, { sectionLine: 2 },
      { beforeSceneLine: 4 }, { beforeSceneLine: 2 }, { sceneLines: [9] }, { typo: true },
      { targets: [{ sectionLine: 99, eighths: 16 }] }, { targets: [{ sectionLine: 8, eighths: 2.5 }] },
    ]) {
      plan({ ...move, ...change });
      await assert.rejects(run(), (e: unknown) => e instanceof CliError && (e.code === EXIT.input || e.code === EXIT.script));
    }
    setSceneNumbersLocked(doc, true);
    save();
    const locked = await outline();
    assert.match(locked.blocked!, /Lock Scene Numbers/);
    plan({ ...move, sourceHash: locked.sourceHash });
    const preview = await outline("--plan", "plan.json");
    assert.equal(preview.blocked, locked.blocked);
    assert.equal(preview.changed, true);
    assert.equal(preview.output, undefined);
    await assert.rejects(run(), /Lock Scene Numbers/);
    assert.equal(existsSync(join(dir, "Copy.screenplay")), false);
  } finally { session.destroy(); }
});

test("a review distinguishes the old position of a tracked scene from its position in the saved draft", async () => {
  const { session, doc, run, save } = setup();
  const stop = watchChanges(session, () => "Mira");
  try {
    setTracking(session, true);
    save("Earlier.screenplay");
    session.edit(() => moveScene(doc, "B", null));
    save("Later.screenplay");
    const review = await run("review", "Earlier.screenplay", "Later.screenplay");
    assert.equal(review.kind, "review");
    assert.deepEqual(review.edits[0]!.move, {
      headings: ["INT. B - DAY"], wasAfter: "INT. A - DAY", nowAfter: "INT. D - DAY",
    });
    assert.match(describePlanning(review), /Was after INT\. A - DAY · Now after INT\. D - DAY/);
  } finally { stop(); session.destroy(); }
});

test("review distinguishes pending edits from accepted text and filters by writer and the local calendar", async () => {
  const { session, doc, run, save } = setup();
  const stop = watchChanges(session, () => "Mira");
  try {
    setTracking(session, true);
    session.edit(() => doc.replaceText("aA", 0, 3, "Blue"));
    save("A.screenplay");
    save("B.screenplay");
    const args = ["review", "A.screenplay", "B.screenplay"];
    const review = async (...extra: string[]) => {
      const result = await run(...args, ...extra);
      assert.equal(result.kind, "review");
      return result;
    };
    assert.equal((await review()).counts.matched, 0);
    const shared = (await review("--include-shared")).edits[0]!;
    assert.equal(shared.inDraft, "both");
    decide(session, changes(doc), "accept");
    save("B.screenplay");
    const one = await review("--author", "Mira", "--from", shared.day, "--through", shared.day);
    assert.deepEqual(one.counts, { earlier: 1, later: 0, matched: 1 });
    assert.equal(one.edits[0]!.inDraft, "earlier");
    assert.equal(one.edits[0]!.removed, "Red");
    assert.equal(one.edits[0]!.added, "Blue");
    assert.equal((await review("--author", "Eli")).counts.matched, 0);
    assert.equal((await review("--through", "2000-01-01")).counts.matched, 0);
  } finally { stop(); session.destroy(); }
});

test("CLI review excludes private notes from tracked additions, deletions, headings and moves", async () => {
  const { doc, session, save, run } = setup();
  const stop = watchChanges(session, () => "Jo");
  try {
    session.edit(() => {
      doc.insertFormatted("hB", 0, "private heading", { note: true });
      doc.insertFormatted("hA", 0, "private neighbor", { note: true });
      doc.insertFormatted("aB", 3, "private deletion", { note: true });
      doc.insertParagraph(2, { id: "hidden", type: "note", runs: [{ text: "private block" }] });
    });
    setTracking(session, true);
    save("Before.screenplay");
    session.edit(() => doc.deleteParagraph("hidden"));
    session.edit(() => doc.replaceText("aB", 0, "Redprivate deletion".length, "Green"));
    session.edit(() => doc.insertFormatted("aD", 0, "private addition", { note: true }));
    // A replacement inherits the first character's note formatting.
    session.edit(() => doc.replaceText("aD", 0, "private addition".length, "private replacement"));
    const move = previewSceneMove(session.script(), ["B"], { sectionId: "two", beforeSceneId: null });
    assert.equal(applySceneMove(session, move, false, "ai-apps"), true);
    save("After.screenplay");
    const review = await run("review", "Before.screenplay", "After.screenplay");
    assert.equal(review.kind, "review");
    assert.doesNotMatch(JSON.stringify(review), /private (heading|neighbor|deletion|addition|replacement|block)/i);
    assert.match(describePlanning(review), /Green/);
    assert.match(describePlanning(review), /Red/);
    const moved = review.edits.find(e => e.move)!;
    assert.equal(moved.move?.proposedBy, "ai-apps");
    assert.equal(moved.author, "Jo");
    assert.match(describePlanning(review), /Suggested via AI Apps · Approved by Jo/);
    assert.equal(applySceneMove(session, previewSceneMove(session.script(), ["B"],
      { sectionId: "two", beforeSceneId: "D" }), false), true);
    assert.ok(changes(doc).some(c => c.move && !c.move.proposedBy));
  } finally { stop(); session.destroy(); }
});

test("a deleted note stays private after its paragraph becomes printed action", async () => {
  const { doc, session, run, save } = setup();
  const stop = watchChanges(session, () => "Jo");
  try {
    session.edit(() => {
      doc.setType("aB", "note");
      doc.insertText("aB", 0, "Call Sam. ");
    });
    setTracking(session, true);
    save("Before.screenplay");
    session.edit(() => doc.deleteText("aB", 0, "Call Sam. ".length));
    session.edit(() => doc.setType("aB", "action"));
    save("After.screenplay");
    const review = await run("review", "Before.screenplay", "After.screenplay");
    assert.equal(review.kind, "review");
    assert.doesNotMatch(JSON.stringify(review), /Call Sam/);
    assert.equal(changes(doc)[0]!.removed.runs[0]?.text, "Call Sam. ");
    decide(session, changes(doc), "reject");
    assert.match(doc.paragraph("aB").runs.map(run => run.text).join(""), /Call Sam/);
  } finally { stop(); session.destroy(); }
});

test("a legacy deletion without its original paragraph type stays local", async () => {
  const { doc, session, run, save } = setup();
  const stop = watchChanges(session, () => "Jo");
  try {
    setTracking(session, true);
    save("Before.screenplay");
    session.edit(() => doc.deleteText("aA", 0, 3));
    const key = CHANGE + changes(doc)[0]!.id;
    const legacy = { ...(doc.meta.get(key) as Record<string, unknown>) };
    assert.equal(legacy.removedFromPrint, true);
    delete legacy.removedFromPrint;
    doc.meta.set(key, legacy);
    save("After.screenplay");
    const review = await run("review", "Before.screenplay", "After.screenplay");
    assert.equal(review.kind, "review");
    assert.deepEqual(review.edits, []);
    assert.equal(changes(doc)[0]!.removed.runs[0]?.text, "Red");
    decide(session, changes(doc), "reject");
    assert.match(doc.paragraph("aA").runs.map(run => run.text).join(""), /^Red/);
  } finally { stop(); session.destroy(); }
});

test("the saved TV plan stops before the printed end of the act", async () => {
  const { session, doc, save, outline, plan } = setup();
  try {
    session.edit(() => {
      doc.setType("one", "newAct");
      doc.setType("two", "newAct");
      doc.insertParagraph(doc.indexOf("two"), { type: "endOfAct", id: "end-one", runs: [{ text: "END ONE" }] });
      doc.insertParagraph(doc.paragraphs().length, { type: "endOfAct", id: "end-two", runs: [{ text: "END TWO" }] });
    });
    save();
    const first = await outline();
    assert.deepEqual(first.acts.map(a => a.title), ["Before first section", "One", "Two"]);
    plan({ sourceHash: first.sourceHash, sceneLines: [6], sectionLine: 9, beforeSceneLine: null });
    const moved = await outline("--plan", "plan.json", "--out", "TV.screenplay");
    const copy = decodeNative(readFileSync(moved.output!)).doc;
    try {
      assert.deepEqual(copy.paragraphs().map(p => p.id), ["one", "hA", "aA", "hB", "aB", "end-one", "two", "hD", "aD", "hC", "aC", "end-two"]);
    } finally { copy.ydoc.destroy(); }
  } finally { session.destroy(); }
});
