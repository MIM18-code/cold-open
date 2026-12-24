import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type OtherNames, type Paragraph, type Script, ScreenplayDoc, applyTextEdits, castList, characterName, characterPresence, characterReport, dialogueReport, findMentions, introductionMatches, locationReport, omitScene, paginate, parseFdx, parseFountain, parseHeading,
  plainText, planRename, renameSilentCast, sceneReport, sceneSpeakerReport, sceneSummaries, scenesOf, scriptStatistics, setSilentCast, sidesScript, toCsv, unomitScene, writeFdx, writeFountain,
} from "../src/index.ts";

const SOURCE = `Title: SYNTHETIC
Author: Test Writer

EXT. SALVAGE YARD - DAWN

Rows of crushed sedans. NELL (40s) kicks the tire. A tall man, VERN (60), watches from the shed.

NELL
(to Vern)
You and me had a deal, Nell says to nobody.

VERN (V.O.)
Nobody asked you.

INT. SHED - DAY

Vern sets down a mug. Nell enters.

NELL (CONT'D)
Where is it?

VERN
Gone.

NELL
Gone where, Vern?

INT. SHED - NIGHT

The shed is dark. NELL waits. A stranger, MARA (20s), steps in.

MARA
Hello.

EXT. ROAD - CONTINUOUS

Empty road.
`;

const script = parseFountain(SOURCE);

test("normalizes cue names", () => {
  assert.equal(characterName("ROBERT (V.O.)"), "ROBERT");
  assert.equal(characterName("Robert (CONT'D)"), "ROBERT");
  assert.equal(characterName("ROBERT (O.S.) (CONT'D)"), "ROBERT");
  assert.equal(characterName("ROBERT CONT'D"), "ROBERT");
  assert.equal(characterName("  Mary   Ann ^"), "MARY ANN");
});

test("parses headings", () => {
  assert.deepEqual(parseHeading("INT. KITCHEN - NIGHT"), { setting: "INT", location: "KITCHEN", timeOfDay: "NIGHT" });
  assert.deepEqual(parseHeading("EXT./INT. CAR (MOVING) - DAY"), { setting: "INT/EXT", location: "CAR", timeOfDay: "DAY" });
  assert.deepEqual(parseHeading("I/E. DOORWAY -- LATER"), { setting: "INT/EXT", location: "DOORWAY", timeOfDay: "LATER" });
  assert.deepEqual(parseHeading("12 INT. THE BAR - THE WEST SIDE - DUSK"), { setting: "INT", location: "THE BAR - THE WEST SIDE", timeOfDay: "DUSK" });
  assert.deepEqual(parseHeading("EXT. FIELD"), { setting: "EXT", location: "FIELD", timeOfDay: "" });
  assert.deepEqual(parseHeading("INTERCUT PHONE CALL"), { setting: "", location: "INTERCUT PHONE CALL", timeOfDay: "" });
});

test("character report counts speeches, scenes, words and pages", () => {
  const rows = characterReport(script);
  assert.deepEqual(rows.map((r) => r.name), ["NELL", "VERN", "MARA"]);
  const nell = rows[0]!;
  assert.equal(nell.speaking, true);
  assert.equal(nell.speeches, 3);
  assert.equal(nell.dialogueScenes, 2);
  assert.equal(nell.scenes, 3);
  assert.equal(nell.words, 10 + 3 + 3);
  assert.equal(nell.firstScene, "1");
  assert.equal(nell.lastScene, "3");
  assert.equal(nell.firstPage, "1");
  assert.equal(nell.pages, 1);
  const vern = rows[1]!;
  assert.equal(vern.speeches, 2);
  assert.equal(vern.scenes, 2);
  assert.equal(vern.dialogueScenes, 2);
  const mara = rows[2]!;
  assert.equal(mara.speeches, 1);
  assert.equal(mara.firstScene, "3");
  // Nell is first named in the opening action, before her first cue.
  assert.equal(script.paragraphs.find((p) => p.id === nell.firstParagraphId)?.type, "action");
  assert.equal(script.paragraphs.find((p) => p.id === mara.firstParagraphId)?.type, "action");
});

test("character presence lists each character's scenes, with the speeches in each", () => {
  const scenes = scenesOf(script.paragraphs).map((scene) => scene.sceneId);
  assert.deepEqual(characterPresence(script), [
    { name: "NELL", speeches: 3, scenes: [{ sceneId: scenes[0], speeches: 1, how: "speaks" }, { sceneId: scenes[1], speeches: 2, how: "speaks" }, { sceneId: scenes[2], speeches: 0, how: "named" }] },
    { name: "VERN", speeches: 2, scenes: [{ sceneId: scenes[0], speeches: 1, how: "speaks" }, { sceneId: scenes[1], speeches: 1, how: "speaks" }] },
    { name: "MARA", speeches: 1, scenes: [{ sceneId: scenes[2], speeches: 1, how: "speaks" }] },
  ]);
  // The same people in the same scenes as the character report.
  for (const row of characterReport(script)) {
    const presence = characterPresence(script).find((p) => p.name === row.name)!;
    assert.equal(presence.scenes.length, row.scenes);
    assert.equal(presence.scenes.filter((scene) => scene.speeches).length, row.dialogueScenes);
    assert.equal(presence.speeches, row.speeches);
  }
  assert.deepEqual(characterPresence({ titlePage: [], paragraphs: [] }), []);
});

test("characters introduced in caps in action but silent get their own row", () => {
  const withSilent = parseFountain(`EXT. YARD - DAY

GUS (50s) leans on a fence. Later Gus nods. A dog, REX, barks.

INT. HOUSE - DAY

Gus comes in.

FADE OUT.
`);
  const rows = characterReport(withSilent);
  assert.deepEqual(rows.map((r) => [r.name, r.speaking, r.speeches, r.scenes]), [["GUS", false, 0, 2]]);
  assert.equal(rows[0]!.firstScene, "1");
  assert.equal(rows[0]!.words, 0);
});

test("scene report: heading parts, characters, words, eighths", () => {
  const rows = sceneReport(script);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => [r.number, r.setting, r.location, r.timeOfDay]), [
    ["1", "EXT", "SALVAGE YARD", "DAWN"],
    ["2", "INT", "SHED", "DAY"],
    ["3", "INT", "SHED", "NIGHT"],
    ["4", "EXT", "ROAD", "CONTINUOUS"],
  ]);
  assert.deepEqual(rows[1]!.characters, ["NELL", "VERN"]);
  assert.deepEqual(rows[3]!.characters, []);
  assert.equal(rows[3]!.words, 2);
  assert.ok(rows.every((r) => r.eighths >= 1 && r.page === "1"));
  assert.match(rows[0]!.length, /^\d/);
});

test("scene numbers use the printed number when the script has one", () => {
  const numbered = parseFountain("INT. A - DAY #12#\n\nText.\n\nINT. B - DAY\n\nMore.\n");
  assert.deepEqual(sceneReport(numbered).map((r) => r.number), ["12", "2"]);
});

test("location report groups scenes by location and INT/EXT", () => {
  const rows = locationReport(script);
  assert.deepEqual(rows.map((r) => [r.setting, r.location, r.scenes, r.sceneNumbers.join(",")]), [
    ["EXT", "SALVAGE YARD", 1, "1"],
    ["INT", "SHED", 2, "2,3"],
    ["EXT", "ROAD", 1, "4"],
  ]);
  const total = sceneReport(script).reduce((sum, r) => sum + r.eighths, 0);
  assert.equal(rows.reduce((sum, r) => sum + r.eighths, 0), total);
  assert.equal(script.paragraphs.find((p) => p.id === rows[1]!.firstHeadingId)?.type, "sceneHeading");
});

test("statistics", () => {
  const stats = scriptStatistics(script);
  assert.equal(stats.scenes, 4);
  assert.equal(stats.pages, 1);
  assert.equal(stats.speakingCharacters, 3);
  assert.equal(stats.locations, 3);
  assert.equal(stats.elements.sceneHeading, 4);
  assert.equal(stats.elements.character, 6);
  assert.ok(stats.dialogueWords > 0 && stats.actionWords > 0);
  assert.ok(Math.abs(stats.dialogueShare + stats.actionShare - 1) < 1e-9);
  assert.equal(stats.longestScene?.eighths, Math.max(...sceneReport(script).map((r) => r.eighths)));
});

test("cast list in order of first speech", () => {
  assert.deepEqual(castList(script), [
    { name: "NELL", speeches: 3, firstScene: "1" },
    { name: "VERN", speeches: 2, firstScene: "1" },
    { name: "MARA", speeches: 1, firstScene: "3" },
  ]);
});

test("sides keep chosen scenes in script order, the title page and the scene numbers", () => {
  const scenes = scenesOf(script.paragraphs);
  const sides = sidesScript(script, [scenes[2]!.sceneId, scenes[0]!.sceneId]);
  assert.deepEqual(sides.titlePage, script.titlePage);
  const headings = sides.paragraphs.filter((p) => p.type === "sceneHeading");
  assert.deepEqual(headings.map((p) => [plainText(p.runs), p.sceneNumber]), [["EXT. SALVAGE YARD - DAWN", "1"], ["INT. SHED - NIGHT", "3"]]);
  assert.ok(sides.paragraphs.some((p) => plainText(p.runs).includes("MARA")));
  assert.ok(!sides.paragraphs.some((p) => plainText(p.runs).includes("Where is it?")));
  // The source script is untouched.
  assert.equal(script.paragraphs.find((p) => p.type === "sceneHeading")?.sceneNumber, undefined);
  // Sides survive both export formats.
  assert.equal(scenesOf(parseFountain(writeFountain(sides)).paragraphs).length, 2);
  assert.equal(scenesOf(parseFdx(writeFdx(sides)).paragraphs).length, 2);
  assert.deepEqual(sidesScript(script, []).paragraphs, []);
});

test("mentions are whole-word and case-aware", () => {
  assert.deepEqual(
    findMentions("ROBERT runs. Robert's gun. robert? Roberta. ROBERT-san", "Robert").map((m) => [m.from, m.to, m.style]),
    [[0, 6, "caps"], [13, 19, "proper"]],
  );
  assert.deepEqual(findMentions("John Smith and JOHN  SMITH", "John Smith").map((m) => m.style), ["proper", "caps"]);
});

function applyPlan(doc: ScreenplayDoc, plan: ReturnType<typeof planRename>): void {
  for (const edit of plan.edits) {
    doc.insertText(edit.paragraphId, edit.to, edit.text);
    doc.deleteText(edit.paragraphId, edit.from, edit.to - edit.from);
  }
}

test("rename plans cues and mentions and keeps extensions", () => {
  const plan = planRename(script, "Vern", "Bo");
  assert.equal(plan.cues, 2);
  assert.equal(plan.upper, "BO");
  assert.equal(plan.proper, "Bo");
  // Mentions: "VERN (60)" in action, "(to Vern)" is Nell's, "Vern sets down", "Gone where, Vern?".
  assert.equal(plan.mentions, 3 + 1);
  const doc = ScreenplayDoc.fromScript(script);
  applyPlan(doc, plan);
  const after = doc.toScript();
  const texts = after.paragraphs.map((p) => plainText(p.runs));
  assert.ok(texts.includes("BO (V.O.)"));
  assert.ok(texts.includes("BO"));
  assert.ok(texts.includes("(to Bo)"));
  assert.ok(texts.includes("Gone where, Bo?"));
  assert.ok(texts.some((t) => t.includes("BO (60)")));
  assert.ok(!texts.some((t) => /vern/i.test(t)));
  assert.equal(after.paragraphs.length, script.paragraphs.length);
  const changed = new Set(plan.edits.map((e) => e.paragraphId));
  script.paragraphs.forEach((p, i) => {
    if (!changed.has(p.id)) assert.equal(plainText(after.paragraphs[i]!.runs), plainText(p.runs));
  });
});

test("rename keeps formatting of the replaced text and leaves headings and lower case alone", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. ROBERT'S HOUSE - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "Hi " }, { text: "Robert", bold: true }, { text: " and a robert." }] },
  ] });
  const plan = planRename(doc.toScript(), "ROBERT", "Bob");
  assert.deepEqual(plan.edits.map((e) => [e.paragraphId, e.text]), [["a", "Bob"]]);
  applyPlan(doc, plan);
  assert.deepEqual(doc.toScript().paragraphs[1]!.runs, [{ text: "Hi " }, { text: "Bob", bold: true }, { text: " and a robert." }]);
});

test("renaming to the same name or an empty name changes nothing", () => {
  assert.equal(planRename(script, "NELL", "Nell").edits.length, 0);
  assert.equal(planRename(script, "NELL", "  ").edits.length, 0);
  assert.equal(planRename(script, "ZELDA", "Somebody").edits.length, 0);
});

test("CSV quotes commas, quotes and line breaks and starts with a byte order mark", () => {
  const csv = toCsv(["Name", "Note"], [["A, B", 'say "hi"'], ["C", "two\nlines"], ["Zoë", 3]]);
  assert.equal(csv, '﻿Name,Note\r\n"A, B","say ""hi"""\r\nC,"two\nlines"\r\nZoë,3\r\n');
});

test("reports and a rename plan run on a long script in a few seconds", () => {
  const lines: string[] = [];
  for (let i = 0; i < 300; i++) {
    lines.push(`INT. PLACE ${i % 17} - DAY`, "", `Action with ALICE (30s) and BOB number ${i}.`, "", "ALICE", `Line ${i} of dialogue that runs on a little.`, "", "BOB", "Reply.", "");
  }
  const big = parseFountain(lines.join("\n"));
  const pagination = paginate(big);
  const started = performance.now();
  assert.equal(characterReport(big, pagination).length, 2);
  const scenes = sceneReport(big, pagination);
  locationReport(big, pagination, scenes);
  scriptStatistics(big, pagination, scenes);
  const plan = planRename(big, "ALICE", "AL");
  assert.equal(plan.cues, 300);
  assert.equal(plan.mentions, 300);
  assert.ok(performance.now() - started < 3000);
});

test("locations and statistics from a scene report already made are the same as from scratch", () => {
  const pagination = paginate(script);
  const scenes = sceneReport(script, pagination);
  assert.deepEqual(locationReport(script, pagination, scenes), locationReport(script, pagination));
  assert.deepEqual(scriptStatistics(script, pagination, scenes), scriptStatistics(script, pagination));
});

test("applyTextEdits gives the same document as one edit at a time, with formatting kept, and is fast on a long script", () => {
  const paragraphs: Paragraph[] = [];
  for (let i = 0; i < 1500; i++) {
    paragraphs.push({ id: `h${i}`, type: "sceneHeading", runs: [{ text: `INT. ROOM ${i} - DAY` }] });
    paragraphs.push({ id: `a${i}`, type: "action", runs: [{ text: "Then " }, { text: "Vern", bold: true }, { text: ` and VERN, again Vern${i % 2 ? "'s" : ""}. Line\nbreak Vern.` }] });
    paragraphs.push({ id: `c${i}`, type: "character", runs: [{ text: "VERN (V.O.)" }] });
    paragraphs.push({ id: `d${i}`, type: "dialogue", runs: [{ text: "Vern?" }] });
  }
  const source: Script = { titlePage: [], paragraphs };
  const plan = planRename(source, "VERN", "Bartholomew");
  assert.equal(plan.cues, 1500);
  const slow = ScreenplayDoc.fromScript(structuredClone(source));
  const few = { ...plan, edits: plan.edits.slice(0, 40) };
  applyPlan(slow, few);
  const fast = ScreenplayDoc.fromScript(structuredClone(source));
  applyTextEdits(fast, few.edits);
  assert.deepEqual(fast.toScript(), slow.toScript());
  // Fast means one pass for the whole plan, not one per edit: all of it takes less time than applying a third of
  // it one edit at a time. Both are timed here, so a busy machine slows both alike.
  const whole = ScreenplayDoc.fromScript(structuredClone(source));
  let started = performance.now();
  whole.ydoc.transact(() => applyTextEdits(whole, plan.edits));
  const batch = performance.now() - started;
  const oneByOne = ScreenplayDoc.fromScript(structuredClone(source));
  started = performance.now();
  oneByOne.ydoc.transact(() => applyPlan(oneByOne, { ...plan, edits: plan.edits.slice(0, plan.edits.length / 3) }));
  const third = performance.now() - started;
  assert.ok(batch < third, `the whole plan took ${batch.toFixed(0)} ms, a third of it one edit at a time ${third.toFixed(0)} ms`);
  const after = whole.toScript();
  assert.equal(after.paragraphs.length, paragraphs.length);
  assert.deepEqual(after.paragraphs[1]!.runs.slice(0, 2), [{ text: "Then " }, { text: "Bartholomew", bold: true }]);
  assert.ok(after.paragraphs.every((p) => !/vern/i.test(plainText(p.runs))));
  assert.equal(plainText(after.paragraphs[2]!.runs), "BARTHOLOMEW (V.O.)");
});

test("applyTextEdits counts text before the first line break as part of the first paragraph", () => {
  // A co-writer's typing can leave text before the first line break (lead() in doc.ts).
  const rename = (lead: string, text: string) => {
    const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
      { id: "a1", type: "action", runs: [{ text }] }, { id: "a2", type: "action", runs: [{ text: "Rain." }] },
    ] });
    doc.body.insert(0, lead);
    applyTextEdits(doc, planRename(doc.toScript(), "BOB", "ROBERTO").edits);
    assert.deepEqual(doc.validate(), []);
    return doc.paragraphs().map((p) => plainText(p.runs));
  };
  assert.deepEqual(rename("BOB and ", "BOB sits. Then BOB stands."), ["ROBERTO and ROBERTO sits. Then ROBERTO stands.", "Rain."]);
  assert.deepEqual(rename("BO", "B sits."), ["ROBERTO sits.", "Rain."]);
});

test("rename and the character reports read around inline notes", () => {
  const script: Script = { titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "BOB" }, { text: "check age", note: true }, { text: " enters. " }, { text: "Ask BOB", note: true }] },
    { id: "c", type: "character", runs: [{ text: "BOB " }, { text: "maybe ROBERT?", note: true }] },
    { id: "d", type: "dialogue", runs: [{ text: "Hi." }] },
  ] };
  assert.deepEqual(characterReport(script).map((row) => row.name), ["BOB"]);
  assert.deepEqual(castList(script).map((row) => row.name), ["BOB"]);
  assert.deepEqual(sceneReport(script).map((row) => row.characters), [["BOB"]]);
  const doc = ScreenplayDoc.fromScript(script);
  applyTextEdits(doc, planRename(doc.toScript(), "BOB", "ROBERTO").edits);
  assert.deepEqual(doc.paragraph("a")!.runs, [{ text: "ROBERTO" }, { text: "check age", note: true }, { text: " enters. " }, { text: "Ask BOB", note: true }]);
  assert.deepEqual(doc.paragraph("c")!.runs, [{ text: "ROBERTO " }, { text: "maybe ROBERT?", note: true }]);
});

test("a title before an introduced name stays part of it", () => {
  const rows = characterReport({ titlePage: [], paragraphs: [
    { id: "h", type: "sceneHeading", runs: [{ text: "INT. CLINIC - DAY" }] },
    { id: "a", type: "action", runs: [{ text: "DR. PARK (50s) washes up. MRS. LEE, 70, waits. Later PARK nods." }] },
  ] }).map((row) => row.name);
  assert.deepEqual(rows, ["DR. PARK", "MRS. LEE"]);
});

test("a longer name in an introduction is asked about, never merged on its own", () => {
  const matches = (source: string, names?: OtherNames) => introductionMatches(parseFountain(source), names).map(({ name, character }) => `${name} = ${character}`);
  const single = `INT. FERRY - NIGHT

DANA REYES (30s) checks the deck. GUS (50s) watches from the rail.

DANA
Almost there.
`;
  assert.deepEqual(new Set(characterReport(parseFountain(single)).map((r) => `${r.name} ${r.speaking}`)), new Set(["DANA true", "DANA REYES false", "GUS false"]));
  assert.deepEqual(matches(single), ["DANA REYES = DANA"]);
  assert.deepEqual(matches(single, new Map([["DANA REYES", "DANA"]])), [], "answered");
  // A title does not hide the match, and two different titles rule it out.
  assert.deepEqual(matches("INT. BRIDGE - DAY\n\nCAPTAIN ROSA VEGA (50s) steers.\n\nCAPTAIN VEGA\nHold on.\n"), ["CAPTAIN ROSA VEGA = CAPTAIN VEGA"]);
  assert.deepEqual(matches("INT. HOUSE - DAY\n\nMR. REYES (50s) pours coffee.\n\nMRS. REYES\nWe're late.\n"), []);
  // Relatives: every possible pair is a question.
  assert.deepEqual(matches("INT. HOUSE - DAY\n\nDANA REYES (30s) and MARCO REYES (40s) sit.\n\nREYES\nPass the salt.\n"), ["DANA REYES = REYES", "MARCO REYES = REYES"]);
  assert.deepEqual(matches("INT. OFFICE - DAY\n\nDANA REYES (30s) steps in.\n\nDANA\nWait.\n\nREYES\nNo.\n"), ["DANA REYES = DANA", "DANA REYES = REYES"]);
  // A name with a cue of its own is its own character.
  assert.deepEqual(matches("INT. HOUSE - DAY\n\nDANA REYES (20s) sits.\n\nDANA\nTea?\n\nDANA REYES\nPlease.\n"), []);
});

test("names the writer joined count as one character everywhere", () => {
  const source = parseFountain(`INT. BRIDGE - DAY

CAPTAIN ROSA VEGA (50s) steers.

INT. DECK - DAY

CAPTAIN VEGA
Hold on.

INT. HOLD - NIGHT

VEGA
Quiet. Rosa is listening.

GUS
Aye.
`);
  const names = new Map([["CAPTAIN ROSA VEGA", "CAPTAIN VEGA"], ["VEGA", "CAPTAIN VEGA"]]);
  assert.deepEqual(characterReport(source, undefined, names).map((r) => [r.name, r.speaking, r.scenes, r.dialogueScenes, r.speeches, r.firstScene]), [
    ["CAPTAIN VEGA", true, 3, 2, 2, "1"], ["GUS", true, 1, 1, 1, "3"],
  ]);
  assert.deepEqual(characterPresence(source, names)[0]!.scenes.map((scene) => scene.how), ["named", "speaks", "speaks"]);
  const pages = paginate(source);
  assert.deepEqual(sceneReport(source, pages, names).map((r) => r.characters), [[], ["CAPTAIN VEGA"], ["CAPTAIN VEGA", "GUS"]]);
  assert.deepEqual(sceneSummaries(source, { pagination: pages, names }).map((s) => s.characters), [[], ["CAPTAIN VEGA"], ["CAPTAIN VEGA", "GUS"]]);
  assert.deepEqual(dialogueReport(source, pages, names).map((r) => [r.character, r.cue]), [["CAPTAIN VEGA", "CAPTAIN VEGA"], ["CAPTAIN VEGA", "VEGA"], ["GUS", "GUS"]]);
  assert.equal(scriptStatistics(source, pages, undefined, names).speakingCharacters, 2);
  // Nothing said: every name is its own character, and the script is never changed.
  assert.equal(scriptStatistics(source, pages).speakingCharacters, 3);
});

test("a silent appearance added to or taken out of a scene counts in every scene list", () => {
  const source = parseFountain(`EXT. PIER - DAY

The GIRL (9) waves.

GIRL
Bye!

INT. FERRY - DAY

Gus looks for the girl. Girl trouble, he thinks.

GUS
Hm.

EXT. DOCK - NIGHT

Someone small waves from the dock.
`);
  const doc = ScreenplayDoc.fromScript(source);
  const [pier, ferry, dock] = scenesOf(source.paragraphs).map((scene) => scene.sceneId) as [string, string, string];
  const how = (names?: OtherNames) => characterPresence(doc.toScript(), names).find((p) => p.name === "GIRL")!.scenes.map((s) => [s.sceneId, s.how]);
  assert.deepEqual(how(), [[pier, "speaks"], [ferry, "named"]]);
  for (const [scene, name, there] of [[pier, "GIRL", true], [ferry, "GIRL", false], [dock, "GIRL", true], [dock, "THE COOK", true]] as const) setSilentCast(doc, scene, name, there);
  assert.deepEqual(how(), [[pier, "speaks"], [dock, "confirmed"]]);

  const script = doc.toScript(), pages = paginate(script);
  const girl = characterReport(script, pages).find((r) => r.name === "GIRL")!;
  assert.deepEqual([girl.scenes, girl.dialogueScenes, girl.speeches, girl.lastScene], [2, 1, 1, "3"]);
  assert.equal(girl.lastParagraphId, scenesOf(script.paragraphs)[2]!.headingId);
  // Someone nobody's action introduces has a row too.
  assert.deepEqual(characterReport(script, pages).filter((r) => !r.speaking).map((r) => [r.name, r.scenes]), [["THE COOK", 1]]);
  // Speaking in the scene already says they are there.
  assert.deepEqual(sceneReport(script, pages).map((r) => [r.characters, r.silent]), [[["GIRL"], []], [["GUS"], []], [[], ["GIRL", "THE COOK"]]]);
  assert.deepEqual(sceneSummaries(script).map((s) => s.silent), [[], [], ["GIRL", "THE COOK"]]);
  assert.deepEqual(sceneSpeakerReport(script, pages).map((r) => [r.scene, r.character, r.speeches, r.page]), [
    ["1", "GIRL", 1, "1"], ["2", "GUS", 1, "1"], ["3", "GIRL", 0, "1"], ["3", "THE COOK", 0, "1"],
  ]);
  // An appearance noted under another name belongs to the character it now goes by.
  setSilentCast(doc, dock, "GIRL", undefined);
  setSilentCast(doc, ferry, "GIRL", undefined);
  setSilentCast(doc, dock, "SMALL FIGURE", true);
  assert.deepEqual(how(new Map([["SMALL FIGURE", "GIRL"]])), [[pier, "speaks"], [ferry, "named"], [dock, "confirmed"]]);
  // A rename takes the appearances along.
  renameSilentCast(doc, "SMALL FIGURE", "ROSE");
  assert.deepEqual(doc.toScript().paragraphs.filter((p) => p.type === "sceneHeading").map((p) => p.silentCast), [{ GIRL: true }, {}, { "THE COOK": true, ROSE: true }]);
});

test("someone known only from a silent appearance is also found where the action names them, under any of their names", () => {
  const doc = ScreenplayDoc.fromScript(parseFountain(`INT. LOBBY - NIGHT

An empty desk.

INT. STAIRS - NIGHT

The Guard runs.

INT. ROOF - NIGHT

The Watchman stops at the edge.
`));
  const [lobby, stairs, roof] = scenesOf(doc.paragraphs()).map((scene) => scene.sceneId) as [string, string, string];
  setSilentCast(doc, lobby, "GUARD", true);
  const names: OtherNames = new Map([["WATCHMAN", "GUARD"]]);
  const how = () => characterPresence(doc.toScript(), names).flatMap((row) => row.scenes.map((s) => [row.name, s.sceneId, s.how]));
  assert.deepEqual(how(), [["GUARD", lobby, "confirmed"], ["GUARD", stairs, "named"], ["GUARD", roof, "named"]]);
  assert.equal(characterReport(doc.toScript(), null, names)[0]!.scenes, 3);
  setSilentCast(doc, stairs, "GUARD", false);
  assert.deepEqual(how(), [["GUARD", lobby, "confirmed"], ["GUARD", roof, "named"]]);
});

test("a co-writer's malformed silent cast is ignored, name by name", () => {
  const doc = ScreenplayDoc.fromScript(parseFountain("INT. ROOM - DAY\n\nRain.\n"));
  const id = doc.paragraphs()[0]!.id;
  doc.setField(id, "silentCast", { GUS: true, BOB: "yes", " ": true, ["X".repeat(500)]: true } as unknown as Record<string, boolean>);
  assert.deepEqual(doc.toScript().paragraphs[0]!.silentCast, { GUS: true });
  doc.setField(id, "silentCast", ["GUS"] as unknown as Record<string, boolean>);
  assert.equal(characterReport(doc.toScript()).length, 0);
});

const arcBeat = (name: string, words = "") => `<CharacterArcBeat Name="${name}"><Paragraph Alignment="Left" FirstIndent="0.00" Leading="Regular" LeftIndent="0.00" RightIndent="1.39" SpaceBefore="0" Spacing="1" StartsNewPage="No">${words ? `<Text>${words}</Text>` : ""}</Paragraph></CharacterArcBeat>`;
const fdxScene = (beats: string) => `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5"><Content>
<Paragraph Type="Scene Heading"><SceneProperties Length="1/8" Page="1" Title="Dock"><Summary></Summary>${beats ? `<SceneArcBeats>${beats}</SceneArcBeats>` : ""}</SceneProperties><Text>EXT. DOCK - NIGHT</Text></Paragraph>
<Paragraph Type="Action"><Text>A wave.</Text></Paragraph>
<Paragraph Type="Character"><Text>GUS (O.S.)</Text></Paragraph>
<Paragraph Type="Dialogue"><Text>Hey!</Text></Paragraph>
</Content></FinalDraft>`;

test("Final Draft's non-speaking characters are silent appearances, both ways", () => {
  const doc = ScreenplayDoc.fromScript(parseFdx(fdxScene(arcBeat("GIRL") + arcBeat("GUS") + arcBeat("PIET", "Gives up."))));
  const heading = () => doc.paragraphs()[0]!;
  assert.deepEqual(heading().silentCast, { GIRL: true, PIET: true }, "GUS speaks here");
  const { sceneId } = scenesOf(doc.paragraphs())[0]!;
  const beats = (xml: string) => [...xml.matchAll(/<CharacterArcBeat Name="([^"]*)"/g)].map((m) => m[1]);
  // Untouched, they go back exactly as they came.
  assert.deepEqual(writeFdx(doc.toScript()), writeFdx(parseFdx(writeFdx(doc.toScript()))));
  assert.deepEqual(beats(writeFdx(doc.toScript())), ["GIRL", "GUS", "PIET"]);

  setSilentCast(doc, sceneId, "THE COOK", true);
  setSilentCast(doc, sceneId, "GIRL", undefined);
  // Nobody loses words written about them.
  setSilentCast(doc, sceneId, "PIET", undefined);
  const written = writeFdx(doc.toScript());
  assert.deepEqual(beats(written), ["GUS", "PIET", "THE COOK"]);
  assert.match(written, /Gives up\./);
  assert.deepEqual(parseFdx(written).paragraphs[0]!.silentCast, { PIET: true, "THE COOK": true });

  // Renamed or written out of the scene, a speaker does not stay behind as a silent character.
  renameSilentCast(doc, "GUS", "AUGUST");
  assert.deepEqual(beats(writeFdx(doc.toScript())), ["PIET", "THE COOK"]);
});

test("a silent appearance goes into a Final Draft file that had none, after the summary", () => {
  for (const source of [parseFdx(fdxScene("")), parseFountain("EXT. DOCK - NIGHT\n\nA wave.\n")]) {
    const doc = ScreenplayDoc.fromScript(source);
    setSilentCast(doc, scenesOf(doc.paragraphs())[0]!.sceneId, "GIRL", true);
    setSilentCast(doc, scenesOf(doc.paragraphs())[0]!.sceneId, "GUS", false);
    const xml = writeFdx(doc.toScript());
    assert.match(xml, /(<Summary\s*\/>|<\/Summary>|<SceneProperties[^>]*>)\s*<SceneArcBeats>\s*<CharacterArcBeat Name="GIRL">/);
    assert.deepEqual(parseFdx(xml).paragraphs[0]!.silentCast, { GIRL: true });
  }
});

test("an omitted scene's silent appearances go to Final Draft with it and come back when it is restored", () => {
  const doc = ScreenplayDoc.fromScript(parseFountain("EXT. DOCK - NIGHT\n\nA wave.\n\nINT. SHED - DAY\n\nDust.\n"));
  const { sceneId } = scenesOf(doc.paragraphs())[0]!;
  setSilentCast(doc, sceneId, "GIRL", true);
  omitScene(doc, sceneId);
  const again = ScreenplayDoc.fromScript(parseFdx(writeFdx(doc.toScript())));
  assert.ok(unomitScene(again, again.paragraphs()[0]!.id));
  assert.deepEqual(again.paragraphs()[0]!.silentCast, { GIRL: true });
});

test("CSV cells that a spreadsheet would run as formulas are quoted as text", () => {
  const csv = toCsv(["Name", "Count"], [["=HYPERLINK(\"x\")", -3], ["@SUM(A1)", 2], ["-1+1", 1], ["Normal", 0]]);
  assert.equal(csv, '\ufeffName,Count\r\n"\'=HYPERLINK(""x"")",-3\r\n\'@SUM(A1),2\r\n\'-1+1,1\r\nNormal,0\r\n');
});


test("multi-camera sides preserve scene page breaks in pagination and FDX", () => {
  const script: Script = { titlePage: [], template: "multiCamera", paragraphs: [
    { id: "h1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. ROOM - DAY" }] },
    { id: "a1", type: "action", runs: [{ text: "A door opens." }] },
    { id: "h2", sceneId: "s2", type: "sceneHeading", runs: [{ text: "INT. HALL - DAY" }] },
    { id: "a2", type: "action", runs: [{ text: "A door closes." }] },
  ] };
  const sides = sidesScript(script, ["s1", "s2"]);
  assert.equal(sides.template, "multiCamera");
  assert.equal(paginate(sides).pages.length, 2);
  assert.equal(parseFdx(writeFdx(sides)).paragraphs.find((part) => part.id === "h2")?.startsNewPage, true);
});
