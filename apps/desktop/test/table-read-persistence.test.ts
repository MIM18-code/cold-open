// Table-read data beside an FDX or Fountain script, its matching rules and the portable bundle. The sidecar is
// never written silently, a mismatch never attaches, and a bundle import can only reach fields the format names.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyTextEdits, parseFdx, parseFountain, plainText, planRename, ScreenplayDoc, withCastNames, writeFdx, writeFountain,
  type Script,
} from "@screenplay/engine";
import { DocumentSession, type SourceFormat } from "../src/renderer/core/session.ts";
import { joinNames, keepApart, keepCastNames, nameQuestions, otherNames, renameOtherNames, separateName } from "../src/renderer/features/characters/names.ts";
import { encodeNative } from "../src/renderer/core/fileformat.ts";
import { readSession } from "../src/renderer/features/file/formats.ts";
import { castForScript } from "../src/renderer/features/table-read/cast-parse.ts";
import { followCues, mergeStoredCharacters, readStoredCast, renameStoredName, settleStoredCast, storedCharacters, writeCast } from "../src/renderer/features/table-read/cast-store.ts";
import { PRONUNCIATION_KEY } from "../src/renderer/features/table-read/pronunciation.ts";
import { anchorAt, createRecord, putRecord, records, resolveAnchor } from "../src/renderer/features/rewrite/records.ts";
import {
  applySidecar, buildSidecar, duplicateDestination, reviewedMatch, buildSourceManifest, hasTableReadData, matchSidecar, noteAnchorIn,
  parseSidecar, type TableReadSidecar,
} from "../src/renderer/features/table-read/sidecar.ts";
import {
  assertAssetBudget, BUNDLE_EXTENSION, BUNDLE_IMPORT_EXTENSIONS, createBundle, decodedBytes, LEGACY_BUNDLE_EXTENSION,
  parseBundle, MAX_REFERENCE_BYTES,
} from "../src/renderer/features/table-read/bundle.ts";
import {
  importReferences, isShareableProvenance, isScriptPath, LEGACY_SIDECAR_SUFFIX, readSidecar, shareableReferences, sidecarPathFor, writeSidecar, SIDECAR_SUFFIX,
} from "../src/main/table-read-sidecar.ts";
import { ReferenceBank } from "../src/main/tts/reference-bank.ts";
import { TABLE_READ } from "../src/shared/channels/table-read.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";

const SCRIPT: Script = { titlePage: [], paragraphs: [
  { id: "s1", type: "sceneHeading", sceneId: "s1", runs: [{ text: "INT. DINER - NIGHT" }] },
  { id: "m1", type: "character", runs: [{ text: "MAYA" }] },
  { id: "md", type: "dialogue", runs: [{ text: "The door was open." }] },
  { id: "e1", type: "character", runs: [{ text: "ELI" }] },
  { id: "ed", type: "dialogue", runs: [{ text: "Then we close it." }] },
] };
const OTHER: Script = { titlePage: [], paragraphs: [
  { id: "x1", type: "sceneHeading", sceneId: "x1", runs: [{ text: "EXT. PIER - DAWN" }] },
  { id: "x2", type: "character", runs: [{ text: "VOSS" }] },
  { id: "x3", type: "dialogue", runs: [{ text: "Nothing came back." }] },
] };

function sessionWith(script: Script = SCRIPT, format: SourceFormat = "fdx", extra = true): DocumentSession {
  const session = new DocumentSession(ScreenplayDoc.fromScript(script), { path: "/tmp/Draft.fdx", format, name: "Draft" });
  session.undo.clear();
  if (!extra) return session;
  writeCast(session, { narrator: { system: "Daniel" }, characters: [
    { id: "m1", name: "MAYA", aliases: [], locked: true, voices: { system: "Samantha" } },
    { id: "e1", name: "ELI", aliases: ["ELEANOR"], locked: false, voices: { system: "Moira", qwen: "voice-eli" } },
  ] });
  session.edit(() => session.doc.meta.set(PRONUNCIATION_KEY, [{ from: "Maya", to: "May-ah" }]));
  session.edit(() => putRecord(session.doc, createRecord("note", "Listening note", "Try a beat.", {
    anchor: anchorAt(session.doc, { paragraphId: "md", offset: 0 }, { paragraphId: "md", offset: 8 }),
    ...({ readSession: { id: "read-1", revision: "rev-1", spokenText: "The door was open." } } as object),
  })));
  return session;
}

const sidecarOf = (session: DocumentSession, project = PROJECT): TableReadSidecar =>
  buildSidecar(session, { projectId: project, created: "2026-10-31T00:00:00.000Z" });

function wav(): Buffer {
  const bytes = Buffer.alloc(48);
  bytes.write("RIFF"); bytes.writeUInt32LE(40, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24); bytes.writeUInt32LE(48_000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(4, 40);
  return bytes;
}

// ---------- sidecar round trip ----------

test("an FDX sidecar round-trips cast, pronunciations and listening notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "table-read-sidecar-"));
  try {
    const scriptPath = join(dir, "Draft.fdx");
    const sidecar = sidecarOf(sessionWith());
    assert.equal(sidecar.source.format, "fdx");
    assert.deepEqual(sidecar.source.characters.map((row) => row.id).sort(), ["e1", "m1"]);
    assert(sidecar.source.characters.every((row) => row.cueIds.length > 0), "FDX keeps cue paragraph IDs");
    assert.equal(sidecar.cast.characters.find((row) => row.id === "m1")!.locked, true);
    assert.equal(sidecar.pronunciations[0]!.to, "May-ah");
    assert.equal(sidecar.notes.length, 1);

    await writeSidecar(scriptPath, JSON.stringify(sidecar));
    const text = await readSidecar(scriptPath);
    assert.equal(text === null, false);
    const parsed = parseSidecar(JSON.parse(text!));
    assert.deepEqual(parsed.cast, sidecar.cast);
    assert.deepEqual(parsed.pronunciations, sidecar.pronunciations);
    assert.deepEqual(parsed.notes, sidecar.notes);
    assert.equal(parsed.projectId, PROJECT);
    assert.deepEqual(await readdir(dir), ["Draft.fdx" + SIDECAR_SUFFIX]);

    // A second write replaces the file through a random temporary name, leaving nothing behind.
    await writeSidecar(scriptPath, JSON.stringify({ ...sidecar, updated: "2026-11-01T00:00:00.000Z" }));
    assert.deepEqual(await readdir(dir), ["Draft.fdx" + SIDECAR_SUFFIX]);
    assert.equal((await readSidecar(scriptPath))!.includes("2026-11-01"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("names an FDX file brought join the table-read file's character, who keeps the voice", () => {
  // The table-read file knows her by the cue that was her first then. A line added above it gives her another ID here.
  const script: Script = { titlePage: [], paragraphs: SCRIPT.paragraphs.toSpliced(1, 0,
    { id: "m0", type: "character", runs: [{ text: "MAYA" }] }, { id: "m0d", type: "dialogue", runs: [{ text: "Hello?" }] }) };
  const sidecar = sidecarOf(sessionWith()), target = sessionWith(script, "fdx", false);
  keepCastNames(target, { "MAYA LIN": "MAYA" });
  assert.deepEqual(readStoredCast(target.doc).characters.map((row) => row.id), ["m0"]);
  assert.equal(applySidecar(target, sidecar, matchSidecar(sidecar, target.script(), "fdx")).applied, true);
  const maya = readStoredCast(target.doc).characters.filter((row) => row.name === "MAYA");
  assert.deepEqual(maya.map((row) => [row.id, row.aliases, row.voices, row.locked]), [["m1", ["MAYA LIN"], { system: "Samantha" }, true]]);
});

test("a joined character keeps one name and the voice through saves after a cue is retyped or cut", () => {
  const cue = (id: string, name: string): Script["paragraphs"] => [{ id, type: "character", runs: [{ text: name }] }, { id: `${id}d`, type: "dialogue", runs: [{ text: "Hello." }] }];
  const scene = (id: string, text: string): Script["paragraphs"][number] => ({ id, type: "sceneHeading", sceneId: id, runs: [{ text }] });
  const make = (second: string) => {
    const session = sessionWith({ titlePage: [], paragraphs: [scene("s1", "INT. ONE - DAY"), ...cue("b1", "BOB"), ...cue("c1", "CY"), scene("s2", "INT. TWO - DAY"), ...cue("b2", second)] }, "fdx", false);
    writeCast(session, { characters: [{ id: "b1", name: "BOB", aliases: [], cueIds: second === "BOB" ? ["b1", "b2"] : ["b1"], locked: true, voices: { system: "Samantha" } }] });
    return session;
  };
  const retyped = make("BOB"), cut = make("THE VOICE");
  retyped.edit(() => applyTextEdits(retyped.doc, [{ paragraphId: "b1", from: 0, to: 3, text: "THE VOICE", kind: "cue" }]));
  joinNames(retyped, "THE VOICE", "BOB");
  joinNames(cut, "THE VOICE", "BOB");
  cut.edit(() => { for (const id of ["b1", "b1d"]) cut.doc.deleteParagraph(id); });
  for (let session of [retyped, cut]) for (let save = 1; save <= 3; save++) {
    const file = parseFdx(writeFdx(withCastNames(session.script(), session.doc))), sidecar = sidecarOf(session);
    session = sessionWith(file, "fdx", false);
    if (file.castNames) keepCastNames(session, file.castNames);
    assert.equal(applySidecar(session, sidecar, matchSidecar(sidecar, session.script(), "fdx")).applied, true);
    assert.deepEqual(readStoredCast(session.doc).characters.filter((row) => Object.keys(row.voices).length).map((row) => [row.name, row.aliases, row.voices, row.locked]),
      [["BOB", ["THE VOICE"], { system: "Samantha" }, true]], `save ${save}`);
    assert.deepEqual(withCastNames(session.script(), session.doc).castNames, { "THE VOICE": "BOB" }, `save ${save}`);
  }
});

// Scenes of cues, each cue as [paragraph ID, name] with a line of its own.
const scenes = (...list: [string, string][][]): Script => ({ titlePage: [], paragraphs: list.flatMap((cues, i): Script["paragraphs"] => [
  { id: `s${i}`, type: "sceneHeading", sceneId: `s${i}`, runs: [{ text: `INT. ROOM ${i} - DAY` }] },
  ...cues.flatMap(([id, name]): Script["paragraphs"] => [{ id, type: "character", runs: [{ text: name }] }, { id: `${id}d`, type: "dialogue", runs: [{ text: `Line ${id}.` }] }]),
]) });
const retype = (session: DocumentSession, id: string, name: string) =>
  session.edit(() => applyTextEdits(session.doc, [{ paragraphId: id, from: 0, to: plainText(session.doc.paragraphs().find((p) => p.id === id)!.runs).length, text: name, kind: "cue" }]));
const rename = (session: DocumentSession, from: string, to: string) => {
  const plan = planRename(session.script(), from, to, otherNames(session.doc));
  session.edit(() => {
    renameStoredName(session.doc, session.script(), from, plan.upper);
    renameOtherNames(session, from, plan.upper);
    applyTextEdits(session.doc, plan.edits);
  });
};
const saveAndReopen = (session: DocumentSession): DocumentSession => {
  const file = parseFdx(writeFdx(withCastNames(session.script(), session.doc))), sidecar = sidecarOf(session), next = sessionWith(file, "fdx", false);
  if (file.castNames) keepCastNames(next, file.castNames);
  assert.equal(applySidecar(next, sidecar, matchSidecar(sidecar, next.script(), "fdx")).applied, true);
  return next;
};
/** Who speaks in Table Read, with their voice and how many cues they have. */
const heard = (session: DocumentSession) => Object.fromEntries(castForScript(session.script(), readStoredCast(session.doc)).state.cast.map((c) => [c.name, `${c.voices.system ?? "no voice"} x${c.cueIds.length}`]));
const voiced = (id: string, name: string, voice: string, ...cueIds: string[]) => ({ id, name, aliases: [], cueIds: [id, ...cueIds], locked: true, voices: { system: voice } });

test("voice assignments follow a cue changed to action after dialogue edits", () => {
  const s = sessionWith(scenes([["c1", "COP"], ["c2", "COP"]]), "fdx", false);
  writeCast(s, { characters: [voiced("c1", "COP", "Sam", "c2")] });
  const stop = followCues(s);
  s.edit(() => s.doc.insertText("c1d", 0, "First "));
  s.edit(() => {
    s.doc.insertText("c1d", 0, "Another ");
    s.doc.setType("c2", "action");
  });
  assert.deepEqual(readStoredCast(s.doc).characters[0]?.cueIds, ["c1"]);
  s.edit(() => s.doc.setType("c2", "character"));
  assert.deepEqual(heard(s), { COP: "Sam x2" });
  stop();
});

test("a first line given to someone else keeps both people and their voices through saves", () => {
  for (const [to, joined] of [["JO", false], ["JO", true], ["KIT", false]] as const) {
    let session = sessionWith(scenes([["b1", "BOB"], ["j1", "JO"]], [["b2", "BOB"], ["v1", "THE VOICE"]]), "fdx", false);
    writeCast(session, { characters: [voiced("b1", "BOB", "Sam", "b2")] });
    if (joined) joinNames(session, "THE VOICE", "BOB");
    retype(session, "b1", to);
    const before = heard(session), castNames = joined ? { "THE VOICE": "BOB" } : undefined;
    assert.equal(before.BOB, `Sam x${joined ? 2 : 1}`);
    for (let save = 1; save <= 3; save++) {
      session = saveAndReopen(session);
      assert.deepEqual(heard(session), before, `${to} save ${save}`);
      assert.deepEqual(withCastNames(session.script(), session.doc).castNames, castNames, `${to} save ${save}`);
    }
  }
});

test("renaming someone to a name another character has keeps every voice through saves", () => {
  let session = sessionWith(scenes([["b1", "BOB"], ["c1", "CY"], ["j1", "JO"]], [["b2", "BOB"]]), "fdx", false);
  writeCast(session, { narrator: { system: "Tom" }, characters: [voiced("b1", "BOB", "Sam", "b2"), voiced("c1", "CY", "Dan"), voiced("j1", "JO", "Moira")] });
  rename(session, "BOB", "Cy");
  for (let save = 1; save <= 3; save++) {
    session = saveAndReopen(session);
    assert.deepEqual(heard(session), { CY: "Dan x3", JO: "Moira x1" }, `save ${save}`);
    assert.deepEqual(readStoredCast(session.doc).narrator, { system: "Tom" });
  }
});

test("a name typed over by hand is free after a save, a voice choice or a rename: its next owner is someone else", () => {
  const steps: Record<string, [string, (session: DocumentSession) => DocumentSession]> = {
    "straight away": ["MARLA", (session) => session],
    "after a save": ["MARLA", saveAndReopen],
    "after a voice choice": ["MARLA", (session) => {
      const row = storedCharacters(castForScript(session.script(), readStoredCast(session.doc)).state).find((c) => c.name === "MARLA")!;
      writeCast(session, { characters: [{ ...row, voices: { system: "Sam" } }] });
      return session;
    }],
    "after a rename": ["ANNA", (session) => { rename(session, "MARLA", "Anna"); return session; }],
  };
  for (const [when, [name, step]] of Object.entries(steps)) {
    let session = sessionWith(scenes([["c1", "COP"], ["a1", "AL"]], [["a2", "AL"], ["a3", "AL"]]), "fdx", false);
    writeCast(session, { characters: [voiced("c1", "COP", "Sam")] });
    retype(session, "c1", "MARLA");
    session = step(session);
    retype(session, "a3", "COP");
    assert.deepEqual(heard(session), { [name]: "Sam x1", AL: "no voice x2", COP: "no voice x1" }, when);
    assert.equal(withCastNames(session.script(), session.doc).castNames, undefined, when);
  }
});

test("a voice stays with someone typed over by hand through saves, whoever has their old name since", () => {
  const typed: [string, Script, ReturnType<typeof voiced>[], (session: DocumentSession) => void, Record<string, string>][] = [
    ["another cue typed over", scenes([["c1", "COP"], ["a1", "AL"]], [["a2", "AL"], ["a3", "AL"]]), [voiced("c1", "COP", "Sam")],
      (session) => { retype(session, "c1", "MARLA"); retype(session, "a3", "COP"); }, { MARLA: "Sam x1", AL: "no voice x2", COP: "no voice x1" }],
    ["Rename Character", scenes([["c1", "COP"], ["a1", "AL"]], [["a2", "AL"], ["a3", "AL"]]), [voiced("c1", "COP", "Sam")],
      (session) => { retype(session, "c1", "MARLA"); rename(session, "AL", "Cop"); }, { MARLA: "Sam x1", COP: "no voice x3" }],
    ["two voices", scenes([["m1", "MARLA"], ["b1", "BOB"]]), [voiced("m1", "MARLA", "Moira"), voiced("b1", "BOB", "Fred")],
      (session) => { retype(session, "b1", "JO"); retype(session, "m1", "BOB"); }, { BOB: "Moira x1", JO: "Fred x1" }],
    ["a name with lines already", scenes([["k1", "KIT"], ["b1", "BOB"]]), [voiced("b1", "BOB", "Sam")],
      (session) => retype(session, "b1", "KIT"), { KIT: "Sam x2" }],
  ];
  for (const [what, script, characters, type, expected] of typed) {
    let session = sessionWith(script, "fdx", false);
    writeCast(session, { characters });
    type(session);
    for (let save = 0; save <= 3; save++) {
      if (save) session = saveAndReopen(session);
      assert.deepEqual(heard(session), expected, `${what}, save ${save}`);
    }
  }
});

test("a voice keeps to its person when names change hands before anything is saved", () => {
  const cast = (session: DocumentSession, ...characters: ReturnType<typeof voiced>[]) => { writeCast(session, { characters }); followCues(session); return session; };
  const cases: [string, () => DocumentSession, Record<string, string>][] = [
    ["Rename Character to a name typed over a moment ago", () => {
      const session = cast(sessionWith(scenes([["c1", "COP"], ["a1", "AL"]], [["a2", "AL"]]), "fdx", false), voiced("c1", "COP", "Sam"), voiced("a1", "AL", "Dan", "a2"));
      retype(session, "c1", "MARLA");
      rename(session, "AL", "Cop");
      return session;
    }, { MARLA: "Sam x1", COP: "Dan x2" }],
    ["typed over after a join was taken back", () => {
      const session = cast(sessionWith(scenes([["b1", "BOB"], ["a1", "AL"]], [["a2", "AL"]]), "fdx", false), voiced("b1", "BOB", "Sam"));
      joinNames(session, "AL", "BOB");
      separateName(session, "AL");
      retype(session, "b1", "ROB");
      return session;
    }, { ROB: "Sam x1", AL: "no voice x2" }],
    ["a joined name renamed to someone with no voice", () => {
      const session = cast(sessionWith(scenes([["b1", "BOB"], ["n1", "ANNA"]], [["n2", "ANNE"]]), "fdx", false), voiced("b1", "BOB", "Sam"));
      joinNames(session, "ANNA", "BOB");
      rename(session, "ANNA", "Anne");
      return session;
    }, { BOB: "Sam x1", ANNE: "no voice x2" }],
    ["a second person of a name a rename put away, joined and separated", () => {
      const session = cast(sessionWith(scenes([["d1", "DANA"], ["r1", "ROSE"]], [["a1", "AL"], ["a2", "AL"]]), "fdx", false), voiced("d1", "DANA", "Sam"), voiced("r1", "ROSE", "Moira"));
      rename(session, "DANA", "Rose");
      retype(session, "a2", "DANA");
      const row = storedCharacters(castForScript(session.script(), readStoredCast(session.doc)).state).find((c) => c.name === "DANA")!;
      writeCast(session, { characters: [{ ...row, voices: { system: "Fred" } }] });
      joinNames(session, "DANA", "AL");
      separateName(session, "DANA");
      return session;
    // AL took the voice when the two were one person, and keeps it.
    }, { ROSE: "Moira x2", AL: "Fred x1", DANA: "Fred x1" }],
  ];
  for (const [what, run, expected] of cases) {
    let session = run();
    for (let save = 0; save <= 2; save++) {
      if (save) session = saveAndReopen(session);
      assert.deepEqual(heard(session), expected, `${what}, save ${save}`);
      assert.equal(withCastNames(session.script(), session.doc).castNames, undefined, `${what}, save ${save}`);
    }
  }
});

test("a new character added at the end with a name typed over a moment ago has no voice when a .screenplay is reopened", () => {
  const session = sessionWith(scenes([["c1", "COP"], ["a1", "AL"]]), "fdx", false);
  writeCast(session, { characters: [voiced("c1", "COP", "Sam")] });
  followCues(session);
  retype(session, "c1", "MARLA");
  session.edit(() => { for (const line of scenes([["c2", "COP"]]).paragraphs.slice(1)) session.doc.insertParagraph(session.doc.paragraphs().length, line); });
  const expected = { MARLA: "Sam x1", AL: "no voice x1", COP: "no voice x1" };
  assert.deepEqual(heard(session), expected);
  settleStoredCast(session);
  assert.deepEqual(heard(session), expected);
});

test("a voice stays with its character when a cue under another of their names is changed outside the app", () => {
  let session = sessionWith(scenes([["b1", "BOB"], ["k1", "KIT"]], [["b2", "BOB"]]), "fdx", false);
  writeCast(session, { characters: [voiced("b1", "BOB", "Sam", "b2")] });
  followCues(session);
  retype(session, "b1", "THE VOICE");
  joinNames(session, "THE VOICE", "BOB");
  const sidecar = sidecarOf(session), file = parseFdx(writeFdx(withCastNames(session.script(), session.doc)));
  file.paragraphs.find((p) => p.type === "character")!.runs = [{ text: "COP" }];
  session = sessionWith(file, "fdx", false);
  if (file.castNames) keepCastNames(session, file.castNames);
  assert.equal(applySidecar(session, sidecar, matchSidecar(sidecar, session.script(), "fdx")).applied, true);
  assert.equal(heard(session).BOB, "Sam x1");
  assert.equal(heard(session).COP, "no voice x1");
});

test("a table-read file from an older version keeps the voice of someone typed over by hand", () => {
  // Those versions wrote the row under the old name, and gave the old name's other lines the voice too.
  const older = (cues: [string, string][], ...characters: ReturnType<typeof voiced>[]) => {
    const session = sessionWith(scenes(cues), "fdx", false), file = { ...sidecarOf(session), cast: { narrator: {}, ignoredAliases: [], characters } };
    assert.equal(applySidecar(session, file, matchSidecar(file, session.script(), "fdx")).applied, true);
    // Nobody joined them, so they are two people, for Backlot as well.
    assert.equal(withCastNames(session.script(), session.doc).castNames, undefined);
    return heard(session);
  };
  assert.deepEqual(older([["c1", "MARLA"], ["a1", "AL"]], voiced("c1", "COP", "Sam")), { MARLA: "Sam x1", AL: "no voice x1" });
  assert.deepEqual(older([["c1", "MARLA"], ["a1", "AL"], ["a2", "COP"]], voiced("c1", "COP", "Sam")), { MARLA: "Sam x1", AL: "no voice x1", COP: "Sam x1" });
  assert.deepEqual(older([["b1", "JO"], ["b2", "BOB"], ["j1", "JO"]], voiced("b1", "BOB", "Sam")), { JO: "Sam x2", BOB: "Sam x1" });
  // Typed over to two names, the first in the script is COP's. BOB, who speaks above both, is not.
  assert.deepEqual(older([["b0", "BOB"], ["c1", "AL"], ["c2", "BOB"]], voiced("c1", "COP", "Sam", "c2")), { BOB: "no voice x2", AL: "Sam x1" });
  // With a voice of their own, each keeps theirs.
  assert.deepEqual(older([["c1", "MARLA"], ["a2", "COP"]], voiced("c1", "COP", "Sam"), voiced("a2", "COP", "Dan")), { MARLA: "Sam x1", COP: "Dan x1" });
  assert.deepEqual(older([["m1", "BOB"], ["b1", "JO"]], voiced("m1", "MARLA", "Moira"), voiced("b1", "BOB", "Fred")), { BOB: "Moira x1", JO: "Fred x1" });
});

test("a Fountain table-read file from an older version does the same, as far as it says whose line is whose", () => {
  // It has no cue IDs, only each character's first.
  const older = (cues: [string, string][], ...characters: ReturnType<typeof voiced>[]) => {
    const session = sessionWith(scenes(cues), "fountain", false), file = { ...sidecarOf(session), cast: { narrator: {}, ignoredAliases: [], characters } };
    const next = sessionWith(parseFountain(writeFountain(session.script())), "fountain", false);
    assert.equal(applySidecar(next, file, matchSidecar(file, next.script(), "fountain")).applied, true);
    return heard(next);
  };
  assert.deepEqual(older([["c1", "MARLA"], ["a1", "AL"], ["c9", "COP"]], voiced("c1", "COP", "Sam")), { MARLA: "Sam x1", AL: "no voice x1", COP: "Sam x1" });
  // b1 and b2 can be BOB's still, though b3 is ANN's.
  assert.deepEqual(older([["k1", "BOB"], ["b1", "BOB"], ["b2", "BOB"], ["b3", "ANN"]], voiced("b1", "BOB", "Sam", "b2", "b3")), { BOB: "Sam x3", ANN: "no voice x1" });
});

test("a .screenplay file from an older version keeps the voice of someone typed over by hand, and of their old name", () => {
  const older = (cues: [string, string][], ...characters: ReturnType<typeof voiced>[]) => {
    const session = sessionWith(scenes(cues), "screenplay", false);
    writeCast(session, { characters });
    const open = (from: DocumentSession) => readSession({ name: "Draft.screenplay", path: "/tmp/Draft.screenplay", data: encodeNative(from.doc) }).session;
    const next = open(session);
    // Opening it is not an edit.
    assert.deepEqual([next.dirty, next.undo.canUndo()], [false, false]);
    assert.equal(withCastNames(next.script(), next.doc).castNames, undefined);
    assert.deepEqual(heard(open(next)), heard(next));
    return heard(next);
  };
  assert.deepEqual(older([["b1", "JO"], ["j1", "JO"], ["b3", "BOB"], ["b4", "BOB"]], voiced("b1", "BOB", "Sam")), { JO: "Sam x2", BOB: "Sam x2" });
  assert.deepEqual(older([["c1", "MARLA"], ["a1", "AL"], ["c9", "COP"]], voiced("c1", "COP", "Sam")), { MARLA: "Sam x1", AL: "no voice x1", COP: "Sam x1" });
  // Nobody has the old name now, so there is nobody to add.
  assert.deepEqual(older([["c1", "MARLA"], ["a1", "AL"]], voiced("c1", "COP", "Sam")), { MARLA: "Sam x1", AL: "no voice x1" });
});

test("a joined character keeps the voice when the main name's only cue was changed outside the app", () => {
  for (const cues of [[["k1", "KIT"], ["a1", "ALI"]], [["a1", "ALI"], ["k1", "KIT"]]] as [string, string][][]) {
    const session = sessionWith(scenes(cues), "fdx", false);
    writeCast(session, { characters: [voiced("k1", "KIT", "Sam")] });
    joinNames(session, "ALI", "KIT");
    const file = parseFdx(writeFdx(withCastNames(session.script(), session.doc)).replace(">KIT<", ">COP<")), sidecar = sidecarOf(session), next = sessionWith(file, "fdx", false);
    keepCastNames(next, file.castNames!);
    assert.equal(applySidecar(next, sidecar, matchSidecar(sidecar, next.script(), "fdx")).applied, true);
    // The cue says it is COP's now, and ALI is the same person as before.
    assert.deepEqual(castForScript(next.script(), readStoredCast(next.doc)).state.cast.map((c) => [c.cueIds, c.voices.system]).sort(), [[["a1"], "Sam"], [["k1"], "Sam"]]);
    assert.deepEqual(Object.values(heard(saveAndReopen(next))), ["Sam x1", "Sam x1"]);
  }
});

test("joining a name to someone whose cues were typed over joins the name they have now", () => {
  let session = sessionWith(scenes([["b1", "BOB"], ["c1", "CY"]], [["v1", "THE VOICE"]]), "fdx", false);
  writeCast(session, { characters: [voiced("b1", "BOB", "Sam")] });
  retype(session, "b1", "ROB");
  joinNames(session, "THE VOICE", "ROB");
  for (let save = 0; save <= 3; save++) {
    if (save) session = saveAndReopen(session);
    assert.deepEqual(heard(session), { ROB: "Sam x2", CY: "no voice x1" }, `save ${save}`);
    assert.deepEqual(withCastNames(session.script(), session.doc).castNames, { "THE VOICE": "ROB" }, `save ${save}`);
  }
});

test("a joined character renamed to someone else's name, one name at a time, reopens with every voice", () => {
  for (const steps of [["COP", "BOB"], ["BOB", "COP"]]) {
    let session = sessionWith(scenes([["b1", "BOB"], ["c1", "COP"]], [["c2", "COP"], ["j1", "JO"]]), "fdx", false);
    writeCast(session, { narrator: { system: "Tom" }, characters: [voiced("c1", "COP", "Sam", "c2"), voiced("j1", "JO", "Moira")] });
    joinNames(session, "BOB", "COP");
    for (const from of steps) rename(session, from, "Jo");
    for (let save = 0; save <= 3; save++) {
      if (save) session = saveAndReopen(session);
      assert.deepEqual([heard(session), readStoredCast(session.doc).narrator], [{ JO: "Moira x4" }, { system: "Tom" }], `${steps[0]} first, save ${save}`);
    }
  }
});

test("co-writers who each gave one character a voice while apart save a table read that opens", () => {
  const base = sessionWith(scenes([["b1", "BOB"], ["j1", "JO"], ["b2", "BOB"]]), "fdx", false);
  // The line A adds above the others gives BOB another ID there. Either ID can sort first.
  for (const top of ["a0", "z0"]) {
    const [a, b] = [1, 2].map(() => new DocumentSession(ScreenplayDoc.fromUpdate(base.doc.encodeState()), { path: "/tmp/Draft.fdx", format: "fdx", name: "Draft" })) as [DocumentSession, DocumentSession];
    a.edit(() => {
      a.doc.insertParagraph(1, { id: top, type: "character", runs: [{ text: "BOB" }] });
      a.doc.insertParagraph(2, { type: "dialogue", runs: [{ text: "First." }] });
    });
    writeCast(a, { narrator: { system: "Tom" }, characters: [voiced(top, "BOB", "Sam", "b1", "b2"), voiced("j1", "JO", "Moira")] });
    writeCast(b, { characters: [voiced("b1", "BOB", "Dan", "b2")] });
    a.doc.applyUpdate(b.doc.encodeState(), "net");
    const opened = saveAndReopen(a);
    assert.deepEqual([heard(opened), readStoredCast(opened.doc).narrator], [{ BOB: "Sam x3", JO: "Moira x1" }, { system: "Tom" }], top);
  }
});

test("two characters answered as different people are not asked about again after a join changes who keeps the row", () => {
  const session = sessionWith(scenes([["b1", "BOB"], ["b2", "BOB SMITH"], ["v1", "THE VOICE"]]), "fdx", false);
  writeCast(session, { characters: [voiced("b1", "BOB", "Sam")] });
  const [question] = nameQuestions(session.doc, session.script());
  assert.deepEqual([question!.name, question!.into, question!.characterId], ["BOB SMITH", "BOB", "b1"]);
  keepApart(session, question!);
  writeCast(session, { characters: [{ id: "v1", name: "BOB", aliases: ["THE VOICE"], cueIds: ["v1"], locked: false, voices: {} }] });
  mergeStoredCharacters(session, "b1", "v1");
  assert.deepEqual(heard(session), { BOB: "Sam x2", "BOB SMITH": "no voice x1" });
  assert.deepEqual(nameQuestions(session.doc, session.script()), []);
});

test("a table-read file that cannot be attached says so, and saves leave it alone", async () => {
  const asked: { message: string; detail: string }[] = [], written: unknown[] = [];
  const session = sessionWith(scenes([["b1", "BOB"], ["c1", "CY"]]), "fdx", false);
  writeCast(session, { characters: [voiced("b1", "BOB", "Sam")] });
  // Two rows for one character, as a file edited by hand or one from an older version can have.
  const file = sidecarOf(session);
  file.cast.characters.push({ id: "x9", name: "BOB", aliases: [], cueIds: [], locked: false, voices: { system: "Tom" } });
  const had = Object.getOwnPropertyDescriptor(globalThis, "window"), store = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { desktop: { invoke: async (channel: string, ...args: unknown[]) => {
    if (channel === "shell:message-box") { asked.push(args[0] as typeof asked[number]); return { response: 0 }; }
    if (channel === TABLE_READ.readSidecar) return JSON.stringify(file);
    if (channel === TABLE_READ.writeSidecar) written.push(args);
    return null;
  } }, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }) } });
  const kept = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value) } });
  try {
    const { restoreTableReadForOpen, setSidecarMode, writeTableReadSidecar } = await import("../src/renderer/features/table-read/sidecar-files.ts");
    const opened = sessionWith(parseFdx(writeFdx(session.script())), "fdx", false);
    setSidecarMode(opened.path!, "sidecar");
    assert.equal(await restoreTableReadForOpen(opened), "mismatch");
    assert.match(`${asked[0]!.message} ${asked[0]!.detail}`, /could not be attached\. BOB and BOB are both attached to BOB\. .*neither file was changed/);
    assert.deepEqual(readStoredCast(opened.doc).characters, []);
    writeCast(opened, { characters: [voiced("c1", "CY", "Dan")] });
    assert.equal(await writeTableReadSidecar(opened), false);
    assert.deepEqual(written, []);
    // The same table read in a bundle is refused the same way, and is not reported as attached.
    const { importBundle } = await import("../src/renderer/features/table-read/bundle-files.ts");
    assert.equal(await importBundle(opened, createBundle({ sidecar: file, references: [], rendered: [] })), "mismatch");
    assert.match(`${asked[1]!.message} ${asked[1]!.detail}`, /bundle could not be attached\. BOB and BOB are both attached to BOB\. Nothing was attached/);
    assert.deepEqual(readStoredCast(opened.doc).characters.map((c) => c.name), ["CY"]);
  } finally {
    for (const [name, was] of [["window", had], ["localStorage", store]] as const) if (was) Object.defineProperty(globalThis, name, was); else delete (globalThis as Record<string, unknown>)[name];
  }
});

test("a script with only an old-named sidecar still restores it, and the new name wins when both exist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "table-read-legacy-"));
  try {
    const scriptPath = join(dir, "Draft.fdx");
    assert.equal(SIDECAR_SUFFIX, ".coldopen-read.json");
    assert.equal(LEGACY_SIDECAR_SUFFIX, ".inklot-read.json");
    assert.equal(await readSidecar(scriptPath), null);

    const sidecar = sidecarOf(sessionWith());
    await writeFile(scriptPath + LEGACY_SIDECAR_SUFFIX, JSON.stringify(sidecar));
    const old = parseSidecar(JSON.parse((await readSidecar(scriptPath))!));
    assert.deepEqual(old.cast, sidecar.cast);
    assert.equal(old.projectId, PROJECT);

    await writeFile(scriptPath + SIDECAR_SUFFIX, JSON.stringify({ ...sidecar, projectId: "22222222-2222-4222-8222-222222222222" }));
    assert.equal(parseSidecar(JSON.parse((await readSidecar(scriptPath))!)).projectId, "22222222-2222-4222-8222-222222222222");

    // New writes use the new name and retire the old file, so deleting the new one can't bring stale data back.
    await rm(scriptPath + SIDECAR_SUFFIX);
    await writeSidecar(scriptPath, JSON.stringify({ ...sidecar, projectId: "33333333-3333-4333-8333-333333333333" }));
    assert.deepEqual(await readdir(dir), ["Draft.fdx" + SIDECAR_SUFFIX]);
    await rm(scriptPath + SIDECAR_SUFFIX);
    assert.equal(await readSidecar(scriptPath), null);

    // Neither sidecar name is itself a script.
    assert.equal(isScriptPath(scriptPath + LEGACY_SIDECAR_SUFFIX), false);
    assert.equal(isScriptPath(scriptPath + SIDECAR_SUFFIX), false);
    assert.equal(sidecarPathFor(scriptPath), scriptPath + SIDECAR_SUFFIX);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a bundle exports as .coldopenread and imports from that or the old .inklotread name", () => {
  assert.equal(BUNDLE_EXTENSION, "coldopenread");
  assert.deepEqual(BUNDLE_IMPORT_EXTENSIONS, ["coldopenread", LEGACY_BUNDLE_EXTENSION]);
  assert.equal(LEGACY_BUNDLE_EXTENSION, "inklotread");
  // The bytes of a bundle exported before the rename carry the old format string and no extension of their own.
  const sidecar = sidecarOf(sessionWith());
  const oldBytes = JSON.stringify({ format: "inklot.read-bundle", version: 1, project: sidecar, references: [], rendered: [] });
  assert.deepEqual(parseBundle(oldBytes).project.cast, sidecar.cast);
  assert.deepEqual(parseBundle(JSON.stringify(createBundle({ sidecar, references: [] }))).project.cast, sidecar.cast);
});

test("a Fountain sidecar carries names and fingerprints but no paragraph IDs", async () => {
  const session = sessionWith(SCRIPT, "fountain");
  const sidecar = sidecarOf(session);
  assert.equal(sidecar.source.format, "fountain");
  assert(sidecar.source.characters.every((row) => row.cueIds.length === 0));
  assert(sidecar.source.characters.every((row) => row.fingerprint.length > 0));
});

test("a sidecar read refuses a link and a write replaces it instead of writing through it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "table-read-link-"));
  try {
    const scriptPath = join(dir, "Draft.fdx");
    const outside = join(dir, "outside.json");
    await writeFile(outside, "{\"untouched\":true}");
    await symlink(outside, scriptPath + SIDECAR_SUFFIX);
    await assert.rejects(() => readSidecar(scriptPath), /link/i);
    await writeSidecar(scriptPath, "{\"fresh\":true}");
    assert.equal(await readFile(outside, "utf8"), "{\"untouched\":true}");
    assert.equal(await readFile(scriptPath + SIDECAR_SUFFIX, "utf8"), "{\"fresh\":true}");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- matching ----------

test("an unchanged FDX matches exactly, including after a Final Draft round trip", () => {
  const sidecar = sidecarOf(sessionWith());
  const reopened = new DocumentSession(ScreenplayDoc.fromScript(parseFdx(writeFdx(SCRIPT))), { format: "fdx" });
  const match = matchSidecar(sidecar, reopened.script(), "fdx");
  assert.equal(match.kind, "exact");
  assert.equal(match.pairs.length, 2);
  assert(match.pairs.every((pair) => pair.strength === "exact" && pair.strong));
});

test("a Fountain reimport gets fresh paragraph IDs and still matches by names and fingerprints", () => {
  const sidecar = sidecarOf(sessionWith(SCRIPT, "fountain"));
  const reparsed = parseFountain(writeFountain(SCRIPT));
  const reopened = new DocumentSession(ScreenplayDoc.fromScript(reparsed), { format: "fountain" });
  assert.notEqual(reparsed.paragraphs[1]!.id, "m1");
  const match = matchSidecar(sidecar, reopened.script(), "fountain");
  assert.equal(match.kind, "exact");
});

test("a changed line is partial, and an unresolved character is not attached", () => {
  const sidecar = sidecarOf(sessionWith());
  const changed: Script = { ...SCRIPT, paragraphs: SCRIPT.paragraphs.map((paragraph) =>
    paragraph.id === "ed" ? { ...paragraph, runs: [{ text: "We closed it already." }] } : paragraph) };
  const match = matchSidecar(sidecar, changed, "fdx");
  assert.equal(match.kind, "partial");
  assert.equal(match.pairs.find((pair) => pair.storedId === "m1")!.strength, "exact");
  const eli = match.pairs.find((pair) => pair.storedId === "e1")!;
  assert.equal(eli.currentId, "e1");
  assert.equal(eli.strength, "changed");
  assert.equal(eli.strong, true);
});

test("a rename keeps the character through its cue paragraph and offers a reviewed mapping", () => {
  const sidecar = sidecarOf(sessionWith());
  const renamed: Script = { ...SCRIPT, paragraphs: SCRIPT.paragraphs.map((paragraph) =>
    paragraph.id === "e1" ? { ...paragraph, runs: [{ text: "ELEANOR" }] } : paragraph) };
  const match = matchSidecar(sidecar, renamed, "fdx");
  assert.equal(match.kind, "partial");
  const pair = match.pairs.find((row) => row.storedId === "e1")!;
  assert.equal(pair.currentId, "e1");
  assert.equal(pair.currentName, "ELEANOR");

  const target = sessionWith(renamed, "fdx", false);
  applySidecar(target, sidecar, match, new Set(["e1"]));
  const stored = readStoredCast(target.doc);
  assert.deepEqual(stored.characters.map((row) => row.id), ["e1"]);
  assert.equal(stored.characters[0]!.name, "ELEANOR");
  assert(stored.characters[0]!.aliases.includes("ELI"));
  assert.equal(stored.narrator.system, "Daniel");
});

test("a Fountain rename with unchanged dialogue is inferred, not silently exact", () => {
  const sidecar = sidecarOf(sessionWith(SCRIPT, "fountain"));
  const renamed = parseFountain(writeFountain({ ...SCRIPT, paragraphs: SCRIPT.paragraphs.map((paragraph) =>
    paragraph.id === "m1" ? { ...paragraph, runs: [{ text: "MARA" }] } : paragraph) }));
  const match = matchSidecar(sidecar, ScreenplayDoc.fromScript(renamed).toScript(), "fountain");
  assert.equal(match.kind, "partial");
  const maya = match.pairs.find((pair) => pair.storedName === "MAYA")!;
  assert.equal(maya.strength, "inferred");
  assert.equal(maya.currentName, "MARA");
});

test("a different script never matches, even when the file name is the same", () => {
  const sidecar = sidecarOf(sessionWith());
  const match = matchSidecar(sidecar, OTHER, "fdx");
  assert.equal(match.kind, "mismatch");
  assert(match.pairs.every((pair) => pair.currentId === null));
});

// ---------- applying a reviewed mapping ----------

test("two stored characters mapped to one destination are rejected before anything is written", () => {
  const sidecar = sidecarOf(sessionWith());
  const match = matchSidecar(sidecar, SCRIPT, "fdx");
  const target = sessionWith(SCRIPT, "fdx", false);
  const doubled = reviewedMatch(match, { m1: "m1", e1: "m1" });
  assert(duplicateDestination(doubled), "the review reports the clash");
  const result = applySidecar(target, sidecar, doubled);
  assert.equal(result.applied, false);
  assert.match(result.reason ?? "", /MAYA|ELI/);
  assert.deepEqual(readStoredCast(target.doc).characters, []);
  assert.equal(target.doc.meta.get(PRONUNCIATION_KEY), undefined);
});

test("only confirmed mappings are written, while narrator, pronunciations and notes follow the project", () => {
  const sidecar = sidecarOf(sessionWith());
  const changed: Script = { ...SCRIPT, paragraphs: SCRIPT.paragraphs.map((paragraph) =>
    paragraph.id === "ed" ? { ...paragraph, runs: [{ text: "We closed it already." }] } : paragraph) };
  const match = matchSidecar(sidecar, changed, "fdx");
  const target = sessionWith(changed, "fdx", false);
  const result = applySidecar(target, sidecar, match, new Set(["m1"]));
  assert.equal(result.applied, true);
  assert.equal(result.characters, 1);
  assert.equal(result.pronunciations, 1);
  assert.equal(result.notes, 1);
  const stored = readStoredCast(target.doc);
  assert.deepEqual(stored.characters.map((row) => row.id), ["m1"]);
  assert.equal(stored.characters[0]!.voices.system, "Samantha");
  assert.equal(stored.narrator.system, "Daniel");
  assert.deepEqual(target.doc.meta.get(PRONUNCIATION_KEY), [{ from: "Maya", to: "May-ah" }]);
  assert.equal(records(target.doc, "note").length, 1);
});

test("imported reference voice IDs follow the cast, and a locked choice stays locked", () => {
  const sidecar = sidecarOf(sessionWith());
  const target = sessionWith(SCRIPT, "fdx", false);
  const match = matchSidecar(sidecar, SCRIPT, "fdx");
  applySidecar(target, sidecar, match, undefined, { "voice-eli": "local-voice-eli" });
  const eli = readStoredCast(target.doc).characters.find((row) => row.id === "e1")!;
  assert.equal(eli.voices.qwen, "local-voice-eli");
  assert.equal(eli.locked, false);
  assert.equal(readStoredCast(target.doc).characters.find((row) => row.id === "m1")!.locked, true);
});

test("a sidecar whose cast row IDs drifted from its source rows still attaches by name", () => {
  const sidecar = sidecarOf(sessionWith());
  const drifted: TableReadSidecar = {
    ...sidecar,
    cast: { ...sidecar.cast, characters: sidecar.cast.characters.map((row, index) => ({ ...row, id: `legacy-${index}` })) },
  };
  const target = sessionWith(SCRIPT, "fdx", false);
  const match = matchSidecar(drifted, SCRIPT, "fdx");
  const result = applySidecar(target, drifted, match);
  assert.equal(result.characters, 2);
  assert.deepEqual(readStoredCast(target.doc).characters.map((row) => row.id).sort(), ["e1", "m1"]);
});

test("an existing locked row keeps its voice and lock through an import", () => {
  const sidecar = sidecarOf(sessionWith());
  const target = sessionWith(SCRIPT, "fdx", false);
  writeCast(target, { characters: [{ id: "m1", name: "MAYA", aliases: [], locked: true, voices: { system: "Alex" } }] });
  const match = matchSidecar(sidecar, SCRIPT, "fdx");
  applySidecar(target, sidecar, match);
  const maya = readStoredCast(target.doc).characters.find((row) => row.id === "m1")!;
  assert.equal(maya.voices.system, "Alex");
  assert.equal(maya.locked, true);
});

test("a read-only session refuses every table-read write", () => {
  const sidecar = sidecarOf(sessionWith());
  const target = sessionWith(SCRIPT, "fdx", false);
  target.setReadOnly(true);
  const before = JSON.stringify(target.doc.meta.toJSON());
  const match = matchSidecar(sidecar, SCRIPT, "fdx");
  const result = applySidecar(target, sidecar, match);
  assert.equal(result.applied, false);
  assert.match(result.reason ?? "", /read-only/);
  assert.equal(JSON.stringify(target.doc.meta.toJSON()), before);
});

test("a listening note follows a surviving paragraph ID, and a Fountain note follows a unique quote", () => {
  const sidecar = sidecarOf(sessionWith());
  const note = sidecar.notes[0]!;
  const direct = sessionWith(SCRIPT, "fdx", false);
  assert.deepEqual(noteAnchorIn(direct.doc, note), { paragraphId: "md", from: 0, to: 8 });
  const reparsed = parseFountain(writeFountain(SCRIPT));
  const fountain = new DocumentSession(ScreenplayDoc.fromScript(reparsed), { format: "fountain" });
  const anchored = noteAnchorIn(fountain.doc, note);
  assert.equal(anchored?.paragraphId, reparsed.paragraphs[2]!.id);
  assert.equal(anchored?.from, 0);
});

test("sidecar parsing refuses unknown fields, invented pronunciations and oversized casts", () => {
  const sidecar = sidecarOf(sessionWith());
  assert.throws(() => parseSidecar({ ...sidecar, extra: true }), /Unknown field/);
  assert.throws(() => parseSidecar({ ...sidecar, pronunciations: [{ from: "Maya", to: "" }] }), /pronunciation/);
  assert.throws(() => parseSidecar({ ...sidecar, cast: { ...sidecar.cast, characters: [{ id: "x" }] } }), /Invalid/);
  assert.throws(() => parseSidecar({ ...sidecar, version: 2 }), /newer version/);
});

test("table-read data is detected from cast, pronunciations or listening notes", () => {
  assert.equal(hasTableReadData(sessionWith(SCRIPT, "fdx", false).doc), false);
  assert.equal(hasTableReadData(sessionWith().doc), true);
  const onlyRules = sessionWith(SCRIPT, "fdx", false);
  onlyRules.edit(() => onlyRules.doc.meta.set(PRONUNCIATION_KEY, [{ from: "Maya", to: "May-ah" }]));
  assert.equal(hasTableReadData(onlyRules.doc), true);
});

test("source manifests stay bounded and keep Fountain cue IDs empty", () => {
  const manifest = buildSourceManifest(SCRIPT, "fountain");
  assert.equal(manifest.characters.length, 2);
  assert(manifest.characters.every((row) => row.cueCount === 1 && row.lineCount === 1 && !row.cueIds.length));
  assert.notEqual(manifest.characters[0]!.fingerprint, manifest.characters[1]!.fingerprint);
});

// ---------- bundle ----------

const SHAREABLE = {
  id: "bank-mara", engine: "qwen" as const, label: "Mara",
  transcript: "A short line for the reference.", description: "Low, dry.",
  tags: ["starter", "adult"], provenance: "Inklot starter-bank recipe v1. Synthetic VoiceDesign reference.",
  generatorVersion: "helper-1", modelChecksum: "a".repeat(64),
  audioChecksum: "b".repeat(64), audio: wav().toString("base64"), shareable: true as const,
};

test("a bundle carries the project and shareable reference audio, and no paths or secrets", () => {
  const sidecar = sidecarOf(sessionWith());
  const local = { ...SHAREABLE, provenance: "Created from /Users/writer/voice.wav; starter-bank reference." };
  const bundle = createBundle({
    sidecar, references: [local],
    rendered: [{ name: "Draft table read.wav", mime: "audio/wav", audio: wav().toString("base64") }],
  });
  const json = JSON.stringify(bundle);
  assert.equal(json.includes("/Users/"), false);
  assert.equal(json.includes("voice-references"), false);
  assert.equal(json.includes("SAMPLE_KEY"), false);
  assert.equal(Object.keys(bundle).includes("path"), false);
  assert.equal(bundle.references[0]!.provenance.includes("[local path]"), true);
  const parsed = parseBundle(json);
  assert.deepEqual(parsed.project.cast, bundle.project.cast);
  assert.equal(parsed.references[0]!.id, "bank-mara");
  assert.equal(decodedBytes(parsed.rendered[0]!.audio), 48);
});

test("a non-shareable reference is refused by the builder and by an imported bundle", () => {
  const sidecar = sidecarOf(sessionWith());
  assert.throws(() => createBundle({ sidecar, references: [{ ...SHAREABLE, shareable: false } as never] }), /provenance/);
  const forged = { format: "inklot.read-bundle", version: 1, project: sidecar,
    references: [{ ...SHAREABLE, shareable: false }], rendered: [] };
  assert.throws(() => parseBundle(JSON.stringify(forged)), /may not be shared/);
});

test("a bundle refuses path traversal in audio names and zip or gzip pretending to be audio", () => {
  const sidecar = sidecarOf(sessionWith());
  const base = { format: "inklot.read-bundle", version: 1, project: sidecar, references: [], rendered: [] };
  for (const name of ["../../etc/passwd.wav", "/tmp/evil.wav", "..\\evil.wav", "C:\\evil.wav", ".hidden.wav"]) {
    assert.throws(() => parseBundle(JSON.stringify({ ...base,
      rendered: [{ name, mime: "audio/wav", audio: "UklGRg==" }] })), /audio name/);
  }
  for (const audio of ["UEsDBBQAAAA=", "H4sIAAAAAA==", "AAAA"]) {
    assert.throws(() => parseBundle(JSON.stringify({ ...base,
      rendered: [{ name: "read.wav", mime: "audio/wav", audio }] })), /WAV/);
  }
});

test("an entry larger than its cap and a total over the budget are refused before decoding", () => {
  const huge = "UklGR" + "A".repeat(22_369_619);
  const sidecar = sidecarOf(sessionWith());
  assert.throws(() => createBundle({ sidecar, references: [{ ...SHAREABLE, audio: huge }] }), /size limit/);
  assert.throws(() => assertAssetBudget([MAX_REFERENCE_BYTES, MAX_REFERENCE_BYTES, MAX_REFERENCE_BYTES + 1]), /exceeds the size limit/);
  assert.throws(() => assertAssetBudget(Array.from({ length: 33 }, () => 0)), /too many/);
  assert.equal(decodedBytes(huge) > MAX_REFERENCE_BYTES, true);
});

test("a bundle with an unknown field is refused rather than partially imported", () => {
  const bundle = createBundle({ sidecar: sidecarOf(sessionWith()) });
  assert.throws(() => parseBundle(JSON.stringify({ ...bundle, cast: {} })), /Unknown field/);
  assert.throws(() => parseBundle(JSON.stringify({ ...bundle, nested: { path: "/Users/someone/script" } })), /Unknown field/);
  assert.throws(() => parseBundle(new Uint8Array(70 * 1024 * 1024)), /too large/);
});

// ---------- reference voices ----------

test("provenance decides whether a reference voice may travel", () => {
  assert.equal(isShareableProvenance("Inklot starter-bank recipe v1. Synthetic VoiceDesign reference."), true);
  assert.equal(isShareableProvenance("Cold Open starter-bank recipe v1. Synthetic VoiceDesign reference."), true);
  assert.equal(isShareableProvenance("VoiceDesign reference created in Inklot from the starter bank."), true);
  assert.equal(isShareableProvenance("A private recording of a friend. Do not share."), false);
  assert.equal(isShareableProvenance("Inklot starter-bank reference, non-shareable."), false);
  assert.equal(isShareableProvenance("Local clone of an actor's film dialogue."), false);
});

test("only shareable references leave the bank, and importing one keeps its designed identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "table-read-bank-"));
  try {
    const bank = new ReferenceBank(root);
    const audio = wav();
    await bank.save({
      id: "bank-mara", label: "Mara", transcript: "A short line.", description: "Low, dry.",
      tags: ["starter"], provenance: "Inklot starter-bank recipe v1. Synthetic VoiceDesign reference.",
      generatorVersion: "helper-1", modelChecksum: "a".repeat(64),
    }, audio);
    await bank.save({
      id: "private-voice", label: "Private", transcript: "A short line.", description: "Private.",
      tags: [], provenance: "A private recording; do not share.", generatorVersion: "helper-1",
      modelChecksum: "c".repeat(64),
    }, audio);
    const shared = await shareableReferences(bank, ["bank-mara", "private-voice"]);
    assert.deepEqual(shared.map((row) => row.id), ["bank-mara"]);
    assert.equal(shared[0]!.audio.startsWith("UklGR"), true);
    assert.equal("audioPath" in shared[0]!, false);

    const saved = await importReferences(bank, [{ ...shared[0]!, audioBytes: audio }]);
    assert.deepEqual(saved, [{ oldId: "bank-mara", newId: "bank-mara" }]);
    const again = await importReferences(bank, [{ ...shared[0]!, audioBytes: audio }]);
    assert.deepEqual(again, [{ oldId: "bank-mara", newId: "bank-mara" }]);
    assert.equal((await bank.get("bank-mara")).reference.label, "Mara");
    await assert.rejects(() => importReferences(bank, [{
      ...shared[0]!, id: "other-voice", provenance: "Private recording; do not share.", audioBytes: audio,
    }]), /can't be shared/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("an externally changed action keeps its detached listening note through sidecar saves", async () => {
  const action = { id: "action", type: "action" as const, runs: [{ text: "The door opens." }] };
  const original = { ...SCRIPT, paragraphs: [action, ...SCRIPT.paragraphs] };
  const source = sessionWith(original, "fdx", false);
  source.edit(() => putRecord(source.doc, createRecord("note", "Try a beat", "Pause here.", {
    anchor: anchorAt(source.doc, { paragraphId: "action", offset: 0 }, { paragraphId: "action", offset: 15 }),
    ...({ readSession: { id: "read", revision: "revision" } } as object),
  })));
  const sidecar = sidecarOf(source);
  const changed = { ...original, paragraphs: original.paragraphs.map((p) =>
    p.id === "action" ? { ...p, runs: [{ text: "She leaves." }] } : p) };
  const target = sessionWith(changed, "fdx", false);
  const result = applySidecar(target, sidecar, matchSidecar(sidecar, changed, "fdx"));
  assert.equal(result.notes, 1);
  assert.equal(result.detachedNotes, 1);
  const note = records(target.doc, "note")[0]!;
  assert.equal(note.text, "Pause here.");
  assert.equal(resolveAnchor(target.doc, note.anchor), null);
  const root = await mkdtemp(join(tmpdir(), "detached-note-"));
  try {
    const path = join(root, "Draft.fdx");
    await writeSidecar(path, JSON.stringify(sidecarOf(target)));
    const saved = parseSidecar(JSON.parse((await readSidecar(path))!));
    assert.deepEqual(saved.notes[0]!.anchor, sidecar.notes[0]!.anchor);
    const reopened = sessionWith(changed, "fdx", false);
    applySidecar(reopened, saved, matchSidecar(saved, changed, "fdx"));
    assert.equal(records(reopened.doc, "note")[0]!.text, "Pause here.");
    target.edit(() => putRecord(target.doc, { ...note,
      anchor: anchorAt(target.doc, { paragraphId: "md", offset: 0 }) }));
    assert.equal(sidecarOf(target).notes.length, 1, "reattached notes, including empty quotes, still save");
    assert.equal(sidecarOf(target).notes[0]!.anchor.paragraphId, "md");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reference collision remapping follows both narrator and character voices", () => {
  const sidecar = sidecarOf(sessionWith());
  sidecar.cast.narrator.qwen = "voice-eli";
  const target = sessionWith(SCRIPT, "fdx", false);
  applySidecar(target, sidecar, matchSidecar(sidecar, SCRIPT, "fdx"), undefined,
    { "voice-eli": "imported-voice-eli" });
  const stored = readStoredCast(target.doc);
  assert.equal(stored.narrator.qwen, "imported-voice-eli");
  assert.equal(stored.characters.find((c) => c.id === "e1")!.voices.qwen, "imported-voice-eli");
});
