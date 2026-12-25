// Restore with Whole draft: text that comes back has new character IDs, so everything tied to a place in the text has to
// be tied to the same place again, and Undo has to bring back the places from before.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addStructurePoint, changeScriptNote, lockPages, moveScene, newRevisionSet, pageLocks, paginate, plainText, revisedRanges, ScreenplayDoc, scriptNotes,
  setSceneNumbersLocked, structurePoints, updateRevisionState, type Paragraph, type Run,
} from "@screenplay/engine";

import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { applyDialogueDrafts, dialogueDraft, saveDialogueDraft } from "../src/renderer/features/dialogue-desk/drafts.ts";
import { restoreDraft, restoreScene } from "../src/renderer/features/history/restore.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { anchorAt, createRecord, followUndo, planParagraphSplit, putRecord, records, resolveAnchor, swapAlternative } from "../src/renderer/features/rewrite/records.ts";
import { changes, decide, fragmentText, setTracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

Object.assign(globalThis, { window: { desktop: { invoke: async () => undefined, on: () => () => undefined } } });
const { newDraftFile } = await import("../src/renderer/features/history/versions.ts");

const paragraphs = (): Paragraph[] => [
  { id: "slug", type: "sceneHeading", sceneId: "scene", sceneNumber: "1", runs: [{ text: "INT. DEPOT - NIGHT" }] },
  { id: "a", type: "action", runs: [{ text: "A bus idles. A bus leaves." }] },
  { id: "cue", type: "character", runs: [{ text: "WREN" }] },
  { id: "d", type: "dialogue", runs: [{ text: "That was ours. That was ours." }] },
  { id: "slug2", type: "sceneHeading", sceneId: "scene2", sceneNumber: "2", runs: [{ text: "EXT. ROAD - NIGHT" }] },
  { id: "z", type: "action", runs: [{ text: "Rain." }] },
];
/** A session with the app's watchers, as a window has. */
function open(doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs() })): DocumentSession {
  const session = new DocumentSession(doc);
  trackSession(session);
  watchChanges(session, () => "Jo");
  followUndo(session);
  session.undo.clear();
  return session;
}
const version = (session: DocumentSession) => encodeNative(session.doc);
function restore(session: DocumentSession, data: Uint8Array): void {
  const { doc } = decodeNative(data);
  try { restoreDraft(session, doc); } finally { doc.ydoc.destroy(); }
}
const reopen = (session: DocumentSession) => open(decodeNative(encodeNative(session.doc)).doc);
const words = (session: DocumentSession, id: string) => plainText(session.doc.paragraph(id).runs);
const proposals = (session: DocumentSession) => changes(session.doc).map((c) => [fragmentText(c.removed), c.added, c.range]);

test("tracked changes in a restored draft can still be accepted and rejected", () => {
  const s = open();
  setTracking(s, true);
  s.edit(() => s.doc.insertText("a", 12, " slowly"));
  s.undo.stopCapturing();
  s.edit(() => s.doc.replaceText("d", 24, 28, "mine"));
  s.undo.stopCapturing();
  s.edit(() => s.doc.deleteText("d", 0, 5));
  s.undo.stopCapturing();
  s.edit(() => s.doc.splitParagraph("z", 4));
  const before = proposals(s), kept = version(s), text = s.script().paragraphs;
  assert.equal(before.length, 4);
  assert.ok(before.every(([, , range]) => range));
  decide(s, changes(s.doc), "accept");
  s.edit(() => s.doc.insertText("z", 0, "Heavy "));
  const current = proposals(s), currentText = s.script().paragraphs;
  const steps = s.undo.undoStack.length;

  restore(s, kept);
  assert.deepEqual(s.script().paragraphs, text);
  assert.deepEqual(proposals(s), before, "the same proposals in the same places, and none for the restore itself");
  assert.equal(s.undo.undoStack.length, steps + 1);
  for (const window of [s, reopen(s)]) {
    decide(window, changes(window.doc), "reject");
    assert.deepEqual(window.script().paragraphs, paragraphs());
    window.undo.undo();
    assert.deepEqual(proposals(window), before);
  }

  s.undo.undo();
  assert.deepEqual(s.script().paragraphs, currentText);
  assert.deepEqual(proposals(s), current);
  const later = reopen(s);
  decide(later, changes(later.doc), "reject");
  assert.equal(words(later, "z"), "Rain");
  s.undo.redo();
  assert.deepEqual(proposals(s), before);
  decide(s, changes(s.doc), "accept");
  assert.deepEqual(s.script().paragraphs, text);
});

test("restoring from a changed draft with Track Changes, Revision Mode and locked numbers gives exactly the version", () => {
  const s = open();
  const kept = version(s), text = s.script().paragraphs;
  s.edit(() => {
    setSceneNumbersLocked(s.doc, true);
    updateRevisionState(s.doc, (state) => {
      const set = newRevisionSet(state);
      return { sets: [set], currentSetId: set.id, tracking: true };
    });
  });
  setTracking(s, true);
  s.edit(() => {
    const at = s.doc.paragraphs().length;
    s.doc.insertParagraph(at, { id: "slug3", type: "sceneHeading", sceneNumber: "3", runs: [{ text: "INT. BUS - NIGHT" }] });
    s.doc.insertText("d", 0, "Hey. ");
  });
  const revised = version(s), revisedText = s.script().paragraphs, pending = proposals(s);
  assert.ok(revisedRanges(s.doc.paragraph("d")).length);
  assert.equal(revisedRanges(s.doc.paragraph("a")).length, 0);

  restore(s, kept);
  assert.deepEqual(s.script().paragraphs, text);
  assert.deepEqual(proposals(s), []);
  restore(s, revised);
  assert.deepEqual(s.script().paragraphs, revisedText, "no text is marked revised by the restore");
  assert.deepEqual(proposals(s), pending);
  // The trackers still follow the writer afterwards.
  s.edit(() => s.doc.insertText("a", 0, "Dawn. "));
  assert.deepEqual(revisedRanges(s.doc.paragraph("a")).map((r) => [r.from, r.to]), [[0, 6]]);
  assert.equal(changes(s.doc).length, pending.length + 1);
});

test("a proposal that could not be placed in the version does not turn up somewhere else after a restore", () => {
  const s = open();
  setTracking(s, true);
  s.edit(() => s.doc.deleteText("a", 0, 2));
  s.undo.stopCapturing();
  setTracking(s, false);
  // Everything beside the gap goes, and so does its paragraph.
  s.edit(() => s.doc.deleteParagraph("a"));
  assert.deepEqual(proposals(s), [["A ", "", undefined]]);
  restore(s, version(s));
  assert.deepEqual(proposals(s), [["A ", "", undefined]]);
});

test("notes and bookmarks stay on their own words when the same words appear twice", () => {
  const s = open();
  const note = createRecord("note", "", "Which bus?"), bookmark = createRecord("bookmark", "Here", ""), lost = createRecord("note", "", "Gone");
  s.edit(() => {
    putRecord(s.doc, { ...note, anchor: anchorAt(s.doc, { paragraphId: "a", offset: 13 }, { paragraphId: "a", offset: 18 }) });
    putRecord(s.doc, { ...bookmark, anchor: anchorAt(s.doc, { paragraphId: "d", offset: 15 }) });
    putRecord(s.doc, { ...lost, anchor: anchorAt(s.doc, { paragraphId: "z", offset: 0 }, { paragraphId: "z", offset: 5 }) });
  });
  // The note follows its words into a new paragraph, by an entry of its own beside the record.
  const created = s.edit(() => {
    const follow = planParagraphSplit(s.doc, "a", 13), id = s.doc.splitParagraph("a", 13);
    follow(id);
    return id;
  });
  s.edit(() => { s.doc.insertText(created, 0, "A bus. "); s.doc.insertText("d", 0, "No. "); s.doc.deleteText("z", 0, 5); });
  const places = ({ doc } = s) => Object.fromEntries(records(doc).map((r) => [r.id, resolveAnchor(doc, r.anchor)]));
  const before = places(), kept = version(s);
  assert.deepEqual(before, {
    [note.id]: { paragraphId: created, from: 7, to: 12 }, [bookmark.id]: { paragraphId: "d", from: 19, to: 19 }, [lost.id]: null,
  });
  s.edit(() => { s.doc.insertText(created, 0, "Then. A bus. "); s.doc.insertText("d", 0, "Wait. "); });
  const current = places();
  restore(s, kept);
  assert.deepEqual(places(), before);
  s.undo.undo();
  assert.deepEqual(places(), current);
  assert.deepEqual(places(reopen(s)), current, "also in the saved file, which does not know what Undo brought back");
  s.undo.redo();
  assert.deepEqual(places(), before);
  assert.deepEqual(places(reopen(s)), before);
});

test("alternates and dialogue drafts still belong to their speech after a restore", () => {
  const s = open();
  const take = createRecord("alternative", "", "That one is ours.");
  s.edit(() => putRecord(s.doc, { ...take, anchor: anchorAt(s.doc, { paragraphId: "d", offset: 0 }) }));
  saveDialogueDraft(s, "d", words(s, "d"), "That was mine. That was ours.");
  const kept = version(s);
  s.edit(() => s.doc.deleteText("d", 0, 15));
  saveDialogueDraft(s, "d", words(s, "d"), "Mine.");
  const later = dialogueDraft(s, "d");
  restore(s, kept);
  assert.equal(dialogueDraft(s, "d")?.text, "That was mine. That was ours.");
  applyDialogueDrafts(s, [{ paragraphId: "d" }]);
  assert.equal(words(s, "d"), "That was mine. That was ours.");
  s.edit(() => swapAlternative(s.doc, records(s.doc, "alternative")[0]!));
  assert.equal(words(s, "d"), "That one is ours.");
  s.undo.undo();
  s.undo.undo();
  s.undo.undo();
  assert.deepEqual(dialogueDraft(s, "d"), later);
});

test("locked pages keep the words they start with, and Undo brings back the page starts from before", () => {
  const long = Array.from({ length: 260 }, (_, i) => `Sentence ${i + 1} is here.`).join(" ");
  const s = open(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [...paragraphs(), { id: "long", type: "action", runs: [{ text: long }] }] }));
  s.edit(() => lockPages(s.doc, paginate(s.doc.toScript())));
  const starts = () => pageLocks(s.doc)!.map((lock) => [lock.number, lock.paragraphId, plainText(s.doc.paragraph(lock.paragraphId).runs).slice(lock.offset, lock.offset + 25)]);
  const locked = starts();
  assert.ok(pageLocks(s.doc)!.some((lock) => lock.paragraphId === "long" && lock.offset > 0), "a page starts inside the paragraph");
  s.edit(() => s.doc.insertText("long", 0, "Later that night. "));
  assert.deepEqual(starts(), locked);
  const kept = version(s);
  s.edit(() => s.doc.insertText("long", 0, "Much, much later. "));
  restore(s, kept);
  assert.deepEqual(starts(), locked);
  s.undo.undo();
  assert.deepEqual(starts(), locked);
  assert.deepEqual(pageLocks(reopen(s).doc), pageLocks(s.doc));
});

test("script notes and structure points keep their places through a restore and its Undo", () => {
  const s = open();
  s.edit(() => {
    changeScriptNote(s.doc, null, { text: "Which bus?", author: "M", color: "" }, { from: { paragraphId: "a", offset: 13 }, to: { paragraphId: "a", offset: 18 } });
    changeScriptNote(s.doc, null, { text: "Lost", author: "M", color: "" }, { from: { paragraphId: "z", offset: 0 }, to: { paragraphId: "z", offset: 5 } });
    addStructurePoint(s.doc, { name: "Turn", position: 0.5, sceneId: "scene2" });
  });
  s.edit(() => { s.doc.insertText("a", 0, "A bus. "); s.doc.deleteText("z", 0, 5); });
  const notes = ({ doc } = s) => scriptNotes(doc).map((n) => [n.text, n.state, n.from, n.to]);
  const before = notes(), kept = version(s), points = structurePoints(s.doc);
  assert.deepEqual(before.map((n) => n[1]), ["anchored", "orphan"]);
  s.edit(() => { s.doc.insertText("a", 0, "Again. "); s.doc.insertText("z", 0, "Snow."); });
  const current = notes();
  restore(s, kept);
  assert.deepEqual(notes(), before);
  assert.deepEqual(structurePoints(s.doc), points);
  s.undo.undo();
  assert.deepEqual(notes(), current);
  assert.deepEqual(notes(reopen(s)), current);
  // Also a note that already had no place in the version, and was removed since.
  s.edit(() => changeScriptNote(s.doc, scriptNotes(s.doc).find((n) => n.text === "Lost")!.key, null));
  restore(s, kept);
  assert.deepEqual(notes(), before);
});

/** Two writers of the same script. What each one writes reaches the other one with sync(). */
function pair(list = paragraphs()) {
  const a = open(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: list })), b = open(ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  const sync = () => { for (const [from, to] of [[a, b], [b, a], [a, b]] as const) to.doc.applyUpdate(from.doc.encodeState(), "net"); };
  return { a, b, sync };
}

test("what a co-writer types during a restore, or before its Undo, stays in its line", () => {
  const { a, b, sync } = pair(), kept = version(a);
  a.edit(() => { a.doc.insertText("z", 5, " Hail."); a.doc.deleteParagraph("d"); moveScene(a.doc, "scene2", "scene"); });
  sync();
  b.edit(() => { b.doc.insertText("a", 12, " A dog barks."); b.doc.insertText("z", 4, " and wind"); });
  restore(a, kept);
  assert.deepEqual(a.script().paragraphs, paragraphs());
  sync();
  for (const s of [a, b]) assert.deepEqual(s.script().paragraphs.map((p) => plainText(p.runs)), [
    "INT. DEPOT - NIGHT", "A bus idles. A dog barks. A bus leaves.", "WREN", "That was ours. That was ours.", "EXT. ROAD - NIGHT", "Rain and wind.",
  ]);
  b.edit(() => b.doc.insertText("a", 0, "Dawn. "));
  sync();
  a.undo.undo();
  sync();
  for (const s of [a, b]) assert.deepEqual(s.script().paragraphs.map((p) => plainText(p.runs)), [
    "EXT. ROAD - NIGHT", "Rain and wind. Hail.", "INT. DEPOT - NIGHT", "Dawn. A bus idles. A dog barks. A bus leaves.", "WREN",
  ]);
});

test("restoring a draft after any edits gives exactly the version, and a co-writer's word stays in its line", () => {
  let seed = 11;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const list = (): Paragraph[] => Array.from({ length: 15 }, (_, i): Paragraph => i % 3
    ? { id: `p${i}`, type: "action", runs: [{ text: `Line ${i} of ` }, { text: "the script.", bold: true }] }
    : { id: `p${i}`, type: "sceneHeading", sceneId: `p${i}`, runs: [{ text: `INT. ROOM ${i} - DAY` }] });
  for (let round = 0; round < 40; round++) {
    const { a, b, sync } = pair(list());
    const edit = () => a.edit(() => {
      const all = a.doc.paragraphs(), p = all[1 + random(all.length - 1)]!, scenes = all.filter((each) => each.type === "sceneHeading"), at = random(plainText(p.runs).length + 1);
      [
        () => a.doc.insertText(p.id, at, "new "),
        () => a.doc.deleteText(p.id, at, 1 + random(9)),
        () => a.doc.splitParagraph(p.id, at),
        () => a.doc.deleteParagraph(p.id),
        () => a.doc.setType(p.id, (["action", "dialogue", "sceneHeading"] as const)[random(3)]!),
        () => { if (scenes.length > 1) moveScene(a.doc, scenes[random(scenes.length)]!.sceneId!, scenes[random(scenes.length)]!.sceneId!); },
      ][random(6)]!();
    });
    for (let i = random(4); i > 0; i--) edit();
    const kept = version(a), wanted = a.script().paragraphs;
    for (let i = random(8); i > 0; i--) edit();
    const current = a.script().paragraphs;
    sync();
    const stays = current.filter((p) => wanted.some((each) => each.id === p.id)), line = stays[random(stays.length)];
    if (line) b.edit(() => b.doc.insertText(line.id, 2, "WORD"));
    restore(a, kept);
    assert.deepEqual(a.script().paragraphs, wanted, `round ${round}`);
    sync();
    for (const s of [a, b]) {
      assert.deepEqual(s.doc.validate(), []);
      assert.deepEqual(s.script().paragraphs.filter((p) => plainText(p.runs).includes("WORD")).map((p) => p.id), line ? [line.id] : [], `round ${round}`);
      assert.deepEqual(s.script().paragraphs.map((p) => [p.id, plainText(p.runs).replace("WORD", "")]), wanted.map((p) => [p.id, plainText(p.runs)]), `round ${round}`);
    }
    if (JSON.stringify(current) !== JSON.stringify(wanted)) a.undo.undo();
    sync();
    for (const s of [a, b]) assert.deepEqual(s.script().paragraphs.map((p) => [p.id, plainText(p.runs).replace("WORD", "")]), current.map((p) => [p.id, plainText(p.runs)]), `round ${round}`);
  }
});

test("Open as New Draft keeps the version's own characters, so its tracked changes and notes still work", () => {
  const s = open();
  setTracking(s, true);
  s.edit(() => s.doc.insertText("a", 12, " slowly"));
  const note = createRecord("note", "", "Which bus?");
  s.edit(() => putRecord(s.doc, { ...note, anchor: anchorAt(s.doc, { paragraphId: "a", offset: 20 }, { paragraphId: "a", offset: 25 }) }));
  const draft = open(decodeNative(newDraftFile(version(s), "Second pass")).doc);
  assert.deepEqual(resolveAnchor(draft.doc, records(draft.doc)[0]!.anchor), { paragraphId: "a", from: 20, to: 25 });
  decide(draft, changes(draft.doc), "reject");
  assert.deepEqual(draft.script().paragraphs, paragraphs());
});

/** Two scenes with no scene numbers, so either can be restored alone. */
const plain = (): Paragraph[] => paragraphs().map(({ sceneNumber: _number, ...p }) => p);
const openPlain = (list = plain()) => open(ScreenplayDoc.fromScript({ titlePage: [], paragraphs: list }));
function restoreOne(session: DocumentSession, data: Uint8Array): void {
  const { doc } = decodeNative(data);
  try { restoreScene(session, doc, "scene"); } finally { doc.ydoc.destroy(); }
}

test("restoring one scene keeps notes, bookmarks, script notes and page starts on the words that stay", () => {
  const s = openPlain(), kept = version(s);
  const note = createRecord("note", "", "Which bus?"), bookmark = createRecord("bookmark", "Here", "");
  s.edit(() => {
    s.doc.insertText("a", 0, "Dawn. ");
    s.doc.insertText("d", 0, "Hey. ");
    putRecord(s.doc, { ...note, anchor: anchorAt(s.doc, { paragraphId: "a", offset: 19 }, { paragraphId: "a", offset: 24 }) });
    putRecord(s.doc, { ...bookmark, anchor: anchorAt(s.doc, { paragraphId: "d", offset: 20 }) });
    changeScriptNote(s.doc, null, { text: "Whose?", author: "M", color: "" }, { from: { paragraphId: "d", offset: 20 }, to: { paragraphId: "d", offset: 24 } });
    lockPages(s.doc, { ...paginate(s.doc.toScript()), pages: [{ number: "1", lines: [{ paragraphId: "a", from: 19, to: 24, runs: [], generated: false }] }] } as never);
  });
  const places = ({ doc } = s) => [
    ...[note, bookmark].map((r) => resolveAnchor(doc, records(doc).find((each) => each.id === r.id)!.anchor)),
    scriptNotes(doc)[0]!.from, scriptNotes(doc)[0]!.to, pageLocks(doc)![0]!.paragraphId, pageLocks(doc)![0]!.offset,
  ];
  const before = places(), text = s.script().paragraphs, steps = s.undo.undoStack.length;
  restoreOne(s, kept);
  assert.deepEqual(s.script().paragraphs, plain());
  assert.equal(s.undo.undoStack.length, steps + 1);
  const after = [
    { paragraphId: "a", from: 13, to: 18 }, { paragraphId: "d", from: 15, to: 15 }, { paragraphId: "d", offset: 15 }, { paragraphId: "d", offset: 19 }, "a", 13,
  ];
  assert.deepEqual(places(), after);
  assert.deepEqual(places(reopen(s)), after);
  s.undo.undo();
  assert.deepEqual(s.script().paragraphs, text);
  assert.deepEqual(places(), before);
});

test("a script note stored in a paragraph keeps its place, or gets it back, when its scene is restored", () => {
  const node = { name: "ScriptNote", attrs: [["Id", "1"]] as [string, string][], children: [{ name: "Text", attrs: [], children: ["Which bus?"] }] };
  for (const removed of [false, true]) {
    const s = openPlain(plain().map((p) => p.id === "a" ? { ...p, fdx: { before: [node] } } : p)), kept = version(s);
    s.edit(() => s.doc.insertText("a", 0, "Dawn. "));
    if (removed) s.edit(() => changeScriptNote(s.doc, scriptNotes(s.doc)[0]!.key, null));
    restoreOne(s, kept);
    assert.deepEqual(scriptNotes(s.doc).map((n) => [n.text, n.state, n.from]), [["Which bus?", "anchored", { paragraphId: "a", offset: 0 }]]);
  }
});

test("with Track Changes off, restoring one scene leaves the tracked changes on the words that stay", () => {
  const s = openPlain();
  setTracking(s, true);
  s.edit(() => s.doc.insertText("a", 12, " slowly"));
  s.undo.stopCapturing();
  s.edit(() => s.doc.deleteText("d", 0, 15));
  s.undo.stopCapturing();
  setTracking(s, false);
  const before = proposals(s), kept = version(s);
  s.edit(() => { s.doc.insertText("a", s.doc.paragraph("a").runs[0]!.text.length, " Gone."); s.doc.insertText("cue", 4, " (V.O.)"); });
  restoreOne(s, kept);
  assert.deepEqual(proposals(s), before);
  const again = reopen(s);
  decide(again, changes(again.doc), "reject");
  assert.deepEqual(again.script().paragraphs, plain());
});

test("with Track Changes on, restoring one scene records only what differs, as the writer's edit", () => {
  const s = openPlain(), kept = version(s);
  s.edit(() => {
    s.doc.replaceText("a", 2, 5, "tram");
    s.doc.insertParagraph(4, { id: "new", type: "action", runs: [{ text: "A dog barks." }] });
  });
  const current = s.script().paragraphs;
  setTracking(s, true);
  restoreOne(s, kept);
  assert.deepEqual(s.script().paragraphs, plain());
  assert.deepEqual(changes(s.doc).map((c) => [c.author, fragmentText(c.removed), c.added]), [["Jo", "tram", "bus"], ["Jo", "\nA dog barks.", ""]]);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, current);
});

test("restoring one scene after any edits gives exactly the version's scene, as one Undo, and Reject All takes it back", () => {
  let seed = 3;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const mark = (): Partial<Run> => ([{}, { bold: true }, { italic: true, styleExtra: "AllCaps" }, { fdx: { RevisionID: "2" } }] as Partial<Run>[])[random(4)]!;
  const word = () => ["bus", "rain", "old", "Wren", "road", "it", "is"][random(7)]!;
  const wording = (list: readonly Paragraph[]) => list.map((p) => [p.id, plainText(p.runs)]);
  for (let round = 0; round < 80; round++) {
    const s = openPlain(plain().map((p) => p.type === "sceneHeading" ? p : { ...p, runs: Array.from({ length: 5 }, () => ({ text: word() + " ", ...mark() })) }));
    const edit = () => s.edit(() => {
      const list = s.doc.paragraphs(), at = 1 + random(list.findIndex((p) => p.id === "slug2") - 1), p = list[at]!, from = random(plainText(p.runs).length + 1);
      [
        () => s.doc.insertText(p.id, from, word() + " "),
        () => s.doc.deleteText(p.id, from, 1 + random(9)),
        () => s.doc.splitParagraph(p.id, from),
        () => { if (at > 1) s.doc.mergeWithPrevious(p.id); },
        () => s.doc.formatRuns(p.id, from, 6, { bold: random(2) ? true : null, "fdx:RevisionID": random(2) ? "3" : null }),
        () => s.doc.setType(p.id, (["action", "dialogue", "character"] as const)[random(3)]!),
        () => { if (at > 1) { s.doc.deleteParagraph(p.id); s.doc.insertParagraph(1 + random(at - 1), p); } },
        () => s.doc.insertParagraph(1 + random(at), { type: "action", alignment: "Center", runs: [{ text: word(), ...mark() }] }),
      ][random(8)]!();
    });
    for (let i = random(5); i > 0; i--) edit();
    const kept = version(s), wanted = s.script().paragraphs;
    for (let i = random(7); i > 0; i--) edit();
    const current = s.script().paragraphs, tracked = !!random(2);
    setTracking(s, tracked);
    const steps = s.undo.undoStack.length;
    restoreOne(s, kept);
    assert.deepEqual(s.script().paragraphs, wanted, `round ${round}`);
    if (tracked) {
      const rejected = open(decodeNative(encodeNative(s.doc)).doc);
      decide(rejected, changes(rejected.doc), "reject");
      assert.deepEqual(wording(rejected.script().paragraphs), wording(current), `round ${round}`);
    } else assert.deepEqual(proposals(s), []);
    if (s.undo.undoStack.length > steps) s.undo.undo();
    assert.deepEqual(s.script().paragraphs, current, `round ${round}`);
  }
});
