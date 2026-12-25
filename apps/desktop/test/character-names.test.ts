// Two names for one character: kept with the Table Read cast, one Undo each way, and never decided without the writer.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ScreenplayDoc, applyTextEdits, characterReport, isOmitted, omitScene, paginate, parseFdx, parseFountain, planRename, productionSnapshot, renameSilentCast, setSilentCast, unomitScene, withCastNames, writeFdx,
} from "@screenplay/engine";

import { listRows, characterRows, namesOf, sceneRoll, speechIndex } from "../src/renderer/features/characters/model.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import {
  apartFrom, joinNames, keepApart, mainName, nameQuestions, namesInUse, omittedWith, otherNames, renameMerges, renameOtherNames, separateName, setAppearance,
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
/** Who speaks and who is there without a line, scene by scene, as Backlot reads it. */
const people = (session: DocumentSession) => {
  const script = withCastNames(session.script(), session.doc);
  return productionSnapshot(script, paginate(script)).scenes.map(({ characters, silent }) => [characters, silent]);
};
const silent = (session: DocumentSession, ...marks: string[][]) => session.edit(() =>
  marks.forEach((names, i) => names.forEach((name) => setSilentCast(session.doc, session.doc.scenes()[i]!.sceneId, name, true))));
/** Rename Character, as one Undo. */
const rename = (session: DocumentSession, from: string, to: string) => {
  session.undo.stopCapturing();
  session.edit(() => {
    const plan = planRename(session.script(), from, to, otherNames(session.doc), apartFrom(session.doc, from));
    if (plan.cues) renameStoredName(session.doc, session.script(), from, plan.upper);
    renameOtherNames(session, from, plan.upper);
    renameSilentCast(session.doc, from, plan.upper);
    applyTextEdits(session.doc, plan.edits);
  });
};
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
  rename(session, "DANA", "ROSE");
  assert.equal(names(session)["ROSE REYES"], "ROSE");
  assert.deepEqual(rows(session).find(([name]) => name === "ROSE"), ["ROSE", 2, 2]);
  assert.deepEqual(namesInUse(otherNames(session.doc), session.doc.paragraphs()), ["ROSE REYES"]);
  assert.deepEqual(asked(session), []);
  session.undo.undo();
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });

  rename(session, "BOB", "ROB");
  assert.deepEqual(session.doc.paragraphs().find((p) => p.sceneId === kitchen.sceneId)!.silentCast, { ROB: true });
});

test("a rename of part of a silent character's name carries what the scenes say about them", () => {
  const text = "INT. KITCHEN - DAY\n\nDana Reyes mops.\n\nINT. HALL - DAY\n\nDana sweeps.\n\nINT. YARD - DAY\n\nDana Reyes's coat hangs.\n\nAL\nHello.\n";
  for (const joined of [true, false]) {
    const session = open(text), [kitchen, hall, yard] = session.doc.scenes().map((scene) => scene.sceneId);
    session.edit(() => {
      setSilentCast(session.doc, kitchen!, "DANA REYES", true);
      setSilentCast(session.doc, hall!, "DANA", true);
      setSilentCast(session.doc, yard!, "DANA REYES", false);
    });
    if (joined) joinNames(session, "DANA", "DANA REYES");
    rename(session, "DANA", "ROSE");
    assert.deepEqual(session.doc.paragraphs().filter((p) => p.type === "sceneHeading").map((p) => p.silentCast),
      [{ "ROSE REYES": true }, { ROSE: true }, { "ROSE REYES": false }]);
    assert.equal(names(session)["ROSE"], joined ? "ROSE REYES" : undefined);
  }
});

test("a rename to a longer name does not double it for someone the scenes know by that name already", () => {
  for (const [from, to] of [["DANA", "DANA REYES"], ["MAN", "OLD MAN"]] as const) {
    const session = open(`INT. KITCHEN - DAY\n\nSomeone waits in the dark.\n\nINT. HALL - DAY\n\n${from}\nYes.\n`);
    silent(session, [to]);
    rename(session, from, to);
    assert.deepEqual(people(session), [[[], [to]], [[to], []]]);
  }
});

test("someone whose name the rename leaves in the script stays who they are", () => {
  // Lower case words are not renamed, so the script still has an old man, and he is not the MAN who becomes WALTER.
  for (const action of ["An old man feeds the birds.", "Old man feeds the birds."]) {
    const session = open(`EXT. PARK - DAY\n\n${action}\n\nINT. HALL - DAY\n\nMAN\nYes.\n`);
    silent(session, ["OLD MAN"]);
    rename(session, "MAN", "WALTER");
    assert.deepEqual(people(session), [[[], ["OLD MAN"]], [["WALTER"], []]], action);
  }
  // One the rename does change goes along, though the script has him in lower case too.
  const session = open("EXT. PARK - DAY\n\nOLD MAN (70s) feeds the birds. The old man coughs.\n\nINT. HALL - DAY\n\nMAN\nYes.\n");
  silent(session, ["OLD MAN"]);
  rename(session, "MAN", "WALTER");
  assert.deepEqual(people(session), [[[], ["OLD WALTER"]], [["WALTER"], []]]);
});

test("a rename leaves a silent character alone when the script does not say the name is part of theirs", () => {
  // In a heading, which a rename leaves as it is, or nowhere.
  const heading = open("INT. OLD MAN'S HOUSE - DAY\n\nHe sleeps.\n\nINT. HALL - DAY\n\nMAN\nYes.\n");
  silent(heading, ["OLD MAN"]);
  rename(heading, "MAN", "WALTER");
  assert.deepEqual(people(heading), [[[], ["OLD MAN"]], [["WALTER"], []]]);
  const nowhere = open("INT. LOBBY - DAY\n\nTwo cops wait by the car.\n\nCOP\nYes.\n");
  silent(nowhere, ["COP #2"]);
  rename(nowhere, "COP", "RAY");
  assert.deepEqual(people(nowhere), [[["RAY"], ["COP #2"]]]);
  // Someone else who speaks keeps the name everywhere.
  const speaks = open("INT. LOBBY - DAY\n\nCOP #2 waits.\n\nINT. HALL - DAY\n\nCOP\nYes.\n\nCOP #2\nNo.\n");
  silent(speaks, ["COP #2"]);
  rename(speaks, "COP", "RAY");
  assert.deepEqual(people(speaks), [[[], ["COP #2"]], [["COP #2", "RAY"], []]]);
});

test("a rename lets go of a joined name that no longer stands in the script", () => {
  const session = open("INT. ROOM - DAY\n\nJOHN\nYes.\n\nMARLA\nNo.\n\nINT. HALL - DAY\n\nKIT\nHello.\n");
  joinNames(session, "MARLA", "JOHN");
  rename(session, "MARLA", "ALICE");
  assert.deepEqual(names(session), { ALICE: "JOHN" });
  // A MARLA who comes in later is someone new.
  session.edit(() => session.doc.insertParagraph(session.doc.paragraphs().length, { type: "character", runs: [{ text: "MARLA" }] }));
  assert.deepEqual(rows(session).map(([name]) => name), ["JOHN", "KIT", "MARLA"]);
  // One that an omitted scene still has stays theirs.
  const omitted = open("INT. ROOM - DAY\n\nJOHN\nYes.\n\nMARLA\nNo.\n\nINT. HALL - DAY\n\nMARLA\nHello.\n");
  joinNames(omitted, "MARLA", "JOHN");
  omitted.edit(() => omitScene(omitted.doc, omitted.doc.scenes()[1]!.sceneId));
  rename(omitted, "MARLA", "ALICE");
  assert.deepEqual(names(omitted), { ALICE: "JOHN", MARLA: "JOHN" });
});

test("a name that came to someone by a rename comes back from a join with their own voice", () => {
  const session = open("INT. ROOM - DAY\n\nDANA\nYes.\n\nBOB\nNo.\n\nTHE COP\nHello.\n");
  const voices = () => Object.fromEntries(readStoredCast(session.doc).characters.map((row) => [row.name, row.voices.system]));
  const cues = session.doc.paragraphs().filter((p) => p.type === "character").map((p) => p.id);
  writeCast(session, { characters: ["DANA", "BOB", "THE COP"].map((name, i) => ({ id: cues[i]!, name, aliases: [], cueIds: [cues[i]!], locked: true, voices: { system: ["Dan", "Sam", "Moira"][i]! } })) });
  rename(session, "DANA", "BOB");
  assert.deepEqual(voices(), { BOB: "Sam", "THE COP": "Moira" });
  joinNames(session, "BOB", "THE COP");
  separateName(session, "BOB");
  assert.deepEqual(voices(), { BOB: "Sam", "THE COP": "Moira" });
});

test("a rename carries a silent character's joined names, whichever of them it changes", () => {
  // DANA speaks and is DANA REYES's other name.
  const joined = open("INT. KITCHEN - DAY\n\nDana Reyes mops.\n\nINT. HALL - DAY\n\nDana sweeps.\n\nINT. YARD - DAY\n\nBOB\nHello.\n");
  silent(joined, ["DANA REYES"], ["DANA"]);
  joinNames(joined, "DANA", "DANA REYES");
  joined.edit(() => {
    joined.doc.insertParagraph(joined.doc.paragraphs().length, { type: "character", runs: [{ text: "DANA" }] });
    joined.doc.insertParagraph(joined.doc.paragraphs().length, { type: "dialogue", runs: [{ text: "Hello." }] });
  });
  rename(joined, "DANA", "ROSE");
  assert.deepEqual(people(joined), [[[], ["ROSE REYES"]], [[], ["ROSE REYES"]], [["BOB", "ROSE REYES"], []]]);
  // REYES speaks and is someone else. MRS. REYES goes by another name too.
  const apart = open("INT. KITCHEN - DAY\n\nMrs. Reyes mops.\n\nINT. HALL - DAY\n\nREYES\nHello.\n\nINT. YARD - DAY\n\nBirds.\n");
  silent(apart, ["MRS. REYES"], [], ["THE NEIGHBOUR"]);
  joinNames(apart, "THE NEIGHBOUR", "MRS. REYES");
  rename(apart, "REYES", "COLE");
  assert.deepEqual(people(apart), [[[], ["MRS. COLE"]], [["COLE"], []], [[], ["MRS. COLE"]]]);
  assert.deepEqual(names(apart)["THE NEIGHBOUR"], "MRS. COLE");
});

test("a rename to a name the character has already makes it the main one", () => {
  const session = open();
  joinNames(session, "DANA REYES", "DANA");
  rename(session, "DANA", "DANA REYES");
  assert.deepEqual(names(session), {});
  assert.deepEqual(rows(session)[0], ["DANA REYES", 2, 2]);
  session.undo.undo();
  assert.deepEqual(names(session), { "DANA REYES": "DANA" });
});

test("a silent character renamed to someone with a saved voice joins them, with the other name they had", () => {
  const session = open("INT. ROOM - DAY\n\nThe guard dozes. OSKAR (50s) snores.\n\nINT. HALL - DAY\n\nBOB\nHello.\n");
  silent(session, ["GUARD", "OSKAR"]);
  const cue = session.doc.paragraphs().find((p) => p.type === "character")!.id;
  writeCast(session, { characters: [{ id: cue, name: "BOB", aliases: [], cueIds: [cue], locked: true, voices: { system: "Sam" } }] });
  joinNames(session, "OSKAR", "GUARD");
  rename(session, "GUARD", "BOB");
  assert.deepEqual(readStoredCast(session.doc).characters.map((row) => [row.id, row.name, row.aliases, row.voices]), [[cue, "BOB", ["OSKAR"], { system: "Sam" }]]);
  assert.deepEqual(people(session), [[[], ["BOB"]], [["BOB"], []]]);
});

test("a rename keeps two people apart when the writer has said so, and says when it makes two names one", () => {
  const text = "INT. ROOM - DAY\n\nA YOUNG WOMAN (20s) sweeps.\n\nINT. HALL - DAY\n\nWOMAN\nHello.\n";
  for (const apart of [true, false]) {
    const session = open(text);
    silent(session, ["YOUNG WOMAN"]);
    if (apart) keepApart(session, nameQuestions(session.doc, session.script()).find(({ name }) => name === "YOUNG WOMAN")!);
    assert.deepEqual(renameMerges(session.doc, session.script(), "WOMAN", "Young Mother"), apart ? [] : ["YOUNG WOMAN"]);
    assert.deepEqual(renameMerges(session.doc, session.script(), "WOMAN", "Walter"), []);
    rename(session, "WOMAN", "Young Mother");
    assert.deepEqual(people(session), apart ? [[[], ["YOUNG WOMAN"]], [["YOUNG MOTHER"], []]] : [[[], ["YOUNG MOTHER"]], [["YOUNG MOTHER"], []]]);
  }
});

/** Scene 1 has an arc note under DANA REYES, and DANA speaks in scene 2. They are one person. */
const withArc = (words: string, action = "Dana Reyes waits.") => {
  const file = writeFdx(parseFountain(`INT. KITCHEN - DAY\n\n${action}\n\nINT. HALL - DAY\n\nDANA\nHello.\n`))
    .replace(/(<Paragraph[^>]*Type="Scene Heading"[^>]*>)/, `$1<SceneProperties Title=""><SceneArcBeats><CharacterArcBeat Name="DANA REYES"><Paragraph><Text>${words}</Text></Paragraph></CharacterArcBeat></SceneArcBeats></SceneProperties>`);
  const session = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(file)));
  joinNames(session, "DANA REYES", "DANA");
  return session;
};
/** The same as people(), read from the FDX file Backlot gets. */
const sent = (session: DocumentSession) => {
  const script = parseFdx(writeFdx(withCastNames(session.script(), session.doc)));
  return productionSnapshot(script, paginate(script)).scenes.map(({ characters, silent }) => [characters, silent]);
};

test("a rename takes an arc note under a joined name along, whatever the scene says about the character", () => {
  for (const there of [true, false]) {
    const session = withArc("She waits.");
    setAppearance(session, session.doc.scenes()[0]!.sceneId, "DANA", there);
    rename(session, "DANA", "Rose");
    for (const read of [people, sent]) assert.deepEqual(read(session), [[[], there ? ["ROSE"] : []], [["ROSE"], []]], `${there} ${read.name}`);
  }
});

test("an omitted scene keeps a joined name for whoever is marked in it, and the count says which scenes have the old name", () => {
  const session = withArc("", "Someone waits."), first = session.doc.scenes()[0]!.sceneId;
  session.edit(() => omitScene(session.doc, first));
  assert.equal(omittedWith(session.script(), "DANA REYES"), 1);
  rename(session, "DANA", "Rose");
  session.edit(() => assert.ok(unomitScene(session.doc, session.doc.paragraphs().find(isOmitted)!.id)));
  assert.deepEqual(people(session), [[[], ["ROSE"]], [["ROSE"], []]]);
  const marked = open("INT. KITCHEN - DAY\n\nSomeone sweeps.\n\nINT. YARD - DAY\n\nDana digs.\n\nINT. HALL - DAY\n\nDANA\nHello.\n"), [kitchen, yard] = marked.doc.scenes().map((scene) => scene.sceneId);
  silent(marked, ["DANA"]);
  marked.edit(() => { omitScene(marked.doc, kitchen!); omitScene(marked.doc, yard!); });
  assert.deepEqual(["DANA", "BOB"].map((name) => omittedWith(marked.script(), name)), [2, 0]);
});

test("a new name with someone else's joined name in it does not give them the character", () => {
  const session = open("INT. ROOM - DAY\n\nJOHN SMITH (60s) sits.\n\nSMITH\nHello.\n\nINT. HALL - DAY\n\nJOHN\nYes.\n");
  const cue = session.doc.paragraphs().find((p) => p.type === "character")!.id;
  writeCast(session, { characters: [{ id: cue, name: "SMITH", aliases: [], cueIds: [cue], locked: true, voices: { system: "Fred" } }] });
  joinNames(session, "JOHN SMITH", "SMITH");
  rename(session, "JOHN", "Mike Smith");
  assert.deepEqual(people(session).map(([speaking]) => speaking), [["SMITH"], ["MIKE SMITH"]]);
});

test("a character separated again gets the voice she was joined with, not that of an earlier one with her name", () => {
  const session = open("INT. ROOM - DAY\n\nDANA\nYes.\n\nBOB\nNo.\n");
  const voices = () => Object.fromEntries(readStoredCast(session.doc).characters.map((row) => [row.name, row.voices.system]));
  const cues = session.doc.paragraphs().filter((p) => p.type === "character").map((p) => p.id);
  const cast = (id: string, name: string, voice: string) => ({ id, name, aliases: [], cueIds: [id], locked: true, voices: { system: voice } });
  writeCast(session, { characters: [cast(cues[0]!, "DANA", "Dan"), cast(cues[1]!, "BOB", "Sam")] });
  rename(session, "DANA", "Bob");
  session.edit(() => { const at = session.doc.paragraphs().length; session.doc.insertParagraph(at, { type: "character", runs: [{ text: "DANA" }] }); session.doc.insertParagraph(at + 1, { type: "dialogue", runs: [{ text: "Hi." }] }); });
  const added = session.doc.paragraphs().find((p) => p.type === "character" && p.runs[0]!.text === "DANA")!.id;
  writeCast(session, { characters: [cast(added, "DANA", "Kate")] });
  joinNames(session, "DANA", "BOB");
  separateName(session, "DANA");
  assert.deepEqual(voices(), { BOB: "Sam", DANA: "Kate" });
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
