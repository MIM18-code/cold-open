// ScriptNote anchors live in a root Y.Map, one entry per note. These tests run two copies of a script that change
// notes at the same time and sync, and check what an older build (which reads only the single legacy value) sees.
import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { ScreenplayDoc } from "../src/doc.ts";
import { parseFdx, writeFdx } from "../src/fdx.ts";
import { plainText } from "../src/model.ts";
import { changeScriptNote, planParagraphSplit, SCRIPT_NOTE_ANCHORS, scriptNotes } from "../src/script-notes.ts";

const TEXT = "Mara pours coffee. The kettle screams. Rain falls.";
const KETTLE = { from: 23, to: 29 }, RAIN = { from: 39, to: 43 };
const make = () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    { id: "s1", sceneId: "s1", type: "sceneHeading", runs: [{ text: "INT. KITCHEN - DAY" }] },
    { id: "a1", type: "action", runs: [{ text: TEXT }] },
    { id: "a2", type: "action", runs: [{ text: "The window fogs." }] },
  ] });
  changeScriptNote(doc, null, { text: "Which kettle?", author: "M", color: "" }, { from: { paragraphId: "a1", offset: KETTLE.from }, to: { paragraphId: "a1", offset: KETTLE.to } });
  changeScriptNote(doc, null, { text: "Heavy rain?", author: "M", color: "" }, { from: { paragraphId: "a1", offset: RAIN.from }, to: { paragraphId: "a1", offset: RAIN.to } });
  return doc;
};
const copy = (doc: ScreenplayDoc, client: number) => {
  const replica = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(doc.ydoc));
  replica.ydoc.clientID = client;
  return replica;
};
const sync = (a: ScreenplayDoc, b: ScreenplayDoc) => {
  const toB = Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), toA = Y.encodeStateAsUpdate(b.ydoc, Y.encodeStateVector(a.ydoc));
  Y.applyUpdate(b.ydoc, toB);
  Y.applyUpdate(a.ydoc, toA);
};
const split = (doc: ScreenplayDoc, offset: number, origin?: unknown) => {
  let created = "";
  doc.ydoc.transact(() => { const follow = planParagraphSplit(doc, "a1", offset); created = doc.splitParagraph("a1", offset); follow(created); }, origin);
  return created;
};
/** Each note as [note text, state, the words it covers]. */
const view = (doc: ScreenplayDoc) => scriptNotes(doc).map((n) => [n.text, n.state,
  n.from && n.to && n.from.paragraphId === n.to.paragraphId ? plainText(doc.paragraph(n.from.paragraphId).runs).slice(n.from.offset, n.to.offset) : null]);
const where = (doc: ScreenplayDoc, text: string) => scriptNotes(doc).find((n) => n.text === text)?.from?.paragraphId;
const noteEntries = (doc: ScreenplayDoc) => [...doc.scriptNoteAnchors.keys()].filter((key) => !key.startsWith(":")).length;
const entries = (doc: ScreenplayDoc) => JSON.stringify([...doc.scriptNoteAnchors.entries()].sort(([a], [b]) => a.localeCompare(b)));
/** What an older build reads: only the single value, as if the map were not there. */
const olderBuildView = (doc: ScreenplayDoc) => {
  const old = copy(doc, 99);
  old.ydoc.transact(() => { for (const key of [...old.scriptNoteAnchors.keys()]) old.scriptNoteAnchors.delete(key); });
  assert.ok(old.meta.has(SCRIPT_NOTE_ANCHORS));
  const seen = view(old);
  old.ydoc.destroy();
  return seen;
};
const bothOrders = (run: (low: number, high: number) => void) => { run(1, 2); run(2, 1); };

test("a split changes only the moved note's entry, and Undo puts it back", () => {
  const doc = make(), undo = new Y.UndoManager([doc.body, doc.meta, doc.scriptNoteAnchors], { trackedOrigins: new Set(["local"]) });
  const before = entries(doc), keyOf = (text: string) => scriptNotes(doc).find((n) => n.text === text)!.key;
  const kettle = JSON.stringify(doc.scriptNoteAnchors.get(keyOf("Which kettle?"))), rain = JSON.stringify(doc.scriptNoteAnchors.get(keyOf("Heavy rain?")));
  // After "screams. ": only the rain note moves.
  const tail = split(doc, 38, "local");
  assert.deepEqual(view(doc), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
  assert.equal(where(doc, "Which kettle?"), "a1");
  assert.equal(where(doc, "Heavy rain?"), tail);
  assert.equal(JSON.stringify(doc.scriptNoteAnchors.get(keyOf("Which kettle?"))), kettle, "the note that stays is not rewritten");
  assert.notEqual(JSON.stringify(doc.scriptNoteAnchors.get(keyOf("Heavy rain?"))), rain);
  assert.deepEqual(olderBuildView(doc), view(doc), "an older build sees the move");
  undo.undo();
  assert.equal(plainText(doc.paragraph("a1").runs), TEXT);
  assert.equal(entries(doc), before, "Undo restores the moved note's entry");
  assert.deepEqual(view(doc), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
  assert.equal(where(doc, "Heavy rain?"), "a1");
  doc.ydoc.destroy();
});

test("Sol #1: co-writers changing different notes at once keep both changes, and two copies migrating at once converge", () => {
  bothOrders((one, two) => {
    const doc = make(), a = copy(doc, one), b = copy(doc, two);
    // A splits before the rain, moving that note; B reattaches the kettle note to the window line.
    const tail = split(a, 38);
    const kettle = scriptNotes(b).find((n) => n.text === "Which kettle?")!;
    changeScriptNote(b, kettle.key, { text: kettle.text, author: "M", color: "" }, { from: { paragraphId: "a2", offset: 4 }, to: { paragraphId: "a2", offset: 10 } });
    sync(a, b);
    for (const replica of [a, b]) {
      assert.deepEqual(view(replica), [["Which kettle?", "anchored", "window"], ["Heavy rain?", "anchored", "Rain"]]);
      assert.equal(where(replica, "Heavy rain?"), tail);
    }
    assert.equal(entries(a), entries(b));
    // The single value older builds read keeps one writer's copy until the next anchor change rewrites it.
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
  bothOrders((one, two) => {
    // A script saved by an older build has only the single value. Two copies open it at once: each copies it into
    // the map, and one of them splits before they sync.
    const doc = make();
    doc.ydoc.transact(() => { for (const key of [...doc.scriptNoteAnchors.keys()]) doc.scriptNoteAnchors.delete(key); });
    const a = copy(doc, one), b = copy(doc, two);
    assert.equal(noteEntries(a), 2, "opening copies the older value into the map");
    const tail = split(a, 19);
    sync(a, b);
    assert.equal(entries(a), entries(b));
    for (const replica of [a, b]) {
      assert.deepEqual(view(replica), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
      assert.equal(where(replica, "Which kettle?"), tail);
    }
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("Sol #2: a reattach after a co-writer's split wins, and a reattach at the same time is never shown on the old words", () => {
  const doc = make(), a = copy(doc, 1), b = copy(doc, 2);
  split(a, 19);
  sync(a, b);
  const kettle = scriptNotes(b).find((n) => n.text === "Which kettle?")!;
  changeScriptNote(b, kettle.key, { text: kettle.text, author: "M", color: "" }, { from: { paragraphId: "a2", offset: 4 }, to: { paragraphId: "a2", offset: 10 } });
  sync(a, b);
  for (const replica of [a, b]) assert.deepEqual(view(replica)[0], ["Which kettle?", "anchored", "window"]);
  for (const d of [doc, a, b]) d.ydoc.destroy();

  bothOrders((one, two) => {
    const doc = make(), a = copy(doc, one), b = copy(doc, two);
    split(a, 19);
    const note = scriptNotes(b).find((n) => n.text === "Which kettle?")!;
    changeScriptNote(b, note.key, { text: note.text, author: "M", color: "" }, { from: { paragraphId: "a2", offset: 4 }, to: { paragraphId: "a2", offset: 10 } });
    sync(a, b);
    assert.deepEqual(view(a), view(b));
    const [, state, words] = view(a)[0]!;
    // Both writers changed the same note, so one entry wins. The note is on the reattached words or asks to be
    // reattached; it is never anchored to the kettle while its Range says the window.
    assert.ok(state === "unmapped" || (state === "anchored" && words === "window"), `got ${state} ${words}`);
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("Sol #3: Undo of a split after a co-writer edits another note restores the split note and keeps their edit", () => {
  bothOrders((one, two) => {
    const doc = make(), a = copy(doc, one), b = copy(doc, two);
    const undo = new Y.UndoManager([a.body, a.meta, a.scriptNoteAnchors], { trackedOrigins: new Set(["local"]) });
    // A splits after the kettle: the rain note moves.
    split(a, 38, "local");
    sync(a, b);
    const kettle = scriptNotes(b).find((n) => n.text === "Which kettle?")!;
    changeScriptNote(b, kettle.key, { text: "Whose kettle?", author: "M", color: "" });
    sync(a, b);
    undo.undo();
    sync(a, b);
    for (const replica of [a, b]) {
      assert.equal(plainText(replica.paragraph("a1").runs), TEXT);
      assert.deepEqual(view(replica), [["Whose kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
      assert.equal(where(replica, "Heavy rain?"), "a1");
    }
    assert.equal(entries(a), entries(b));
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("Sol #4: two co-writers splitting one paragraph at once leave the note on its words", () => {
  bothOrders((one, two) => {
    const doc = make(), a = copy(doc, one), b = copy(doc, two);
    // Both splits move the rain note, into different new paragraphs. One writer's entry wins.
    split(a, 19);
    const last = split(b, 38);
    sync(a, b);
    assert.equal(entries(a), entries(b));
    for (const replica of [a, b]) {
      assert.deepEqual(view(replica), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
      assert.equal(where(replica, "Heavy rain?"), last);
    }
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("the quote search covers the scene when neither the anchor's paragraph nor its positions hold the words", () => {
  const doc = make(), tail = split(doc, 38), key = scriptNotes(doc).find((n) => n.text === "Heavy rain?")!.key;
  // Positions on a character that is gone (as after a scene move) and the paragraph the words left.
  doc.body.insert(1, "x");
  const gone = Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, 1, 1)));
  doc.body.delete(1, 1);
  const entry = structuredClone(doc.scriptNoteAnchors.get(key)) as { start: { paragraphId: string; relative: number[] }; end: { paragraphId: string; relative: number[] } };
  entry.start = { ...entry.start, paragraphId: "a1", relative: gone };
  entry.end = { ...entry.end, paragraphId: "a1", relative: gone };
  doc.scriptNoteAnchors.set(key, entry);
  assert.deepEqual(view(doc)[1], ["Heavy rain?", "anchored", "Rain"]);
  assert.equal(where(doc, "Heavy rain?"), tail);
  // Not when the words appear twice in the scene.
  doc.insertText("a2", 0, "Rain ");
  assert.equal(view(doc)[1]![1], "orphan");
  doc.ydoc.destroy();
});

test("an older build's reattach, written only to the single value, is followed", () => {
  const doc = make(), current = copy(doc, 1), scratch = copy(doc, 3);
  split(current, 19);
  sync(current, scratch);
  // What an older build writes when it reattaches: the note XML and the single value, never the map.
  const note = scriptNotes(scratch).find((n) => n.text === "Which kettle?")!;
  changeScriptNote(scratch, note.key, { text: note.text, author: "M", color: "" }, { from: { paragraphId: "a2", offset: 4 }, to: { paragraphId: "a2", offset: 10 } });
  current.ydoc.transact(() => {
    current.meta.set("fdx", structuredClone(scratch.meta.get("fdx")));
    current.meta.set(SCRIPT_NOTE_ANCHORS, structuredClone(scratch.meta.get(SCRIPT_NOTE_ANCHORS)));
  });
  assert.deepEqual(view(current)[0], ["Which kettle?", "anchored", "window"]);
  for (const d of [doc, current, scratch]) d.ydoc.destroy();
});

test("malformed map entries are ignored", () => {
  const doc = make(), key = [...doc.scriptNoteAnchors.keys()].find((k) => !k.startsWith(":"))!;
  doc.scriptNoteAnchors.set(key, { start: 12, end: null });
  doc.scriptNoteAnchors.set("gone", "nonsense");
  assert.deepEqual(view(doc), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]], "the single value still answers for the broken entry");
  doc.meta.delete(SCRIPT_NOTE_ANCHORS);
  assert.equal(scriptNotes(doc).length, 2);
  assert.equal(scriptNotes(doc).filter((n) => n.state === "unmapped").length, 1);
  doc.ydoc.destroy();
});

test("FDX export after a split, and after opening an older build's script, keeps ScriptNotes on their words", () => {
  const doc = make();
  const tail = split(doc, 19);
  const exported = writeFdx(doc.toScript());
  const reopened = ScreenplayDoc.fromScript(parseFdx(exported));
  assert.deepEqual(view(reopened), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
  assert.equal(where(reopened, "Which kettle?"), tail);

  // An older build's saved state: the single value, no map. Opening it migrates, and the export matches.
  const older = make();
  split(older, 19);
  older.ydoc.transact(() => { for (const key of [...older.scriptNoteAnchors.keys()]) older.scriptNoteAnchors.delete(key); });
  const opened = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(older.ydoc));
  assert.equal(noteEntries(opened), 2);
  const again = ScreenplayDoc.fromScript(parseFdx(writeFdx(opened.toScript())));
  assert.deepEqual(view(again), [["Which kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]]);
  assert.equal(writeFdx(opened.toScript()).match(/Range="[^"]*"/g)?.join(), exported.match(/Range="[^"]*"/g)?.join());
  for (const d of [doc, reopened, older, opened, again]) d.ydoc.destroy();
});

test("removing one of two identical notes leaves the other on its words, though its stored Range is stale", () => {
  const note = (range: string) => `<ScriptNote Range="${range}"><Paragraph><Text>Door</Text></Paragraph></ScriptNote>`;
  const xml = `<FinalDraft DocumentType="Script" Template="No" Version="3"><Content><Paragraph Type="Scene Heading" id="s"><Text>INT. ROOM - DAY</Text></Paragraph><Paragraph Type="Action" id="a"><Text>A red door opens. A red door closes.</Text></Paragraph></Content><ScriptNotes>${note("18,26")}${note("36,44")}</ScriptNotes></FinalDraft>`;
  const doc = ScreenplayDoc.fromScript(parseFdx(xml));
  doc.insertText("a", 0, "Then ");
  const offsets = () => scriptNotes(doc).map((n) => [n.state, n.from?.offset, plainText(doc.paragraph("a").runs).slice(n.from!.offset, n.to!.offset)]);
  assert.deepEqual(offsets(), [["anchored", 7, "red door"], ["anchored", 25, "red door"]]);
  changeScriptNote(doc, scriptNotes(doc)[0]!.key, null);
  assert.deepEqual(offsets(), [["anchored", 25, "red door"]]);
  doc.ydoc.destroy();
});

test("removing the last ScriptNote, an orphan whose paragraph was deleted, keeps it gone after reopening and export", () => {
  const xml = '<FinalDraft><Content><Paragraph Type="Action" id="a"><Text>First.</Text><ScriptNote><Paragraph><Text>Legacy note</Text></Paragraph></ScriptNote></Paragraph><Paragraph Type="Action" id="b"><Text>Second.</Text></Paragraph></Content></FinalDraft>';
  const doc = ScreenplayDoc.fromScript(parseFdx(xml));
  doc.deleteParagraph("a");
  assert.deepEqual(scriptNotes(doc).map((n) => [n.text, n.state]), [["Legacy note", "orphan"]]);
  changeScriptNote(doc, scriptNotes(doc)[0]!.key, null);
  assert.deepEqual(scriptNotes(doc), []);
  assert.ok(!writeFdx(doc.toScript()).includes("<ScriptNote "));
  const reopened = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(doc.ydoc));
  assert.deepEqual(scriptNotes(reopened), []);
  assert.ok(!writeFdx(reopened.toScript()).includes("<ScriptNote "));
  assert.ok(!reopened.meta.has(SCRIPT_NOTE_ANCHORS), "older builds do not see it either");
  for (const d of [doc, reopened]) d.ydoc.destroy();
});

test("two co-writers splitting before a zero-width note, at different offsets, leave it before the same character (Codex P2)", () => {
  bothOrders((one, two) => {
    const doc = make();
    changeScriptNote(doc, null, { text: "Here", author: "M", color: "" }, { from: { paragraphId: "a1", offset: RAIN.from }, to: { paragraphId: "a1", offset: RAIN.from } });
    const a = copy(doc, one), b = copy(doc, two);
    // Both splits move the zero-width note, each into its own new paragraph. Whichever entry wins, the note follows
    // the R of "Rain", which ends up in the later of the two paragraphs.
    split(a, 19);
    split(b, 30);
    sync(a, b);
    assert.equal(entries(a), entries(b));
    for (const replica of [a, b]) {
      const note = scriptNotes(replica).find((n) => n.text === "Here")!;
      assert.equal(note.state, "anchored", `clients ${one}, ${two}`);
      assert.deepEqual(note.from, note.to);
      assert.equal(plainText(replica.paragraph(note.from!.paragraphId).runs).slice(note.from!.offset), "Rain falls.");
      assert.ok(!writeFdx(replica.toScript()).includes(`InklotUnresolvedNote`), "it exports attached, not as an orphan");
    }
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("Undo of a split inside a note, after a co-writer edits that note, leaves it on its words (Codex P2)", () => {
  bothOrders((one, two) => {
    const doc = make(), a = copy(doc, one), b = copy(doc, two);
    const undo = new Y.UndoManager([a.body, a.meta, a.scriptNoteAnchors], { trackedOrigins: new Set(["local"]) });
    // A splits inside "kettle": the note now spans both paragraphs.
    split(a, KETTLE.from + 3, "local");
    sync(a, b);
    const kettle = scriptNotes(b).find((n) => n.text === "Which kettle?")!;
    assert.notEqual(kettle.from!.paragraphId, kettle.to!.paragraphId);
    // B's edit saves that anchor, its quote holding the paragraph break, under B's client.
    changeScriptNote(b, kettle.key, { text: "Whose kettle?", author: "M", color: "" });
    sync(a, b);
    undo.undo();
    sync(a, b);
    for (const replica of [a, b]) {
      assert.equal(plainText(replica.paragraph("a1").runs), TEXT);
      assert.deepEqual(view(replica), [["Whose kettle?", "anchored", "kettle"], ["Heavy rain?", "anchored", "Rain"]], `clients ${one}, ${two}`);
      assert.ok(!writeFdx(replica.toScript()).includes("InklotUnresolvedNote"), "it exports attached, not as an orphan");
    }
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

/** A note from "Rain" in a1 to "The window" in a2. A splits a1 before it, B saves the moved note (its start now names
 * the new paragraph) and A undoes the split, so the stored start names a paragraph that is gone. */
const twoParagraphNoteAfterUndo = (one: number, two: number) => {
  const doc = make();
  changeScriptNote(doc, null, { text: "Weather", author: "M", color: "" }, { from: { paragraphId: "a1", offset: RAIN.from }, to: { paragraphId: "a2", offset: 10 } });
  const a = copy(doc, one), b = copy(doc, two);
  const undo = new Y.UndoManager([a.body, a.meta, a.scriptNoteAnchors], { trackedOrigins: new Set(["local"]) });
  const tail = split(a, 19, "local");
  sync(a, b);
  const note = scriptNotes(b).find((n) => n.text === "Weather")!;
  assert.equal(note.from!.paragraphId, tail);
  changeScriptNote(b, note.key, { text: "Weather?", author: "M", color: "" });
  sync(a, b);
  undo.undo();
  sync(a, b);
  for (const replica of [a, b]) assert.ok(!replica.has(tail));
  return { doc, a, b };
};
const weather = (doc: ScreenplayDoc) => scriptNotes(doc).find((n) => n.text === "Weather?")!;

test("a two-paragraph note, after a split before it, a co-writer's save, Undo and typing inside it, stays on its words (Codex P2)", () => {
  bothOrders((one, two) => {
    const { doc, a, b } = twoParagraphNoteAfterUndo(one, two);
    b.insertText("a2", 4, "misted ");
    sync(a, b);
    for (const replica of [a, b]) {
      const note = weather(replica);
      assert.equal(note.state, "anchored", `clients ${one}, ${two}`);
      assert.deepEqual([note.from, note.to], [{ paragraphId: "a1", offset: RAIN.from }, { paragraphId: "a2", offset: 17 }]);
      assert.ok(!writeFdx(replica.toScript()).includes("InklotUnresolvedNote"), "it exports attached, not as an orphan");
    }
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});

test("a paragraph a co-writer inserts inside a two-paragraph note never widens it through its live positions", () => {
  bothOrders((one, two) => {
    // With the stored paragraphs still there, the note keeps today's rule: both ends in the paragraphs it names.
    const plain = make();
    changeScriptNote(plain, null, { text: "Weather", author: "M", color: "" }, { from: { paragraphId: "a1", offset: RAIN.from }, to: { paragraphId: "a2", offset: 10 } });
    plain.insertParagraph(plain.indexOf("a2"), { id: "new", type: "action", runs: [{ text: "Thunder." }] });
    const kept = scriptNotes(plain).find((n) => n.text === "Weather")!;
    assert.deepEqual([kept.state, kept.from?.paragraphId, kept.to?.paragraphId], ["anchored", "a1", "a2"]);
    plain.ydoc.destroy();
    // With a stored start that names a removed paragraph, only the live positions could place it, and they now
    // span a paragraph more than the note was saved with: it is left for the writer to reattach.
    const { doc, a, b } = twoParagraphNoteAfterUndo(one, two);
    b.insertParagraph(b.indexOf("a2"), { id: "new", type: "action", runs: [{ text: "Thunder." }] });
    sync(a, b);
    for (const replica of [a, b]) assert.equal(weather(replica).state, "orphan", `clients ${one}, ${two}`);
    for (const d of [doc, a, b]) d.ydoc.destroy();
  });
});
