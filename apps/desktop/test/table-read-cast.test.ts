import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTextEdits, buildCharacterRegistry, characterEvidence, NARRATOR, planRename,
  type CastBinding, type CharacterIdentity, type Script,
} from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { ScreenplayDoc, withCastNames } from "@screenplay/engine";
import * as Y from "yjs";
import {
  castForScript, fillCast, parseCast, parseCastProposal, requestCastProposal, voiceMap,
  CastingProposalError, castingRequest, type ProposalContext,
} from "../src/renderer/features/table-read/casting.ts";
import {
  LEGACY_CAST_KEY, followCues, ignoreAlias, mergeStoredCharacters, readStoredCast, renameStoredName, writeCast, writeCastState,
  type StoredCharacter,
} from "../src/renderer/features/table-read/cast-store.ts";
import { assignEnsemble, auditionChoices, recastCharacter, subjectFromPacket, voiceInfos, type VoiceInfo } from "../src/renderer/features/table-read/cast-ensemble.ts";

const p = (id: string, type: "sceneHeading" | "action" | "character" | "parenthetical" | "dialogue", text: string) => ({ id, type, runs: [{ text }] });
const SCRIPT: Script = { titlePage: [], paragraphs: [
  p("s1", "sceneHeading", "INT. DINER - NIGHT"),
  p("m1", "character", "MAYA"), p("md", "dialogue", "The door was open."),
  p("e1", "character", "ELI"), p("ed", "dialogue", "Then we close it."),
  p("s2", "sceneHeading", "EXT. ALLEY - DAWN"),
  p("m2", "character", "MAYA"), p("md2", "dialogue", "Too late for that."),
] };

const row = (id: string, name: string, voice: string, locked = false, aliases: string[] = []): StoredCharacter => ({
  id, name, aliases, locked, voices: { system: voice },
});
const inventory = [
  { id: "Samantha", label: "Samantha", language: "en-US" },
  { id: "Daniel", label: "Daniel", language: "en-GB" },
  { id: "Moira", label: "Moira", language: "en-IE" },
];

function sessionPair(legacy?: unknown) {
  const base = ScreenplayDoc.fromScript(SCRIPT);
  if (legacy) base.meta.set(LEGACY_CAST_KEY, legacy);
  const a = new DocumentSession(ScreenplayDoc.fromUpdate(base.encodeState()));
  const b = new DocumentSession(ScreenplayDoc.fromUpdate(base.encodeState()));
  a.undo.clear(); b.undo.clear();
  const sessions = [a, b], queues = [[], []] as Uint8Array[][];
  const net = "net";
  sessions.forEach((session, index) => session.doc.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== net) queues[index === 0 ? 1 : 0]!.push(update);
  }));
  const deliver = () => {
    for (let round = 0; round < 4; round++) sessions.forEach((session, index) => {
      for (const update of queues[index]!.splice(0)) session.doc.applyUpdate(update, net);
    });
  };
  return { a, b, deliver };
}

test("legacy cast blobs remain readable while only edited rows migrate", () => {
  const doc = ScreenplayDoc.fromScript(SCRIPT);
  doc.meta.set(LEGACY_CAST_KEY, { version: 1, cast: [{ id: "m1", name: "MAYA", cueIds: ["m1"], voices: { system: "Samantha" }, locked: true }], narrator: { system: "Daniel" } });
  const legacy = readStoredCast(doc);
  assert.equal(legacy.characters[0]!.voices.system, "Samantha");
  assert.equal(legacy.narrator.system, "Daniel");
  assert.equal(doc.meta.get(LEGACY_CAST_KEY) !== undefined, true);
  const session = new DocumentSession(doc);
  writeCast(session, { characters: [row("e1", "ELI", "Moira")] });
  assert.notEqual(doc.meta.get(LEGACY_CAST_KEY), undefined);
  assert(![...doc.meta.keys()].some((key) => key.startsWith("tableRead.cast.v3.character.")
    && key.includes('"m1"')), "an unedited legacy character is not migrated");
  const stored = readStoredCast(doc);
  assert.deepEqual(stored.characters.map((c) => c.id).sort(), ["e1", "m1"]);
  assert.equal(stored.characters.find((c) => c.id === "m1")!.voices.system, "Samantha");
  assert.equal(stored.narrator.system, "Daniel");
});

test("two writers changing different characters both keep their edits", () => {
  const { a, b, deliver } = sessionPair();
  assert.equal(writeCast(a, { characters: [row("m1", "MAYA", "Samantha", true)] }), true);
  assert.equal(writeCast(b, { characters: [row("e1", "ELI", "Moira")] }), true);
  deliver();
  for (const session of [a, b]) {
    const stored = readStoredCast(session.doc);
    assert.deepEqual(stored.characters.map((c) => c.id).sort(), ["e1", "m1"]);
    assert.equal(stored.characters.find((c) => c.id === "m1")!.voices.system, "Samantha");
    assert.equal(stored.characters.find((c) => c.id === "e1")!.voices.system, "Moira");
    assert.equal(stored.characters.find((c) => c.id === "m1")!.locked, true);
  }
});

test("two writers changing different engines of one character also merge", () => {
  const { a, b, deliver } = sessionPair();
  writeCast(a, { characters: [row("m1", "MAYA", "Samantha")] });
  deliver();
  writeCast(a, { characters: [{ ...row("m1", "MAYA", ""), voices: { system: "Samantha" } }] });
  writeCast(b, { characters: [{ ...row("m1", "MAYA", ""), voices: { phonon: "UK_George" } }] });
  deliver();
  const stored = readStoredCast(a.doc).characters.find((c) => c.id === "m1")!;
  assert.deepEqual(stored.voices, { phonon: "UK_George", system: "Samantha" });
});

test("read-only sessions never write or migrate", () => {
  const doc = ScreenplayDoc.fromScript(SCRIPT);
  doc.meta.set(LEGACY_CAST_KEY, { version: 1, cast: [{ id: "m1", name: "MAYA", cueIds: ["m1"], voices: { system: "Samantha" }, locked: false }] });
  const session = new DocumentSession(doc);
  session.setReadOnly(true);
  assert.equal(writeCast(session, { characters: [row("e1", "ELI", "Moira")] }), false);
  assert.equal(ignoreAlias(session, "m1", "MAYA HALE"), false);
  assert.equal(mergeStoredCharacters(session, "m1", "e1"), false);
  assert.equal(doc.meta.get(LEGACY_CAST_KEY) !== undefined, true);
  assert.deepEqual(readStoredCast(doc).characters.map((c) => c.id), ["m1"]);
});

test("a line retyped to a new character does not take the voice of a character left with nothing to say", () => {
  // MAYA's first cue now says CAROL. Her other cue has no dialogue under it, so MAYA has no role in the read.
  const script: Script = { titlePage: [], paragraphs: [
    p("m1", "character", "CAROL"), p("md", "dialogue", "The door was open."),
    p("m2", "character", "MAYA"), p("a", "action", "She says nothing."),
  ] };
  const view = castForScript(script, { cast: [{ id: "m1", name: "MAYA", aliases: [], cueIds: ["m1", "m2"], locked: true, voices: { system: "Moira" } }] });
  assert.deepEqual(view.registry.characters.map((c) => [c.id, c.displayName]), [["m1~2", "CAROL"], ["m1", "MAYA"]]);
  assert.deepEqual(view.state.cast.map((c) => [c.id, c.name, c.voices.system, c.locked]), [["m1~2", "CAROL", undefined, false]]);
});

test("Rename Character keeps one character and its voice whether the main name or an alias is renamed, and undo takes it back", () => {
  const script: Script = { titlePage: [], paragraphs: [
    p("a1", "character", "ALICE"), p("a1d", "dialogue", "One."),
    p("a2", "character", "ALICIA"), p("a2d", "dialogue", "Two."),
    p("b1", "character", "BOB"), p("b1d", "dialogue", "Three."),
  ] };
  const rename = (session: DocumentSession, from: string, to: string) => {
    session.undo.stopCapturing();
    const plan = planRename(session.script(), from, to);
    session.edit(() => { renameStoredName(session.doc, session.script(), from, plan.upper); applyTextEdits(session.doc, plan.edits); });
  };
  const cast = (session: DocumentSession) => castForScript(session.script(), readStoredCast(session.doc)).state.cast.map((c) => [c.id, c.name, c.aliases, c.cueIds, c.voices.system]);
  for (const [from, name, aliases] of [["ALICE", "CAROL", ["ALICIA"]], ["ALICIA", "ALICE", ["ALICIA", "CAROL"]]] as const) {
    const session = new DocumentSession(ScreenplayDoc.fromScript(script));
    writeCast(session, { characters: [{ ...row("a1", "ALICE", "Moira", true, ["ALICIA"]), cueIds: ["a1", "a2"] }, { ...row("b1", "BOB", "Daniel"), cueIds: ["b1"] }] });
    const before = cast(session);
    rename(session, from, "Carol");
    assert.deepEqual(cast(session), [["a1", name, aliases, ["a1", "a2"], "Moira"], ["b1", "BOB", [], ["b1"], "Daniel"]]);
    session.undo.undo();
    assert.deepEqual(cast(session), before);
  }
  // Someone given the old name after a rename is a new character, here and in what Backlot is sent.
  const reused = new DocumentSession(ScreenplayDoc.fromScript(script));
  writeCast(reused, { characters: [{ ...row("b1", "BOB", "Daniel"), cueIds: ["b1"] }] });
  rename(reused, "BOB", "Carol");
  reused.edit(() => applyTextEdits(reused.doc, [{ paragraphId: "a2", from: 0, to: 6, text: "BOB", kind: "cue" }]));
  assert.deepEqual(cast(reused).map(([, name, aliases, , voice]) => [name, aliases, voice]), [["ALICE", [], undefined], ["BOB", [], undefined], ["CAROL", [], "Daniel"]]);
  assert.equal(withCastNames(reused.script(), reused.doc).castNames, undefined);
  // Renaming to a name another saved character has moves the lines to that character.
  const session = new DocumentSession(ScreenplayDoc.fromScript(script));
  writeCast(session, { characters: [{ ...row("a1", "ALICE", "Moira", true, ["ALICIA"]), cueIds: ["a1", "a2"] }, { ...row("b1", "BOB", "Daniel"), cueIds: ["b1"] }] });
  rename(session, "ALICIA", "Bob");
  assert.deepEqual(cast(session), [["a1", "ALICE", ["ALICIA"], ["a1"], "Moira"], ["b1", "BOB", [], ["a2", "b1"], "Daniel"]]);
  // BOB's only cue was retyped CAROL by hand, so Table Read shows CAROL with BOB's ID and voice while the saved
  // row still says BOB. Merging ALICE into CAROL keeps that character, not ALICE's, and ALICE's other name goes along.
  session.undo.stopCapturing();
  session.edit(() => applyTextEdits(session.doc, planRename(session.script(), "BOB", "Carol").edits));
  assert.deepEqual(cast(session).at(-1), ["b1", "CAROL", [], ["a2", "b1"], "Daniel"]);
  rename(session, "ALICE", "Carol");
  assert.deepEqual(cast(session), [["b1", "CAROL", ["ALICIA"], ["a1", "a2", "b1"], "Daniel"]]);
  // DAN's saved row has no cue left. Renaming CAROL to DAN joins his row and does not make a second DAN.
  writeCast(session, { characters: [{ ...row("d1", "DAN", "Fred"), cueIds: ["d1"] }] });
  rename(session, "CAROL", "Dan");
  assert.deepEqual(readStoredCast(session.doc).characters.map((c) => [c.id, c.name]), [["d1", "DAN"]]);
  assert.deepEqual(cast(session), [["d1", "DAN", ["ALICIA"], ["a1", "a2", "b1"], "Fred"]]);
  session.undo.undo();
  assert.deepEqual(cast(session), [["b1", "CAROL", ["ALICIA"], ["a1", "a2", "b1"], "Daniel"]]);
  // A name too long for a saved row is not written, and the row stays readable.
  rename(session, "CAROL", "D".repeat(161));
  assert.equal(readStoredCast(session.doc).characters.find((c) => c.id === "b1")!.name, "CAROL");
});

test("a character renamed to someone else's name brings the names joined to them", () => {
  // BOB is COP's other name. COP becomes JO, so BOB's line is JO's too, with or without voices to keep.
  for (const voices of [true, false]) {
    const session = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
      p("b1", "character", "BOB"), p("b1d", "dialogue", "One."), p("c1", "character", "COP"), p("c1d", "dialogue", "Two."), p("j1", "character", "JO"), p("j1d", "dialogue", "Three."),
    ] }));
    const saved = (id: string, name: string, voice: string, aliases: string[] = []) => ({ ...row(id, name, voice, false, aliases), cueIds: [id], ...voices ? {} : { voices: {} } });
    writeCast(session, { characters: [saved("c1", "COP", "Daniel", ["BOB"]), saved("j1", "JO", "Moira")] });
    session.edit(() => { const plan = planRename(session.script(), "COP", "Jo"); renameStoredName(session.doc, session.script(), "COP", plan.upper); applyTextEdits(session.doc, plan.edits); });
    assert.deepEqual(castForScript(session.script(), readStoredCast(session.doc)).state.cast.map((c) => [c.name, c.aliases, c.cueIds, c.voices.system]),
      [["JO", ["BOB"], ["b1", "c1", "j1"], voices ? "Moira" : undefined]]);
    assert.deepEqual(withCastNames(session.script(), session.doc).castNames, { BOB: "JO" });
  }
});

test("a voice stays with a character who loses the only line they had when it was chosen", () => {
  const script: Script = { titlePage: [], paragraphs: [["b1", "BOB"], ["j1", "JO"], ["b2", "BOB"], ["b3", "BOB"]].flatMap(([id, name]) => [p(id!, "character", name!), p(`${id}d`, "dialogue", `Line ${id}.`)]) };
  const open = () => {
    const session = new DocumentSession(ScreenplayDoc.fromScript(script));
    // The voice was chosen when b1 was BOB's only cue.
    writeCast(session, { characters: [{ ...row("b1", "BOB", "Daniel"), cueIds: ["b1"] }] });
    session.undo.clear();
    followCues(session);
    return session;
  };
  const heard = (session: DocumentSession) => Object.fromEntries(castForScript(session.script(), readStoredCast(session.doc)).state.cast.map((c) => [c.name, [c.cueIds, c.voices.system]]));
  // One letter at a time, as it is typed.
  const type = (session: DocumentSession, id: string, name: string) => {
    session.undo.stopCapturing();
    const length = session.doc.paragraph(id).runs[0]!.text.length;
    [...name].forEach((letter, at) => session.edit(() => session.doc.replaceText(id, at, at ? 0 : length, letter)));
  };
  for (const name of ["JO", "KIT"]) {
    const session = open(), before = heard(session), text = () => session.doc.paragraph("b1").runs[0]!.text;
    type(session, "b1", name);
    assert.deepEqual(heard(session), { ...name === "JO" ? { JO: [["b1", "j1"], undefined] } : { KIT: [["b1"], undefined], JO: [["j1"], undefined] }, BOB: [["b2", "b3"], "Daniel"] }, name);
    while (text() !== "BOB") session.undo.undo();
    assert.deepEqual(heard(session), before, name);
    while (text() !== name) session.undo.redo();
    // His last lines typed over are BOB renamed, and the line he gave away has no part in it.
    type(session, "b2", "ROB");
    type(session, "b3", "ROB");
    assert.deepEqual(heard(session).ROB, [["b2", "b3"], "Daniel"], name);
  }
  // A name typed over by hand is settled when the writer goes on. The next person given it joins them and does not replace them.
  const both = new DocumentSession(ScreenplayDoc.fromScript(script));
  writeCast(both, { characters: [{ ...row("b1", "BOB", "Daniel"), cueIds: ["b1", "b2", "b3"] }, { ...row("j1", "JO", "Moira"), cueIds: ["j1"] }] });
  followCues(both);
  type(both, "j1", "KIT");
  for (const id of ["b1", "b2", "b3"]) type(both, id, "KIT");
  assert.deepEqual(heard(both), { KIT: [["b1", "j1", "b2", "b3"], "Moira"] });
  // Rename Character writes the cast itself. A line under another of BOB's names that no list has does not undo that.
  const renamed = open();
  writeCast(renamed, { characters: [{ ...row("b1", "BOB", "Daniel", false, ["JO"]), cueIds: ["b1"] }] });
  renamed.edit(() => { renameStoredName(renamed.doc, renamed.script(), "BOB", "CY"); applyTextEdits(renamed.doc, planRename(renamed.script(), "BOB", "CY").edits); });
  assert.deepEqual(readStoredCast(renamed.doc).characters.map((c) => [c.name, c.aliases]), [["CY", ["JO"]]]);
  assert.deepEqual(heard(renamed), { CY: [["b1", "j1", "b2", "b3"], "Daniel"] });
  const cut = open();
  cut.edit(() => { for (const id of ["b1", "b1d"]) cut.doc.deleteParagraph(id); });
  type(cut, "b2", "JO");
  assert.deepEqual(heard(cut), { JO: [["j1", "b2"], undefined], BOB: [["b3"], "Daniel"] });
});

test("a name met halfway while a character's only line is typed over takes no part in it", () => {
  // JOHN is JO for a moment, who has lines. With another line in the script since, or Backspace instead of typing over it all.
  const cases: [string, string, string, number][] = [
    ["BOB", "JO", "JOHN", 0], ["ANNA", "ANN", "ANNA", 3], ["COP", "GUARD", "GUARD 2", 0], ["DANA REYES", "DANA", "MARLA", 0], ["DANA REYES", "DANA", "MARLA", 1],
  ];
  for (const [from, other, to, kept] of cases) {
    const session = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
      p("s1", "sceneHeading", "INT. DINER - NIGHT"), p("a1", "character", from), p("a1d", "dialogue", "One."), p("o1", "character", other), p("o1d", "dialogue", "Two."),
      p("s2", "sceneHeading", "EXT. ALLEY - DAWN"), p("o2", "character", other), p("o2d", "dialogue", "Three."),
    ] }));
    writeCast(session, { characters: [{ ...row("a1", from, "Daniel"), cueIds: ["a1"] }] });
    session.undo.clear();
    followCues(session);
    const heard = () => Object.fromEntries(castForScript(session.script(), readStoredCast(session.doc)).state.cast.map((c) => [c.name, [c.cueIds, c.voices.system]]));
    const text = () => session.doc.paragraph("a1").runs.map((run) => run.text).join("");
    if (kept) while (text().length > kept) session.edit(() => session.doc.deleteText("a1", text().length - 1, 1));
    else session.edit(() => session.doc.replaceText("a1", 0, text().length, to[0]!));
    // Backspace goes back to the letters the two names share, then on to none.
    if (kept && !to.startsWith(text())) session.edit(() => session.doc.deleteText("a1", 0, text().length));
    for (const letter of to.slice(text().length)) session.edit(() => session.doc.insertText("a1", text().length, letter));
    assert.deepEqual(heard(), { [to]: [["a1"], "Daniel"], [other]: [["o1", "o2"], undefined] }, `${from} to ${to}`);
    if (from === to) continue;
    // Their old name is free once the writer is on another line.
    session.edit(() => session.doc.replaceText("o2", 0, other.length, from));
    assert.deepEqual(heard(), { [to]: [["a1"], "Daniel"], [other]: [["o1"], undefined], [from]: [["o2"], undefined] }, `${from} to ${to}, then a new ${from}`);
  }
  // A line that has gone is not being typed. KIT, who has BOB's voice now, keeps it.
  const cut = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    p("s1", "sceneHeading", "INT. DINER - NIGHT"), p("k1", "character", "KIT"), p("k1d", "dialogue", "One."), p("b1", "character", "BOB"), p("b1d", "dialogue", "Two."),
  ] }));
  writeCast(cut, { characters: [{ ...row("b1", "BOB", "Daniel"), cueIds: ["b1"] }] });
  followCues(cut);
  cut.edit(() => cut.doc.replaceText("b1", 0, 3, "KIT"));
  cut.edit(() => { for (const id of ["b1", "b1d"]) cut.doc.deleteParagraph(id); });
  assert.deepEqual(castForScript(cut.script(), readStoredCast(cut.doc)).state.cast.map((c) => [c.name, c.voices.system]), [["KIT", "Daniel"]]);
});

test("confirmed aliases keep the voice map and rename-safe identity", () => {
  const aliased: Script = { titlePage: [], paragraphs: [
    p("s", "sceneHeading", "INT. DINER - NIGHT"),
    p("old", "character", "OLD NORA"), p("oldd", "dialogue", "We are closed."),
    p("n", "character", "NORA"), p("nd", "dialogue", "I know."),
  ] };
  const confirmed: CharacterIdentity[] = [{ id: "n", displayName: "NORA", aliases: ["OLD NORA"], cueIds: [] }];
  const view = castForScript(aliased, { characters: [{ id: "n", name: "NORA", aliases: ["OLD NORA"], locked: false, voices: { system: "Daniel" } }] });
  assert.equal(view.state.cast.length, 1);
  assert.equal(view.state.cast[0]!.voices.system, "Daniel");
  const map = voiceMap(view.state, "system");
  assert.equal(map["NORA"], "Daniel");
  assert.equal(map["OLD NORA"], "Daniel");
  assert.equal(buildCharacterRegistry(aliased, confirmed).characters.length, 1);
});

test("merging stored characters keeps the target voice, aliases and lock", () => {
  const session = new DocumentSession(ScreenplayDoc.fromScript(SCRIPT));
  writeCast(session, { characters: [row("m1", "MAYA", "Samantha", false, ["MARIA"]), { ...row("e1", "ELI", "Moira", true), voices: { system: "Moira", phonon: "UK_George" } }] });
  assert.equal(mergeStoredCharacters(session, "e1", "m1"), true);
  const stored = readStoredCast(session.doc);
  assert.deepEqual(stored.characters.map((c) => c.id), ["m1"]);
  const merged = stored.characters[0]!;
  assert.equal(merged.voices.system, "Samantha");
  assert.equal(merged.voices.phonon, "UK_George");
  assert(merged.locked);
  assert.deepEqual(merged.aliases.sort(), ["ELI", "MARIA"]);
});

test("confirming an alias before any other cast write still merges the visible rows", () => {
  const session = new DocumentSession(ScreenplayDoc.fromScript(SCRIPT));
  const known = [row("m1", "DETECTIVE MAYA", ""), row("m2", "MAYA", "")];
  assert.equal(mergeStoredCharacters(session, "m2", "m1", known), true);
  const stored = readStoredCast(session.doc);
  assert.deepEqual(stored.characters.map((c) => c.id), ["m1"]);
  assert.deepEqual(stored.characters[0]!.aliases, ["MAYA"]);
});

test("ignored alias pairs stop being suggestions without touching the names", () => {
  const session = new DocumentSession(ScreenplayDoc.fromScript(SCRIPT));
  assert.equal(ignoreAlias(session, "m1", "OLD NORA"), true);
  const stored = readStoredCast(session.doc);
  assert.deepEqual(stored.ignoredAliases, [JSON.stringify(["m1", "OLD NORA"])]);
  assert.equal(stored.characters.length, 0);
});

// ---------- proposals ----------

function proposalFixture() {
  const registry = buildCharacterRegistry(SCRIPT);
  const state = fillCast(castForScript(SCRIPT, {}).state, "system", inventory);
  const packets = registry.characters.map((identity) => characterEvidence(SCRIPT, identity, { maxLines: 2 }));
  const context: ProposalContext = { cast: state.cast, inventory, packets };
  return { state, packets, context };
}

test("rows with unknown IDs, locked roles or uninstalled voices are dropped, and a proposal with none left is rejected", () => {
  const { state, context } = proposalFixture();
  const valid = { assignments: [{ id: state.cast[0]!.id, voice: "Samantha", gender: "unclear", reason: "Low and plain.", evidence: [context.packets[0]!.anchors[0]!] }] };
  assert.equal(parseCastProposal(JSON.stringify(valid), context)[0]!.voice, "Samantha");
  const id = state.cast[0]!.id, anchor = context.packets[0]!.anchors[0]!;
  assert.throws(() => parseCastProposal(JSON.stringify({ assignments: [{ id: "nobody", voice: "Samantha", evidence: [anchor] }] }), context), /unknown or locked/);
  assert.throws(() => parseCastProposal(JSON.stringify({ assignments: [{ id, voice: "Invented", evidence: [anchor] }] }), context), /not installed/);
  // Paragraph citations are no longer asked for; one the model adds anyway is ignored.
  assert.equal(parseCastProposal(JSON.stringify({ assignments: [{ id, voice: "Samantha", gender: "unclear", evidence: ["missing"] }] }), context)[0]!.voice, "Samantha");
  const mixed = parseCastProposal(JSON.stringify({ assignments: [{ id: "nobody", voice: "Samantha", gender: "unclear", evidence: [anchor] }, valid.assignments[0]] }), context);
  assert.deepEqual(mixed.map((row) => row.id), [id]);
  assert.throws(() => parseCastProposal(JSON.stringify({ assignments: [{ id, voice: "Samantha", evidence: [anchor], extra: true }] }), context), /fields/);
  assert.throws(() => parseCastProposal(JSON.stringify({ assignments: [{ id, voice: "Samantha", evidence: [], reason: "x".repeat(301) }] }), context));
  const locked = { ...context, cast: state.cast.map((c, index) => index === 0 ? { ...c, locked: true } : c) };
  assert.throws(() => parseCastProposal(JSON.stringify(valid), locked), /unknown or locked/);
});

test("one invalid response gets one repair attempt and the second result is validated", async () => {
  const { state, context } = proposalFixture();
  const id = state.cast[0]!.id, anchor = context.packets[0]!.anchors[0]!;
  let calls = 0;
  const answer = JSON.stringify({ assignments: [{ id, voice: "Daniel", gender: "unclear", reason: "Dry.", evidence: [anchor] }] });
  const result = await requestCastProposal(async () => (++calls === 1 ? "this is not json" : answer), context);
  assert.equal(calls, 2);
  assert.equal(result[0]!.voice, "Daniel");
});

test("the casting prompt stays bounded when many characters are unlocked", () => {
  const { context } = proposalFixture();
  const many = Array.from({ length: 40 }, (_, index) => ({
    ...context.packets[0]!, characterId: `c${index}`, name: `CHARACTER ${index}`,
    lines: Array.from({ length: 4 }, (_, line) => ({ paragraphId: `c${index}-${line}`, sceneId: "s1", text: "x".repeat(220) })),
    descriptions: Array.from({ length: 3 }, (_, row) => ({ paragraphId: `c${index}-d${row}`, text: "y".repeat(260) })),
    parentheticals: [{ paragraphId: `c${index}-p`, text: "z".repeat(80) }],
  }));
  const request = castingRequest({ ...context, packets: many });
  const content = request.messages[0]!.content;
  assert.equal(typeof content, "string");
  assert((content as string).length <= 30_000);
  assert((content as string).includes("\"characters\""));
});

test("a second invalid response fails clearly and changes no cast", async () => {
  const { context } = proposalFixture();
  const session = new DocumentSession(ScreenplayDoc.fromScript(SCRIPT));
  writeCast(session, { characters: [row("m1", "MAYA", "Samantha", true)] });
  const before = JSON.stringify(readStoredCast(session.doc));
  let calls = 0;
  await assert.rejects(requestCastProposal(async () => { calls++; return '{"assignments":[{"id":"nobody","voice":"x","evidence":["nope"]}]}'; }, context), CastingProposalError);
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(readStoredCast(session.doc)), before);
});

// ---------- ensemble ----------

const voices: VoiceInfo[] = [
  { id: "a", engine: "system", name: "Low British", tags: ["british", "male", "low", "gravelly"] },
  { id: "b", engine: "system", name: "Bright American", tags: ["american", "female", "bright"] },
  { id: "c", engine: "system", name: "Dry American", tags: ["american", "male", "dry"] },
];

test("characters who share a scene get different voices", () => {
  const { packets } = proposalFixture();
  const subjects = packets.map((packet) => subjectFromPacket(packet));
  const assigned = assignEnsemble({ subjects, voices, narratorVoice: "b" });
  const maya = packets.find((packet) => packet.name === "MAYA")!.characterId;
  const eli = packets.find((packet) => packet.name === "ELI")!.characterId;
  assert.notEqual(assigned[maya], assigned[eli]);
});

test("ensemble assignment is deterministic, including when input order changes", () => {
  const { packets } = proposalFixture();
  const subjects = packets.map((packet) => subjectFromPacket(packet));
  const first = assignEnsemble({ subjects, voices, narratorVoice: "b" });
  const second = assignEnsemble({ subjects: [...subjects].reverse(), voices: [...voices].reverse(), narratorVoice: "b" });
  assert.deepEqual(second, first);
  assert.deepEqual(assignEnsemble({ subjects, voices, narratorVoice: "b" }), first);
});

test("explicit vocal evidence in the script outranks an arbitrary voice", () => {
  const subjects = [{ id: "x", name: "X", lineCount: 5, sceneIds: ["s1"], evidence: "She speaks with a British accent." }];
  assert.equal(assignEnsemble({ subjects, voices }).x, "a");
});

test("the narrator's voice is kept away from a major character and locks are untouched", () => {
  const subjects = [
    { id: "lead", name: "MAYA", lineCount: 90, sceneIds: ["s1"], evidence: "" },
    { id: "small", name: "SAM", lineCount: 2, sceneIds: ["s2"], evidence: "" },
  ];
  const assigned = assignEnsemble({ subjects, voices, narratorVoice: "a", locked: { small: "c" } });
  assert.notEqual(assigned.lead, "a");
  assert.equal(assigned.small, "c");
});

test("recasting one character leaves every other assignment alone", () => {
  const subjects = [
    { id: "maya", name: "MAYA", lineCount: 20, sceneIds: ["s1"], evidence: "" },
    { id: "eli", name: "ELI", lineCount: 18, sceneIds: ["s1"], evidence: "" },
    { id: "sam", name: "SAM", lineCount: 2, sceneIds: ["s2"], evidence: "" },
  ];
  const current = { maya: "a", eli: "b", sam: "c" };
  const next = recastCharacter({ subjects, voices, current }, "eli");
  assert.equal(next.maya, "a");
  assert.equal(next.sam, "c");
  assert.notEqual(next.eli, "b");
  assert.notEqual(next.eli, next.maya);
});

test("three audition choices are distinct, deterministic and use the character's own line", () => {
  const { packets } = proposalFixture();
  const subjects = packets.map((packet) => subjectFromPacket(packet));
  const maya = subjects.find((subject) => subject.name === "MAYA")!;
  const packet = packets.find((row) => row.characterId === maya.id)!;
  assert(packet.lines.length > 0);
  const first = auditionChoices({ subjects, voices, narratorVoice: "c", current: { maya: "a" } }, maya.id);
  assert.equal(first.length, 3);
  assert.equal(new Set(first.map((voice) => voice.id)).size, 3);
  assert.deepEqual(auditionChoices({ subjects, voices, narratorVoice: "c", current: { maya: "a" } }, maya.id), first);
  assert.equal(auditionChoices({ subjects, voices: voices.slice(0, 2), narratorVoice: "c" }, maya.id).length, 2);
});

test("voiceInfos turns the installed list into tag-bearing candidates", () => {
  assert.deepEqual(voiceInfos(inventory, "system")[0], { id: "Samantha", engine: "system", name: "Samantha", tags: ["en-us", "american"] });
  assert.deepEqual(voiceInfos(inventory, "system")[1]!.tags, ["en-gb", "british"]);
  assert.equal(parseCast({ characters: [{ id: "m1", name: "MAYA", aliases: ["MARIA"], voices: { system: "Samantha" } }] }).cast[0]!.aliases[0], "MARIA");
  const state = fillCast(castForScript(SCRIPT, {}).state, "system", inventory);
  assert.equal(voiceMap(state, "system")[NARRATOR], inventory[0]!.id);
  assert.equal(writeCastState(new DocumentSession(ScreenplayDoc.fromScript(SCRIPT)), state), true);
  assert.deepEqual(state.cast.map((c: CastBinding) => c.name), ["MAYA", "ELI"]);
});


test("disconnected legacy edits migrate only their characters and preserve both new voices", () => {
  const legacy = { version: 1, narrator: { system: "Narrator" }, cast: [
    { ...row("m1", "MAYA", "Old Maya"), cueIds: ["m1", "m2"] },
    { ...row("e1", "ELI", "Old Eli"), cueIds: ["e1"] },
  ] };
  const { a, b, deliver } = sessionPair(legacy);
  writeCast(a, { characters: [row("m1", "MAYA", "New Maya")] });
  writeCast(b, { characters: [row("e1", "ELI", "New Eli")] });
  deliver();
  for (const session of [a, b]) {
    const stored = readStoredCast(session.doc);
    assert.equal(stored.characters.find((c) => c.id === "m1")!.voices.system, "New Maya");
    assert.equal(stored.characters.find((c) => c.id === "e1")!.voices.system, "New Eli");
    assert.equal(stored.narrator.system, "Narrator");
  }
});

test("concurrent first edits of one legacy character merge engines without restoring defaults", () => {
  const legacy = { cast: [{ ...row("m1", "MAYA", "Old Maya"), cueIds: ["m1", "m2"] }] };
  const { a, b, deliver } = sessionPair(legacy);
  writeCast(a, { characters: [row("m1", "MAYA", "New Maya", true)] });
  writeCast(b, { characters: [{ ...row("m1", "MAYA", ""), voices: { phonon: "UK_George" } }] });
  deliver();
  for (const session of [a, b]) {
    assert.equal(readStoredCast(session.doc).characters[0]!.locked, true);
    assert.deepEqual(readStoredCast(session.doc).characters[0]!.voices,
      { phonon: "UK_George", system: "New Maya" });
  }
  writeCast(b, { characters: [{ ...row("m1", "MAYA", ""), voices: { ming: "another" } }] });
  deliver();
  assert.equal(readStoredCast(a.doc).characters[0]!.voices.system, "New Maya");
});

test("legacy cue identity survives migration, deletion of m1 and rename of m2", () => {
  const session = new DocumentSession(ScreenplayDoc.fromScript(SCRIPT));
  session.doc.meta.set(LEGACY_CAST_KEY, {
    cast: [{ ...row("m1", "MAYA", "Samantha", true, ["MAY"]), cueIds: ["m1", "m2"] }],
  });
  writeCast(session, { characters: [row("e1", "ELI", "Moira")] });
  const deleted = { ...SCRIPT, paragraphs: SCRIPT.paragraphs.filter((p) => !["m1", "md"].includes(p.id)) };
  const afterDelete = castForScript(deleted, readStoredCast(session.doc)).state;
  writeCastState(session, afterDelete);
  const renamed = { ...deleted, paragraphs: deleted.paragraphs.map((p) =>
    p.id === "m2" ? { ...p, runs: [{ text: "MARIA" }] } : p) };
  const binding = castForScript(renamed, readStoredCast(session.doc)).state.cast.find((c) => c.name === "MARIA")!;
  assert.equal(binding.id, "m1");
  assert.equal(binding.voices.system, "Samantha");
  assert.equal(binding.locked, true);
  assert(binding.aliases.includes("MAY"));
});

test("a later v2 write from an older peer still shows through fields the v3 writers never touched", () => {
  const v2Row = (doc: ScreenplayDoc, voice: string, locked: boolean, aliases: string[]) => {
    const map = new Y.Map<unknown>();
    map.set("name", "MAYA"); map.set("locked", locked);
    const list = new Y.Array<string>(); list.push(aliases); map.set("aliases", list);
    const voices = new Y.Map<string>(); voices.set("system", voice); map.set("voices", voices);
    doc.meta.set("tableRead.cast.v2.character.m1", map);
  };
  const { a, b, deliver } = sessionPair();
  a.edit(() => v2Row(a.doc, "Samantha", false, []));
  deliver();
  writeCast(a, { characters: [{ id: "m1", name: "MAYA", aliases: [], locked: false, voices: { system: "Samantha", phonon: "UK_George" } }] });
  b.edit(() => v2Row(b.doc, "Daniel", true, ["MAYA HALE"]));
  deliver();
  for (const session of [a, b]) {
    const maya = readStoredCast(session.doc).characters.find((c) => c.id === "m1")!;
    assert.deepEqual(maya.voices, { phonon: "UK_George", system: "Daniel" });
    assert.equal(maya.locked, true);
    assert.deepEqual(maya.aliases, ["MAYA HALE"]);
  }
});

test("v3 data survives when the legacy row is deleted or flattened by a history restore", () => {
  const doc = ScreenplayDoc.fromScript(SCRIPT);
  const map = new Y.Map<unknown>();
  map.set("name", "MAYA"); map.set("locked", false);
  const voices = new Y.Map<string>(); voices.set("system", "Samantha"); map.set("voices", voices);
  doc.meta.set("tableRead.cast.v2.character.m1", map);
  const session = new DocumentSession(doc);
  writeCast(session, { characters: [{ id: "m1", name: "MAYA", aliases: [], locked: true, voices: { system: "Samantha", phonon: "UK_George" } }] });
  // A restore writes the old row back as plain JSON, not nested maps.
  doc.meta.set("tableRead.cast.v2.character.m1", { name: "MAYA", aliases: ["M"], cueIds: [], locked: false, voices: { system: "Daniel" } });
  let maya = readStoredCast(doc).characters.find((c) => c.id === "m1")!;
  assert.deepEqual(maya.voices, { phonon: "UK_George", system: "Daniel" });
  assert.equal(maya.locked, true);
  doc.meta.delete("tableRead.cast.v2.character.m1");
  maya = readStoredCast(doc).characters.find((c) => c.id === "m1")!;
  assert.equal(maya.name, "MAYA");
  assert.equal(maya.voices.phonon, "UK_George");
  assert.equal(maya.locked, true);
});

test("a locked voice outside the pool stays on its role and is never handed to anyone else", () => {
  const { packets } = proposalFixture();
  const subjects = packets.map((packet) => subjectFromPacket(packet));
  const maya = packets.find((packet) => packet.name === "MAYA")!.characterId;
  const assigned = assignEnsemble({ subjects, voices, narratorVoice: "b", locked: { [maya]: "Bells" } });
  assert.equal(assigned[maya], "Bells");
  assert.deepEqual(Object.entries(assigned).filter(([id, voice]) => voice === "Bells" && id !== maya), []);
});
