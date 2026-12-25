// What the save and export warning names must be what a round trip really drops, per format, and nothing else.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  addStructurePoint, applyTag, changeScriptNote, documentTemplate, lockPages, newRevisionSet, paginate, printedTagPlacements, revisedRanges, sceneColor,
  scriptNotes, setSceneColor, setSilentCast, setSceneNumbersLocked, sceneNumbersLocked, pageLocks, templateScript, updateRevisionState, type Script,
} from "@screenplay/engine";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { fdxText, fountainText, readSession } from "../src/renderer/features/file/formats.ts";
import { exchangeLosses, exchangeQuestion, type ExchangeFormat } from "../src/renderer/features/file/preflight.ts";
import { joinNames, otherNames, separateName } from "../src/renderer/features/characters/names.ts";
import { hasTableReadData } from "../src/renderer/features/table-read/sidecar.ts";
import { createRecord, putRecord } from "../src/renderer/features/rewrite/records.ts";
import { ignoreAlias, writeCast } from "../src/renderer/features/table-read/cast-store.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";

const sample = new URL("../../../docs/guide/sample/Night-Ferry-tagged.fdx", import.meta.url);
const encoder = new TextEncoder();
const open = (name: string, text: string) => readSession({ name, path: `/tmp/${name}`, data: encoder.encode(text) }).session;
const reopen = (s: DocumentSession, format: ExchangeFormat) => format === "fdx" ? open("Copy.fdx", fdxText(s).xml) : open("Copy.fountain", fountainText(s.script()));
const texts = (s: DocumentSession, format: ExchangeFormat) => exchangeLosses(s.doc, format).map((loss) => loss.text);

/** A script with all the production work FDX holds: locks, revisions, tags, notes and scene colors. */
function production(): DocumentSession {
  const script: Script = { titlePage: [], paragraphs: [
    { id: "h1", type: "sceneHeading", sceneNumber: "1", runs: [{ text: "INT. BOATHOUSE - NIGHT" }] },
    { id: "a1", type: "action", runs: [{ text: "June finds a lantern and a rope." }] },
    { id: "h2", type: "sceneHeading", sceneNumber: "2", startsNewPage: true, runs: [{ text: "EXT. PIER - DAWN" }] },
    { id: "a2", type: "action", runs: [{ text: "The boat is gone." }] },
  ] };
  const s = open("Boat.fdx", fdxText(new DocumentSession(readSession({ name: "x.fountain", path: "", data: encoder.encode("INT. A - DAY\n") }).session.doc)).xml);
  s.edit(() => s.doc.load(script));
  s.edit(() => {
    applyTag(s.doc, { paragraphId: "a1", offset: 13 }, { paragraphId: "a1", offset: 20 }, "Props", "Lantern");
    applyTag(s.doc, { paragraphId: "a1", offset: 27 }, { paragraphId: "a1", offset: 31 }, "Props", "Rope");
    setSceneColor(s.doc, "h1", "#E5484D");
    changeScriptNote(s.doc, null, { text: "Check the tide.", author: "June", color: "#FFFF99" }, { from: { paragraphId: "a2", offset: 0 }, to: { paragraphId: "a2", offset: 8 } });
    setSceneNumbersLocked(s.doc, true);
    lockPages(s.doc, paginate(s.doc.toScript()));
  });
  return s;
}
function revise(s: DocumentSession): void {
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(s.doc, (state) => {
    const set = newRevisionSet(state, { date: "12/22/26" });
    return { sets: [...state.sets, set], currentSetId: set.id, tracking: true };
  }));
  assert.ok(texts(s, "fountain").includes("The Blue revision set"));
  s.edit(() => s.doc.insertText("a2", 17, " So is the dog."));
  stop();
}

test("Fountain drops locks, revisions, tags, script notes and colors, and each one is named; Final Draft keeps them all", () => {
  const s = production();
  revise(s);
  assert.deepEqual(texts(s, "fountain"), [
    "2 locked pages", "The scene number lock (numbers stay)", "Blue revision marks", "2 breakdown tags", "1 Final Draft script note", "1 scene color",
  ]);
  assert.deepEqual(texts(s, "fdx"), []);

  const has = (x: DocumentSession) => {
    const { paragraphs } = x.script();
    return {
      locks: pageLocks(x.doc)?.length ?? 0, numberLock: sceneNumbersLocked(x.doc), revised: paragraphs.some((p) => revisedRanges(p).length),
      tags: paragraphs.reduce((n, p) => n + printedTagPlacements(p).length, 0), notes: scriptNotes(x.doc).length,
      colors: paragraphs.filter((p) => sceneColor(p)).length, numbers: paragraphs.map((p) => p.sceneNumber).filter(Boolean),
    };
  };
  const all = { locks: 2, numberLock: true, revised: true, tags: 2, notes: 1, colors: 1, numbers: ["1", "2"] };
  assert.deepEqual(has(s), all);
  assert.deepEqual(has(reopen(s, "fdx")), all);
  assert.deepEqual(has(reopen(s, "fountain")), { locks: 0, numberLock: false, revised: false, tags: 0, notes: 0, colors: 0, numbers: ["1", "2"] });
  // A copy that has already lost them has nothing more to lose.
  assert.deepEqual(texts(reopen(s, "fountain"), "fountain"), []);
});

test("the tagged sample names only its tags", () => {
  const s = open("Night-Ferry-tagged.fdx", readFileSync(sample, "utf8"));
  const lost = texts(s, "fountain");
  assert.equal(lost.length, 1);
  assert.match(lost[0]!, /^\d+ breakdown tags$/);
  assert.deepEqual(texts(s, "fdx"), []);
});

test("Final Draft's list of unused revision colors is not a revision, and a plain script loses nothing", () => {
  const xml = `<FinalDraft DocumentType="Script" Version="5"><Content><Paragraph Type="Scene Heading"><Text>INT. HALL - DAY</Text></Paragraph></Content>
    <Revisions ActiveSet="1" RevisionMode="No"><Revision ID="1" Name="Blue Rev. (12/01/26)" Mark="*"/><Revision ID="2" Name="Pink Rev." Mark="*"/></Revisions></FinalDraft>`;
  assert.deepEqual(texts(open("Plain.fdx", xml), "fountain"), []);
  const marked = open("Marked.fdx", xml.replace("<Text>INT.", '<Text RevisionID="2">INT.'));
  assert.deepEqual(texts(marked, "fountain"), ["Pink revision marks"]);
  const omitted = open("Omit.fountain", "INT. A - DAY #1#\n\nOne.\n\n[[A note.]]\n\n= A synopsis.\n\n# ACT ONE\n");
  assert.deepEqual(texts(omitted, "fountain"), []);
});

test("project records are counted, and Final Draft only loses the ones it has no place for", () => {
  const s = production();
  s.edit(() => {
    const note = createRecord("note", "", "Slower.");
    putRecord(s.doc, note);
    putRecord(s.doc, createRecord("note", "", "Agreed.", { parentId: note.id }));
    putRecord(s.doc, createRecord("beat", "The boat", ""));
    putRecord(s.doc, createRecord("beat", "The dog", ""));
    addStructurePoint(s.doc, { name: "Midpoint", position: 0.5 });
  });
  const own = ["1 note", "1 note reply", "2 beats", "1 structure point"];
  assert.deepEqual(texts(s, "fdx"), own);
  assert.deepEqual(texts(s, "fountain").slice(-4), own);
});

test("sections and Fountain notes are listed for Final Draft but never ask a question on their own", () => {
  const s = open("Act.fountain", "# ACT ONE\n\nINT. A - DAY\n\n= Under the heading.\n\nOne. [[inline]]\n\n[[A note.]]\n\n= Loose.\n");
  const lost = exchangeLosses(s.doc, "fdx");
  assert.deepEqual(lost.map((loss) => loss.text), ["1 outline section", "1 synopsis not under a scene heading", "2 Fountain notes"]);
  assert.ok(lost.every((loss) => loss.minor));
  assert.equal(fdxText(s).warnings.length, 4);
});

test("a template's page layout is named for Fountain", () => {
  const s = DocumentSession.untitled("multiCamera");
  assert.deepEqual(texts(s, "fountain"), ["The Multi-camera sitcom page layout", "8 shots, act breaks or cast list lines that turn into action"]);
  assert.equal(documentTemplate(reopen(s, "fountain").doc), undefined);
  assert.ok(templateScript("multiCamera").fdx);
});

test("a shot turns into action in Fountain, which is listed with other losses but never asks on its own", () => {
  const s = open("Boat.fountain", "INT. BOATHOUSE - NIGHT\n\nCLOSE ON THE LANTERN\n");
  const shot = s.script().paragraphs.at(-1)!.id;
  s.edit(() => s.doc.setType(shot, "shot"));
  assert.deepEqual(exchangeLosses(s.doc, "fountain"), [{ kind: "elements", text: "1 shot, act break or cast list line that turns into action", minor: true }]);
  assert.equal(reopen(s, "fountain").script().paragraphs.at(-1)!.type, "action");
  assert.deepEqual(texts(s, "fdx"), []);
});

test("table-read voices saved in a file next to the script are not lost", () => {
  const s = DocumentSession.untitled();
  s.edit(() => s.doc.meta.set("tableRead.pronunciations.v1", [{ from: "Eir", to: "air" }]));
  assert.deepEqual(texts(s, "fdx"), ["1 pronunciation"]);
  assert.deepEqual(exchangeLosses(s.doc, "fdx", { tableReadKept: true }), []);
});

test("a narrator's voice and the names joined or kept apart in the table read cast are named too", () => {
  const s = DocumentSession.untitled();
  writeCast(s, { narrator: { system: "Alex" } });
  assert.deepEqual(texts(s, "fdx"), ["1 Table Read voice"]);
  writeCast(s, { characters: [{ id: "june", name: "JUNE", aliases: ["YOUNG JUNE"], cueIds: [], locked: false, voices: {} }] });
  assert.deepEqual(texts(s, "fountain"), ["1 Table Read voice", "1 name choice in the Table Read cast"]);
  ignoreAlias(s, "june", "JUNIPER");
  assert.deepEqual(texts(s, "fdx"), ["1 Table Read voice", "2 name choices in the Table Read cast"]);
  assert.deepEqual(exchangeLosses(s.doc, "fdx", { tableReadKept: true }), []);
});

test("joined names go with an FDX file and can still be taken apart; names apart and voices don't", () => {
  const s = open("Dana.fountain", "INT. KITCHEN - DAY\n\nDANA REYES (30s) waits.\n\nBOB\nHello?\n\nDANA\nWell?\n\nTHE VOICE\nMe.\n");
  joinNames(s, "DANA REYES", "DANA");
  joinNames(s, "THE VOICE", "BOB");
  assert.deepEqual(texts(s, "fdx"), []);
  assert.deepEqual(texts(s, "fountain"), ["2 name choices in the Table Read cast"]);

  const copy = reopen(s, "fdx"), names = () => Object.fromEntries(otherNames(copy.doc));
  assert.deepEqual(names(), { "DANA REYES": "DANA", "THE VOICE": "BOB" });
  assert.equal(copy.dirty, false);
  assert.equal(fdxText(copy).xml, fdxText(s).xml);
  // FDX has these, so saving doesn't ask where the table read should live.
  assert.equal(hasTableReadData(copy.doc, "fdx"), false);
  assert.equal(hasTableReadData(copy.doc, "fountain"), true);
  separateName(copy, "THE VOICE");
  assert.deepEqual(names(), { "DANA REYES": "DANA" });
  assert.deepEqual(Object.fromEntries(otherNames(reopen(copy, "fdx").doc)), { "DANA REYES": "DANA" });
});

test("the question offers a Final Draft copy only when it keeps something, and says what it won't keep", () => {
  const tags = { kind: "tags", text: "14 breakdown tags" }, locks = { kind: "page-locks", text: "2 locked pages" }, beats = { kind: "beats", text: "3 beats" };
  const all = exchangeQuestion("Night Ferry", "fountain", "export", [locks, tags], [], false);
  assert.equal(all.message, "Fountain can't hold everything in “Night Ferry”.");
  assert.equal(all.detail, "The exported file will leave out:\n• 2 locked pages\n• 14 breakdown tags\n\nA Final Draft copy keeps all of this.\nA Cold Open copy (.screenplay) keeps everything.");
  assert.deepEqual(all.buttons, ["Export Anyway", "Export Final Draft Copy…", "Save Cold Open Copy…", "Cancel"]);
  assert.deepEqual(all.answers, ["continue", "fdx", "screenplay", "cancel"]);

  const some = exchangeQuestion("Night Ferry", "fountain", "save", [locks, tags, beats], [beats], false);
  assert.match(some.detail, /A Final Draft copy keeps 2 locked pages and 14 breakdown tags, but not 3 beats\./);
  assert.equal(some.buttons[1], "Save Final Draft Copy…");

  // Final Draft would lose the same things, and the open .screenplay file already has them.
  const none = exchangeQuestion("Night Ferry", "fountain", "export", [beats], [beats], true);
  assert.deepEqual(none.answers, ["continue", "cancel"]);
  assert.match(none.detail, /“Night Ferry” itself keeps everything\.$/);
});

test("silent appearances: Fountain drops them all, FDX keeps them with the names said not to be in a scene", () => {
  const s = production();
  s.edit(() => { setSilentCast(s.doc, "h1", "JUNE", true); setSilentCast(s.doc, "h2", "JUNE", false); });
  const kinds = (x: DocumentSession, format: ExchangeFormat) => exchangeLosses(x.doc, format).filter((loss) => loss.kind.endsWith("-cast")).map((loss) => loss.text);
  assert.deepEqual(kinds(s, "fountain"), ["1 silent appearance", "1 name marked as not in a scene"]);
  assert.deepEqual(kinds(s, "fdx"), []);

  const said = (x: DocumentSession) => x.script().paragraphs.flatMap((p) => p.silentCast ? [p.silentCast] : []);
  assert.deepEqual(said(reopen(s, "fountain")), []);
  assert.deepEqual(said(reopen(s, "fdx")), [{ JUNE: true }, { JUNE: false }]);
});
