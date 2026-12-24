// Two names for one character: kept with the Table Read cast, one Undo each way, and never decided without the writer.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenplayDoc, applyTextEdits, characterReport, parseFountain, planRename, renameSilentCast, setSilentCast } from "@screenplay/engine";

import { listRows, characterRows, namesOf, sceneRoll, speechIndex } from "../src/renderer/features/characters/model.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import {
  joinNames, keepApart, mainName, nameQuestions, namesInUse, otherNames, renameOtherNames, separateName, setAppearance,
} from "../src/renderer/features/characters/names.ts";
import { readStoredCast, renameStoredName, writeCast } from "../src/renderer/features/table-read/cast-store.ts";

const SCRIPT = `INT. KITCHEN - DAY

DANA REYES (30s) waits by the door. THEO REYES (60s) sleeps.

DANA
Well?

INT. HALL - DAY

BOB
Hello.

THE VOICE
Who is there?

DANA
Me.
`;

const open = (text = SCRIPT) => new DocumentSession(ScreenplayDoc.fromScript(parseFountain(text)));
const names = (session: DocumentSession) => Object.fromEntries(otherNames(session.doc));
const rows = (session: DocumentSession) => characterReport(session.script(), null, otherNames(session.doc)).map((r) => [r.name, r.speeches, r.scenes]);
const asked = (session: DocumentSession) => nameQuestions(session.doc, session.script()).map(({ name, into }) => [name, into]);

test("an introduction and a cue are two characters until the writer says otherwise", () => {
  const session = open();
  assert.deepEqual(names(session), {});
  assert.deepEqual(rows(session), [["DANA", 2, 2], ["DANA REYES", 0, 1], ["THEO REYES", 0, 1], ["BOB", 1, 1], ["THE VOICE", 1, 1]]);
  // The shared surname asks nothing about THEO REYES.
  assert.deepEqual(asked(session), [["DANA REYES", "DANA"]]);
});

test("joining an introduction to a cue is one Undo and leaves the script's words alone", () => {
  const session = open(), before = JSON.stringify(session.script().paragraphs);
  // Whichever way round it is said, the name with cues leads.
  assert.equal(mainName(session.script(), "DANA", "DANA REYES"), "DANA");
  assert.equal(joinNames(session, "DANA", "DANA REYES"), "DANA");
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });
  assert.deepEqual(rows(session)[0], ["DANA", 2, 2]);
  assert.equal(rows(session).some(([name]) => name === "DANA REYES"), false);
  assert.deepEqual(asked(session), []);
  assert.deepEqual(namesInUse(otherNames(session.doc), session.doc.paragraphs()), ["DANA REYES"]);
  assert.equal(JSON.stringify(session.script().paragraphs), before);
  // The same map while nothing about the names changes, so a view can hold on to it.
  const map = otherNames(session.doc);
  session.edit(() => session.doc.insertText(session.doc.paragraphs()[1]!.id, 0, "Now. "));
  assert.equal(otherNames(session.doc), map);
  session.undo.undo();
  session.undo.undo();
  assert.deepEqual(names(session), {});
  session.undo.redo();
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });
});

test("two speaking names join and come apart with the voices they had", () => {
  const session = open();
  const cast = () => new Map(readStoredCast(session.doc).characters.map((row) => [row.name, row.voices.qwen]));
  const id = (cue: string) => session.doc.paragraphs().find((p) => p.type === "character" && p.runs[0]!.text === cue)!.id;
  writeCast(session, { characters: [
    { id: id("BOB"), name: "BOB", aliases: [], cueIds: [id("BOB")], locked: false, voices: { qwen: "deep" } },
    { id: id("THE VOICE"), name: "THE VOICE", aliases: [], cueIds: [id("THE VOICE")], locked: false, voices: { qwen: "thin" } },
  ] });
  joinNames(session, "THE VOICE", "BOB");
  assert.deepEqual(names(session), { "THE VOICE": "BOB" });
  assert.deepEqual(rows(session).find(([name]) => name === "BOB"), ["BOB", 2, 1]);
  assert.deepEqual([...cast()], [["BOB", "deep"]]);

  separateName(session, "THE VOICE");
  assert.deepEqual(names(session), {});
  assert.deepEqual(rows(session).filter(([name]) => name === "BOB" || name === "THE VOICE"), [["BOB", 1, 1], ["THE VOICE", 1, 1]]);
  assert.deepEqual([...cast()].sort(), [["BOB", "deep"], ["THE VOICE", "thin"]]);
  session.undo.undo();
  assert.deepEqual(names(session), { "THE VOICE": "BOB" });
  session.undo.undo();
  assert.deepEqual(names(session), {});
});

test("a name saved by an older version can be taken out too", () => {
  const session = open();
  const cue = session.doc.paragraphs().find((p) => p.type === "character")!.id;
  session.doc.meta.set(`tableRead.cast.v2.character.${cue}`, { name: "DANA", aliases: ["DANA REYES", "D"], cueIds: [cue], voices: { qwen: "low" }, locked: true });
  assert.deepEqual(names(session), { "DANA REYES": "DANA", D: "DANA" });
  // D stands nowhere in the script.
  assert.deepEqual(namesInUse(otherNames(session.doc), session.doc.paragraphs()), ["DANA REYES"]);
  separateName(session, "DANA REYES");
  assert.deepEqual(names(session), { D: "DANA" });
  const row = readStoredCast(session.doc).characters.find(({ id }) => id === cue)!;
  assert.deepEqual([row.voices, row.locked], [{ qwen: "low" }, true]);
  // Taken apart by the writer, so not asked again.
  assert.deepEqual(asked(session), []);
});

test("different people stay apart and are not asked about again", () => {
  const session = open();
  keepApart(session, nameQuestions(session.doc, session.script())[0]!);
  assert.deepEqual(asked(session), []);
  assert.deepEqual(names(session), {});
  session.undo.undo();
  assert.deepEqual(asked(session), [["DANA REYES", "DANA"]]);
  // A later "same person" still wins.
  session.undo.redo();
  joinNames(session, "DANA REYES", "DANA");
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });
});

test("an introduction that fits two cues asks about both, and answers for one", () => {
  const session = open(`INT. ROOM - DAY\n\nDANA REYES (30s) waits.\n\nDANA\nYes.\n\nREYES\nNo.\n`);
  assert.deepEqual(asked(session), [["DANA REYES", "DANA"], ["DANA REYES", "REYES"]]);
  joinNames(session, "DANA REYES", "REYES");
  assert.deepEqual(names(session), { "DANA REYES": "REYES" });
  assert.deepEqual(asked(session), []);
});

test("two characters who never speak can be one person", () => {
  const session = open(`INT. ROOM - DAY\n\nGUARD (50s) dozes. OSKAR BRANDT (50s) snores.\n\nDANA\nWell.\n`);
  joinNames(session, "GUARD", "OSKAR BRANDT");
  assert.deepEqual(names(session), { "GUARD": "OSKAR BRANDT" });
  assert.deepEqual(rows(session), [["OSKAR BRANDT", 0, 1], ["DANA", 1, 1]]);
  separateName(session, "GUARD");
  assert.deepEqual(names(session), {});
});

test("a read-only script takes no answer", () => {
  const session = open();
  session.setReadOnly(true);
  assert.throws(() => joinNames(session, "DANA REYES", "DANA"), /read-only/);
  assert.throws(() => separateName(session, "DANA REYES"), /read-only/);
  assert.deepEqual(names(session), {});
});

test("a rename carries the other name and the silent appearances, as one Undo", () => {
  const session = open();
  joinNames(session, "DANA REYES", "DANA");
  const kitchen = session.doc.scenes()[0]!;
  session.edit(() => setSilentCast(session.doc, kitchen.sceneId, "BOB", true));
  session.undo.stopCapturing();
  const rename = (from: string, to: string) => session.edit(() => {
    const plan = planRename(session.script(), from, to);
    if (plan.cues) renameStoredName(session.doc, session.script(), from, plan.upper);
    renameOtherNames(session, from, plan.upper);
    renameSilentCast(session.doc, from, plan.upper);
    applyTextEdits(session.doc, plan.edits);
  });
  rename("DANA", "ROSE");
  assert.equal(names(session)["ROSE REYES"], "ROSE");
  assert.deepEqual(rows(session).find(([name]) => name === "ROSE"), ["ROSE", 2, 2]);
  assert.deepEqual(namesInUse(otherNames(session.doc), session.doc.paragraphs()), ["ROSE REYES"]);
  assert.deepEqual(asked(session), []);
  session.undo.undo();
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });

  session.undo.stopCapturing();
  rename("BOB", "ROB");
  assert.deepEqual(session.doc.paragraphs().find((p) => p.sceneId === kitchen.sceneId)!.silentCast, { ROB: true });
});

test("the panel's speeches, filter and scenes follow joined names", () => {
  const session = open();
  joinNames(session, "THE VOICE", "BOB");
  joinNames(session, "DANA REYES", "DANA");
  const script = session.script(), map = otherNames(session.doc), index = speechIndex(script.paragraphs, map);
  assert.equal(index.cues.get("BOB")!.length, 2);
  assert.equal(index.cues.has("THE VOICE"), false);
  assert.equal(speechIndex(script.paragraphs, map), index);
  assert.equal(speechIndex(script.paragraphs).cues.has("THE VOICE"), true);
  assert.deepEqual(namesOf(map, "BOB"), ["THE VOICE"]);
  assert.deepEqual(listRows(characterRows(script, map), "name", "voice", map).map((row) => row.name), ["BOB"]);
  for (const row of characterRows(script, map)) assert.equal(index.cues.get(row.name)?.length ?? 0, row.speeches);
});

test("a silent appearance is added, taken back and refused, each as one Undo", () => {
  const session = open();
  const [kitchen, hall] = session.doc.scenes().map((scene) => scene.sceneId) as [string, string];
  const how = (name: string) => sceneRoll(session.script(), name, otherNames(session.doc)).map((scene) => scene.how);
  assert.deepEqual(how("THEO REYES"), ["named", null]);
  setAppearance(session, hall, "THEO REYES", true);
  setAppearance(session, kitchen, "THEO REYES", false);
  assert.deepEqual(how("THEO REYES"), [null, "confirmed"]);
  // The dialog still knows the action names them, so it can keep "not here" as an answer.
  assert.equal(sceneRoll(session.script(), "THEO REYES")[0]!.named, true);
  session.undo.undo();
  assert.deepEqual(how("THEO REYES"), ["named", "confirmed"]);
  session.undo.undo();
  assert.deepEqual(how("THEO REYES"), ["named", null]);
  // Someone with no cue and no age: the action still names them, so "not here" has something to answer.
  setAppearance(session, hall, "REYES", true);
  assert.deepEqual(sceneRoll(session.script(), "REYES").map(({ how, named }) => [how, named]), [["named", true], ["confirmed", false]]);
  session.undo.undo();
  // Speaking wins over anything said, and an answer kept under another name goes when the main one is answered.
  setAppearance(session, kitchen, "BOB", true);
  joinNames(session, "BOB", "DANA");
  assert.deepEqual(how("DANA"), ["speaks", "speaks"]);
  setAppearance(session, kitchen, "DANA", undefined);
  assert.deepEqual(session.doc.paragraphs()[0]!.silentCast, {});
  session.setReadOnly(true);
  assert.throws(() => setAppearance(session, hall, "THEO REYES", true), /read-only/);
});
