import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { MOVE_KNOWLEDGE_PREFIX, newRevisionSet, plainText, revisedRanges, ScreenplayDoc, setSceneNumbersLocked, updateRevisionState, type Paragraph } from "@screenplay/engine";

import { reviewSnapshot } from "../src/renderer/core/draft-snapshot.ts";
import { decodeNative, encodeNative } from "../src/renderer/core/fileformat.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";
import { fdxText, fountainText } from "../src/renderer/features/file/formats.ts";
import { exchangeLosses } from "../src/renderer/features/file/preflight.ts";
import { restoreDraft } from "../src/renderer/features/history/restore.ts";
import { trackSession } from "../src/renderer/features/revisions/tracking.ts";
import { GONE, HOME, joinTyped, textAt, TRACE, trace, traceNew, traces } from "../src/renderer/features/track-changes/original.ts";
import { checkInWorker } from "../src/renderer/features/track-changes/review-check.ts";
import { anchor, CHANGE, changes, checkRejection, decide, displayChanges, fragmentText, position, prepareReviewAnchor, retie, setTracking, tracking, watchChanges } from "../src/renderer/features/track-changes/model.ts";

const script = (): Paragraph[] => [
  { id: "slug", type: "sceneHeading", sceneId: "scene", sceneNumber: "7B", runs: [{ text: "INT. LAB - DAY" }] },
  { id: "a", type: "action", runs: [{ text: "Blue", italic: true, fdx: { Color: "#345678" } }, { text: " lights." }] },
  { id: "b", type: "character", runs: [{ text: "ASH" }] },
  { id: "c", type: "dialogue", runs: [{ text: "It's on." }] },
];
function writer(name = "Jo", doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: script() })) {
  const s = new DocumentSession(doc);
  watchChanges(s, () => name);
  if (!tracking(doc)) setTracking(s, true);
  s.undo.clear();
  return s;
}
const words = (s: DocumentSession, id = "a") => plainText(s.doc.paragraph(id).runs);
const read = (s: DocumentSession) => changes(s.doc).map(c => [c.author, fragmentText(c.removed), c.added]);
const reopen = (s: DocumentSession) => writer("Jo", decodeNative(encodeNative(s.doc)).doc);

test("type, correct, or erase a proposal as one change; Undo and Redo include the review record", () => {
  const s = writer();
  for (const [i, char] of [..."neon "].entries()) s.edit(() => s.doc.insertText("a", 5 + i, char));
  s.edit(() => s.doc.replaceText("a", 5, 9, "stage"));
  assert.deepEqual(read(s), [["Jo", "", "stage "]]);
  s.undo.undo();
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Blue lights.");
  s.undo.redo();
  assert.deepEqual(read(reopen(s)), [["Jo", "", "stage "]]);
  s.edit(() => s.doc.deleteText("a", 5, 6));
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Blue lights.");
});

test("rejecting a local edit on its own line checks the live range without copying the draft", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("c", 4, "off and "));
  s.edit(() => doc.deleteText("a", 0, 4));
  const before = changes(doc);
  const encode = doc.encodeState.bind(doc);
  let copies = 0;
  doc.encodeState = () => (copies++, encode());
  decide(s, [before[0]!], "reject");
  assert.deepEqual(doc.paragraph("a"), script()[1]);
  assert.deepEqual(read(s), [["Jo", "", "off and "]]);
  assert.equal(copies, 0);
  s.undo.undo();
  assert.equal(words(s), " lights.");
  assert.equal(changes(doc).length, 2);
  s.undo.redo();
  decide(s, changes(doc), "reject");
  assert.deepEqual(doc.paragraphs(), script());
  assert.equal(copies, 0);
  s.undo.undo();
  assert.deepEqual(read(s), [["Jo", "", "off and "]]);
});

test("another proposal in the same line, a stale decision and a copied record still get a trial rejection", () => {
  const s = writer(), { doc } = s;
  const encode = doc.encodeState.bind(doc);
  let copies = 0;
  doc.encodeState = () => (copies++, encode());
  s.edit(() => doc.insertText("a", 0, "A"));
  const old = changes(doc);
  s.edit(() => doc.insertText("a", 1, "n "));
  assert.throws(() => decide(s, old, "reject"), /updated/);
  assert.equal(words(s), "An Blue lights.");
  s.edit(() => doc.insertText("a", words(s).length, " Again."));
  decide(s, [changes(doc)[1]!], "reject");
  assert.equal(copies, 2);
  const key = CHANGE + changes(doc)[0]!.id;
  doc.meta.set(key, structuredClone(doc.meta.get(key)));
  decide(s, changes(doc), "reject");
  assert.deepEqual(doc.paragraphs(), script());
  assert.equal(copies, 3);
});

test("review separate edits individually and through a native save, reject, Undo, save and Redo", () => {
  const s = writer();
  s.edit(() => s.doc.replaceText("a", 0, 4, "Red"));
  s.edit(() => s.doc.deleteText("c", 4, 3));
  assert.deepEqual(read(s), [["Jo", "Blue", "Red"], ["Jo", " on", ""]]);
  const copy = reopen(s);
  assert.equal(tracking(copy.doc), true);
  const [first, second] = changes(copy.doc);
  decide(copy, [second!], "accept");
  assert.equal(words(copy, "c"), "It's.");
  assert.equal(changes(copy.doc).length, 1);
  decide(copy, [first!], "reject");
  assert.deepEqual(copy.doc.paragraph("a"), script()[1]);
  copy.undo.undo();
  const again = reopen(copy);
  decide(again, changes(again.doc), "reject");
  assert.deepEqual(again.doc.paragraph("a"), script()[1]);
  copy.undo.redo();
  assert.deepEqual(read(copy), []);
  assert.equal(words(copy), "Blue lights.");
  copy.undo.undo();
  copy.undo.undo();
  assert.deepEqual(read(copy), read(s));
});

test("Reject All checks a saved draft on a copy and restores independent lines in one pass", t => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("c", 4, " off and"));
  s.edit(() => doc.replaceText("a", 0, 4, "Yellow"));
  s.edit(() => doc.deleteText("b", 1, 1));
  const before = changes(doc), proposed = doc.paragraphs(), copy = reopen(s);
  const encode = doc.encodeState.bind(doc);
  let copies = 0;
  doc.encodeState = () => (copies++, encode());
  decide(s, before.toReversed(), "reject");
  assert.equal(copies, 0);
  assert.deepEqual(doc.paragraphs(), script());
  assert.deepEqual(changes(doc), []);
  s.undo.undo();
  assert.deepEqual(doc.paragraphs(), proposed);
  assert.deepEqual(read(s), [["Jo", "Blue", "Yellow"], ["Jo", "S", ""], ["Jo", "", " off and"]]);
  // Undo creates new character IDs. They take the full check when reopened.
  const moved = reopen(s);
  t.after(() => moved.destroy());
  decide(moved, changes(moved.doc), "reject");
  assert.deepEqual(moved.doc.paragraphs(), script());

  const snapshots = t.mock.method(copy.doc, "encodeState"), batches = t.mock.method(copy.doc, "replaceFragments");
  decide(copy, changes(copy.doc).toReversed(), "reject");
  assert.equal(snapshots.mock.callCount(), 1);
  assert.deepEqual(batches.mock.calls.map(call => call.arguments[0].length), [3]);
  assert.deepEqual(copy.doc.paragraphs(), script());
  assert.equal(copy.undo.undoStack.length, 1);
  copy.undo.undo();
  assert.deepEqual(copy.doc.paragraphs(), proposed);
  assert.deepEqual(read(copy), read(s));
  copy.undo.redo();
  assert.deepEqual(copy.doc.paragraphs(), script());
  s.undo.redo();
  assert.deepEqual(doc.paragraphs(), script());
  assert.deepEqual(changes(doc), []);
  copy.destroy();
  s.destroy();
});

test("Reject All checks disjoint saved cuts without comparing every pair", t => {
  const paragraphs: Paragraph[] = Array.from({ length: 128 }, (_, i) => ({
    id: "l" + i, type: "action", runs: [{ text: "The bell rings." }],
  }));
  const draft = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  t.after(() => draft.destroy());
  for (const { id } of paragraphs) draft.edit(() => draft.doc.deleteText(id, 4, 5));
  const s = reopen(draft);
  t.after(() => s.destroy());
  const pending = changes(s.doc);
  assert.equal(pending.length, paragraphs.length);
  const sources = pending.at(-1)!.sources!;
  let count = 0;
  Object.defineProperty(sources, "some", { configurable: true, get() { count++; return Array.prototype.some; } });
  try { decide(s, pending, "reject"); }
  finally { Reflect.deleteProperty(sources, "some"); }
  assert.ok(count < 8, `compared the last cut ${count} times`);
  assert.deepEqual(s.doc.paragraphs(), paragraphs);
  assert.deepEqual(changes(s.doc), []);
  s.undo.undo();
  assert.deepEqual(s.doc.paragraphs(), draft.doc.paragraphs());
  assert.deepEqual(read(s), read(draft));
  s.undo.redo();
  assert.deepEqual(s.doc.paragraphs(), paragraphs);
});

test("accepting the outer replacement accepts the changes inside it and leaves other lines for later", t => {
  const a = writer("A");
  t.after(() => a.destroy());
  a.edit(() => a.doc.replaceText("a", 0, 4, "Amber"));
  a.edit(() => a.doc.insertText("c", 0, "Look. "));
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  t.after(() => b.destroy());
  b.edit(() => b.doc.replaceText("a", 0, 5, "Red"));
  const c = writer("C", ScreenplayDoc.fromUpdate(b.doc.encodeState()));
  t.after(() => c.destroy());
  c.edit(() => c.doc.replaceText("a", 0, 3, "Green"));
  const proposals = changes(c.doc);
  assert.equal(proposals.length, 4);
  decide(c, proposals.filter(x => x.author === "C"), "accept");
  assert.equal(words(c), "Green lights.");
  assert.deepEqual(read(c), [["A", "", "Look. "]]);
  c.undo.undo();
  assert.deepEqual(changes(c.doc), proposals);
  c.undo.redo();
  decide(c, changes(c.doc), "reject");
  assert.equal(words(c, "c"), "It's on.");
  assert.equal(words(c), "Green lights.");
});

test("a stale or shared group is checked on a copy before Reject All changes the draft", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 0, "Bright "));
  s.edit(() => doc.deleteText("c", 4, 3));
  const old = changes(doc), encode = doc.encodeState.bind(doc);
  let copies = 0;
  doc.encodeState = () => (copies++, encode());
  s.edit(() => doc.insertText("a", 0, "Very "));
  const before = doc.paragraphs();
  assert.throws(() => decide(s, old, "reject"), /updated/);
  assert.equal(copies, 1);
  assert.deepEqual(doc.paragraphs(), before);
  const peer = writer("Alex", ScreenplayDoc.fromUpdate(encode()));
  peer.edit(() => peer.doc.insertText("b", 3, " (O.S.)"));
  doc.applyUpdate(peer.doc.encodeState(), "sync");
  decide(s, changes(doc), "reject");
  assert.equal(copies, 2);
  assert.deepEqual(doc.paragraphs(), script());
  peer.destroy();
  s.destroy();
});

test("a co-writer editing during the background check doesn't stop a rejection, unless they changed the same words", async () => {
  const source = writer();
  source.edit(() => source.doc.replaceText("a", 0, 4, "Green"));
  // How many of the checks have an edit land while they run.
  for (const [edits, checks] of [[0, 1], [1, 2], [9, 3]]) {
    const s = writer("Jo", decodeNative(encodeNative(source.doc), { forEditing: true }).doc);
    const peer = writer("Alex", ScreenplayDoc.fromUpdate(s.doc.encodeState()));
    let ran = 0;
    const checkWhileEditing = (edit: () => void) => async (check: Parameters<typeof checkRejection>[1]) => {
      const { base, update } = reviewSnapshot(s.doc);
      assert.ok(base);
      if (ran++ < edits!) {
        peer.edit(edit);
        s.doc.applyUpdate(peer.doc.encodeState(), "sync");
      }
      await Promise.resolve();
      checkRejection([base, update], check);
    };
    await decide(s, changes(s.doc), "reject", checkWhileEditing(() => peer.doc.insertText("c", 0, "Now. ")));
    assert.equal(ran, checks);
    assert.equal(words(s), "Blue lights.");
    assert.equal(words(s, "c"), "Now. ".repeat(Math.min(edits!, checks!)) + "It's on.");
    s.undo.undo();
    assert.equal(words(s), "Green lights.");
    assert.equal(words(s, "c"), "Now. ".repeat(Math.min(edits!, checks!)) + "It's on.");
    if (edits) {
      s.doc.applyUpdate(peer.doc.encodeState(), "sync");
      peer.doc.applyUpdate(s.doc.encodeState(), "sync");
      ran = 0;
      const mine = changes(s.doc).filter(c => c.author === "Jo");
      await assert.rejects(async () => decide(s, mine, "reject", checkWhileEditing(() => peer.doc.insertText("a", 2, "XX"))), /Review/);
      assert.match(words(s), /XX/);
    }
    peer.destroy();
    s.destroy();
  }
  source.destroy();
});

test("a worker refusal is final and a worker failure still checks for overlapping edits", async () => {
  const source = writer();
  source.edit(() => source.doc.insertText("a", 5, "neon "));
  const s = reopen(source), original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  let stopped = 0;
  class Refusal {
    onmessage?: (event: { data: string }) => void;
    postMessage() { this.onmessage!({ data: "The changes conflict." }); }
    terminate() { stopped++; }
  }
  const reject = async () => decide(s, changes(s.doc), "reject", check => checkInWorker(s, check));
  try {
    Object.assign(globalThis, { Worker: Refusal });
    await assert.rejects(reject(), /changes conflict/);
    assert.equal(stopped, 1);
    assert.equal(words(s), "Blue neon lights.");
    Object.assign(globalThis, { Worker: class { constructor() { throw new Error("Unavailable"); } } });
    s.edit(() => s.doc.insertText("a", 7, "NEW"));
    await assert.rejects(reject(), /passage changed/);
    assert.equal(words(s), "Blue neNEWon lights.");
    s.undo.undo();
    await reject();
    assert.equal(words(s), "Blue lights.");
  } finally {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else Reflect.deleteProperty(globalThis, "Worker");
    source.destroy();
    s.destroy();
  }
});

test("a batch covers only its original ranges and a single Undo restores all decisions", () => {
  const s = writer();
  s.edit(() => {
    s.doc.replaceText("a", 0, 4, "White");
    s.doc.replaceText("a", 6, 12, "screens");
    s.doc.insertText("c", 0, "Wait. ");
  });
  assert.equal(changes(s.doc).length, 3);
  setTracking(s, false);
  s.edit(() => s.doc.insertText("a", 0, "Outside. "));
  decide(s, changes(s.doc), "reject");
  assert.equal(words(s), "Outside. Blue lights.");
  assert.equal(words(s, "c"), "It's on.");
  assert.deepEqual(read(s), []);
  assert.equal(Buffer.from(encodeNative(s.doc)).includes("White"), false);
  s.undo.undo();
  assert.equal(changes(s.doc).length, 3);
  assert.equal(words(s), "Outside. White screens.");
  decide(s, changes(s.doc), "accept");
  assert.deepEqual(read(s), []);
  assert.equal(words(s), "Outside. White screens.");
  s.undo.undo();
  assert.equal(changes(s.doc).length, 3);
});

test("restoring deleted breaks brings back numbers, paragraph identities, types, soft returns and style", () => {
  const s = writer();
  const before = s.script().paragraphs;
  s.edit(() => s.doc.deleteRange({ paragraphId: "a", offset: 2 }, { paragraphId: "c", offset: 4 }));
  assert.deepEqual(read(s), [["Jo", "ue lights.\nASH\nIt's", ""]]);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  s.edit(() => s.doc.deleteParagraph("slug"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  const newLine = s.edit(() => s.doc.splitParagraph("c", 4, "parenthetical"));
  s.edit(() => s.doc.insertText(newLine, 0, "(beat)\n"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
  s.edit(() => s.doc.mergeWithPrevious("c"));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, before);
});

test("co-writers exchange proposals with authors, without double tracking or losing unrelated typing", () => {
  const a = writer("Alex"), b = writer("Bea", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.replaceText("a", 5, 11, "sparks"));
  b.edit(() => b.doc.insertText("a", 0, "Suddenly. "));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  b.doc.applyUpdate(a.doc.encodeState(), "sync");
  assert.deepEqual(read(a), [["Bea", "", "Suddenly. "], ["Alex", "lights", "sparks"]]);
  assert.deepEqual(read(a), read(b));
  decide(b, [changes(b.doc)[1]!], "reject");
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  assert.equal(words(a), "Suddenly. Blue lights.");
  assert.equal(changes(a.doc).length, 1);
  b.undo.undo();
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  assert.ok(changes(a.doc).every(c => c.range));
  assert.deepEqual(read(a), read(b));
});

test("stale and overlapping proposals cannot erase newer text, even during Reject All", () => {
  const s = writer();
  s.edit(() => s.doc.insertText("a", 5, "neon "));
  const old = changes(s.doc);
  s.edit(() => s.doc.insertText("a", 10, "blue "));
  assert.throws(() => decide(s, old, "reject"), /updated/);
  s.edit(() => s.doc.insertText("c", 0, "Now. "));
  const other = writer("Bo", ScreenplayDoc.fromUpdate(s.doc.encodeState()));
  other.edit(() => other.doc.insertText("a", 7, "NEW"));
  s.doc.applyUpdate(other.doc.encodeState(), "sync");
  const before = s.doc.body.toString();
  assert.throws(() => decide(s, changes(s.doc), "reject"), /passage changed/);
  assert.equal(s.doc.body.toString(), before);
  assert.equal(changes(s.doc).length, 3);
  decide(s, changes(s.doc).filter(c => c.author === "Bo"), "reject");
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("read-only, disabled tracking, malformed data and file exchange protect the draft", () => {
  const s = writer();
  s.edit(() => s.doc.deleteText("a", 0, 5));
  setTracking(s, false);
  s.edit(() => s.doc.insertText("c", 0, "Look. "));
  assert.equal(changes(s.doc).length, 1);
  assert.ok(exchangeLosses(s.doc, "fdx").some((loss) => loss.text === "1 tracked change"));
  assert.doesNotMatch(fdxText(s).xml + fountainText(s.script()), /Blue|trackChanges/);
  s.doc.meta.set(CHANGE + "bogus", { start: [0], added: 2, removed: { paragraphs: "x" } });
  assert.equal(changes(s.doc).length, 1);
  s.setReadOnly(true);
  assert.throws(() => decide(s, changes(s.doc), "reject"), /read-only/);
  assert.throws(() => setTracking(s, true), /read-only/);
  assert.equal(words(s), "lights.");
});

test("production Revision Mode can mark the same typing without proposing its own changes", () => {
  const s = writer();
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(s.doc, state => {
    const set = newRevisionSet(state, { date: "12/19/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  s.undo.stopCapturing();
  s.edit(() => s.doc.insertText("c", 0, "Wait. "));
  assert.deepEqual(read(s), [["Jo", "", "Wait. "]]);
  assert.ok(revisedRanges(s.doc.paragraph("c")).length);
  s.undo.undo();
  assert.deepEqual(read(s), []);
  assert.equal(words(s, "c"), "It's on.");
  stop();
});

test("typing with proposals and production marks reads only the nearby text, including Undo and Redo", () => {
  const paragraphs: Paragraph[] = Array.from({ length: 160 }, (_, i) => ({
    id: String(i), type: "action", runs: [{ text: "The porch light goes out." }],
  }));
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
  const s = new DocumentSession(doc), stop = trackSession(s);
  let names = 0;
  const off = watchChanges(s, () => { names++; return "Jo"; });
  s.edit(() => updateRevisionState(doc, state => {
    const set = newRevisionSet(state, { date: "12/19/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  setTracking(s, true);
  s.undo.captureTimeout = Infinity;
  s.edit(() => doc.insertText("24", 4, "old "));
  s.undo.stopCapturing();
  s.edit(() => doc.insertText("149", 4, "dim "));
  s.undo.stopCapturing();
  names = 0;
  const first = doc.body._start!, right = first.right;
  let scans = 0;
  Object.defineProperty(first, "right", { get: () => { scans++; return right; }, configurable: true });
  const text = "slowly ";
  for (const [i, ch] of [...text].entries()) s.edit(() => doc.insertText("149", 21 + i, ch));
  assert.equal(names, text.length, "look up the writer only for the typed letters");
  const pending = read(s);
  assert.deepEqual(pending, [["Jo", "", "old "], ["Jo", "", "dim "], ["Jo", "", text]]);
  s.undo.undo();
  assert.deepEqual(read(s), pending.slice(0, 2));
  s.undo.redo();
  assert.deepEqual(read(s), pending);
  s.undo.stopCapturing();
  s.edit(() => doc.deleteText("149", 25, 1));
  assert.equal(read(s).at(-1)![2], "slowy ");
  s.undo.undo();
  assert.deepEqual(read(s), pending);
  assert.equal(scans, 0);
  Object.defineProperty(first, "right", { value: right, writable: true });
  const copy = reopen(s);
  assert.deepEqual(read(copy), pending);
  decide(copy, changes(copy.doc), "reject");
  assert.equal(words(copy, "24"), "The porch light goes out.");
  assert.equal(words(copy, "149"), "The porch light goes out.");
  off();
  stop();
  copy.destroy();
  s.destroy();
});

test("omitting a locked scene and editing the next scene together keeps both review positions", () => {
  const paragraphs: Paragraph[] = [
    { id: "old", type: "sceneHeading", sceneId: "old", sceneNumber: "7", runs: [{ text: "INT. CAR - DAY" }] },
    { id: "cut", type: "action", runs: [{ text: "Rain falls." }] },
    ...script(),
  ];
  const s = new DocumentSession(ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  trackSession(s);
  watchChanges(s, () => "Jo");
  setTracking(s, true);
  s.edit(() => setSceneNumbersLocked(s.doc, true));
  s.edit(() => {
    s.doc.deleteParagraph("old");
    s.doc.deleteParagraph("cut");
    s.doc.insertText("c", 0, "Wait. ");
  });
  assert.equal(plainText(s.doc.paragraphs()[0]!.runs), "OMITTED");
  assert.deepEqual(changes(s.doc).map(c => c.added), ["", "Wait. "]);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.doc.paragraphs(), paragraphs);
});

test("Reject All restores a break even when its gap moved with a later split and paragraph deletion", () => {
  const s = writer();
  s.edit(() => s.doc.mergeWithPrevious("b"));
  const tail = s.edit(() => s.doc.splitParagraph("a", 5, "action"));
  s.edit(() => s.doc.deleteParagraph(tail));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("Undo of Reject All keeps a deletion between restored characters after a join and reopen", () => {
  const s = writer();
  s.edit(() => s.doc.splitParagraph("c", 4, "action"));
  s.edit(() => s.doc.insertText("b", 3, "A"));
  s.edit(() => s.doc.deleteParagraph("c"));
  s.edit(() => s.doc.mergeWithPrevious("b"));
  decide(s, changes(s.doc), "reject");
  s.undo.undo();
  const copy = reopen(s);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.script().paragraphs, script());
});

test("a writer can reject an entire replacement, then review the first writer's proposal again", () => {
  const a = writer("A");
  a.edit(() => a.doc.replaceText("a", 0, 4, "Amber"));
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  b.edit(() => b.doc.replaceText("a", 0, 5, "Red"));
  a.doc.applyUpdate(b.doc.encodeState(), "remote");
  decide(a, changes(a.doc), "reject");
  assert.deepEqual(a.script().paragraphs, script());
  a.undo.undo();
  decide(a, changes(a.doc).filter(c => c.author === "B"), "reject");
  const copy = reopen(a);
  assert.equal(words(copy), "Amber lights.");
  const restored = displayChanges(copy);
  assert.deepEqual(restored, changes(copy.doc));
  copy.edit(() => copy.doc.insertText("c", 1, "x"));
  assert.deepEqual(displayChanges(copy), changes(copy.doc));
  copy.undo.undo();
  decide(copy, restored, "reject");
  assert.deepEqual(copy.script().paragraphs, script());
});

test("a deletion beside a replacement is restored on the correct side of the replacement", () => {
  const s = writer();
  s.edit(() => s.doc.replaceText("a", 5, 11, "trees"));
  s.edit(() => s.doc.deleteText("a", 0, 5));
  assert.equal(words(s), "trees.");
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.script().paragraphs, script());
});

test("Reject All refuses concurrent deletions that would restore the same paragraph twice", () => {
  const a = writer("A");
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  const c = writer("C", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.deleteParagraph("b"));
  b.edit(() => b.doc.deleteRange({ paragraphId: "a", offset: 12 }, { paragraphId: "c", offset: 0 }));
  c.edit(() => c.doc.insertText("b", 1, "X"));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  a.doc.applyUpdate(c.doc.encodeState(), "sync");
  const deletions = changes(a.doc).filter(item => item.removed.paragraphs.some(p => p.id === "b"));
  assert.equal(deletions.length, 2);
  assert.throws(() => decide(a, deletions, "reject"), /passage changed/);
});

test("two writers replacing the same word can reject both takes without restoring the word twice", () => {
  const a = writer("A");
  const b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.replaceText("a", 0, 4, "Red"));
  // The same word can be selected, or removed one Backspace at a time.
  for (let i = 3; i >= 0; i--) b.edit(() => b.doc.deleteText("a", i, 1));
  b.edit(() => b.doc.insertText("a", 0, "Gold"));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  const s = reopen(a);
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.doc.paragraph("a"), script()[1]);
  s.undo.undo();
  decide(s, changes(s.doc).filter(c => c.author === "B"), "reject");
  assert.equal(words(s), "Red lights.");
  decide(s, changes(s.doc), "reject");
  assert.equal(words(s), "Blue lights.");
  decide(a, changes(a.doc).filter(c => c.author === "A"), "accept");
  decide(a, changes(a.doc), "reject");
  assert.equal(words(a), "Red lights.");
});

test("one edit in several places updates an earlier proposal it corrects, and leaves the others alone", () => {
  const s = writer();
  s.edit(() => s.doc.insertText("a", 5, "neon neon tube "));
  s.undo.stopCapturing();
  s.edit(() => s.doc.deleteText("c", 4, 3));
  s.undo.stopCapturing();
  // As Replace All makes it: from the end backwards, in one edit.
  s.edit(() => { for (const at of [10, 5]) s.doc.replaceText("a", at, at + 4, "gas"); s.doc.replaceText("a", 0, 4, "Red"); });
  assert.equal(words(s), "Red gas gas tube lights.");
  assert.deepEqual(read(s), [["Jo", "Blue", "Red"], ["Jo", "", "gas gas tube "], ["Jo", " on", ""]]);
  assert.ok(changes(s.doc).every(c => c.range));
  decide(s, changes(s.doc), "reject");
  assert.deepEqual(s.doc.paragraphs(), script());
});

type Edit = (doc: ScreenplayDoc) => unknown;
/** Edits by writers who are online together. The first one's window. */
function online(edits: [author: string, edit: Edit][], doc?: ScreenplayDoc): DocumentSession {
  const first = writer(edits[0]![0], doc), all = new Map([[edits[0]![0], first]]);
  for (const [author] of edits) if (!all.has(author)) all.set(author, writer(author, ScreenplayDoc.fromUpdate(first.doc.encodeState())));
  for (const [author, edit] of edits) {
    const s = all.get(author)!;
    s.edit(() => edit(s.doc));
    for (const other of all.values()) if (other !== s) other.doc.applyUpdate(s.doc.encodeState(), "sync");
  }
  return first;
}
/** The original comes back in a saved and in a restored draft, with Reject All and one at a time from either end. */
function rejects(s: DocumentSession, before = script()): void {
  const now = structuredClone(s.doc.paragraphs()), restored = writer();
  restoreDraft(restored, ScreenplayDoc.fromUpdate(s.doc.encodeState()));
  for (const window of [reopen(s), restored]) {
    assert.deepEqual(window.doc.paragraphs(), now);
    decide(window, changes(window.doc), "reject");
    assert.deepEqual(window.doc.paragraphs(), before);
  }
  for (const pick of [0, -1]) {
    const window = reopen(s);
    for (let left; (left = changes(window.doc)).length;) decide(window, [left.filter(c => c.range).at(pick)!], "reject");
    assert.deepEqual(window.doc.paragraphs(), before);
  }
}

const cuts: Record<string, Edit[]> = {
  "the middle of a line, then what is before and after it": [d => d.deleteText("a", 4, 1), d => d.deleteText("a", 2, 2), d => d.deleteText("a", 2, 3)],
  "the end of a line, more of its end, then its line break": [d => d.deleteText("a", 9, 3), d => d.deleteText("a", 5, 4), d => d.mergeWithPrevious("b")],
  "a line, the end of the line above, then the line below": [d => d.deleteParagraph("b"), d => d.deleteText("a", 9, 3), d => d.deleteParagraph("c")],
  "the start of a line, more of it, then all of it": [d => d.deleteText("a", 0, 2), d => d.deleteText("a", 0, 4), d => d.deleteParagraph("a")],
  "a letter, another word for the one before it, then the line": [d => d.deleteText("a", 11, 1), d => d.replaceText("a", 10, 11, " low"), d => d.deleteParagraph("a")],
  "the end of a line, the line above it, then more of its end": [d => d.deleteText("c", 5, 3), d => d.deleteRange({ paragraphId: "a", offset: 12 }, { paragraphId: "c", offset: 0 }), d => d.deleteText("a", 15, 2)],
};
for (const [name, edits] of Object.entries(cuts)) test(`cuts side by side go back in order: ${name}`, () => {
  const now = Date.now;
  try {
    rejects(online(edits.map((edit, i) => [["Jo", "Bea", "Cy"][i]!, edit])));
    // Each in a sitting of its own, by one writer.
    rejects(edits.reduce((s, edit, i) => {
      Date.now = () => now() + i * 60_000;
      s = reopen(s);
      s.edit(() => edit(s.doc));
      return s;
    }, writer()));
  } finally { Date.now = now; }
});

const around: Record<string, [string, Edit][]> = {
  "a word replaced after a co-writer cut the next one": [["Jo", d => d.deleteText("a", 0, 4)], ["Bea", d => d.deleteText("a", 0, 3)], ["Jo", d => d.insertText("a", 0, "Red")]],
  "a line replaced after a co-writer cut the next one": [["Jo", d => d.deleteParagraph("a")], ["Bea", d => d.deleteParagraph("b")], ["Jo", d => d.insertParagraph(1, { type: "action", runs: [{ text: "Rain." }] })]],
  "words cut on both sides of a co-writer's cut": [["Bea", d => d.deleteText("a", 0, 2)], ["Jo", d => d.deleteText("a", 0, 4)], ["Bea", d => d.deleteText("a", 0, 3)]],
  "lines cut on both sides of a co-writer's cut": [["Bea", d => d.deleteParagraph("a")], ["Jo", d => d.deleteParagraph("b")], ["Bea", d => d.deleteParagraph("c")]],
};
for (const [name, edits] of Object.entries(around)) test(`${name} can all be rejected`, () => rejects(online(edits)));

test("changes saved by beta 42 go back in order in a line typed in two sittings", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: script() });
  const later = ScreenplayDoc.fromUpdate(doc.encodeState());
  // The words typed later have the lower client ID, which is the order beta 42 saved deleted characters in.
  later.ydoc.clientID = 1;
  later.insertText("a", 5, "neon ");
  const before = structuredClone(later.paragraphs()) as Paragraph[];
  const s = online([["Jo", d => d.deleteText("a", 7, 4)], ["Bea", d => d.deleteParagraph("a")]], later);
  for (const [key, value] of [...s.doc.meta]) if (key.startsWith(CHANGE)) {
    const { ordered, sources, ...edit } = value as { ordered?: true; sources: number[][] };
    assert.ok(ordered);
    s.doc.meta.set(key, { ...edit, sources: [...sources].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!) });
  }
  rejects(s, before);
});

test("a cut that would join its lines to a co-writer's new one is refused until that one is decided", () => {
  const a = writer("A"), b = writer("B", ScreenplayDoc.fromUpdate(a.doc.encodeState()));
  a.edit(() => a.doc.deleteRange({ paragraphId: "a", offset: 5 }, { paragraphId: "b", offset: 1 }));
  b.edit(() => b.doc.insertParagraph(2, { type: "action", runs: [{ text: "Rain." }] }));
  a.doc.applyUpdate(b.doc.encodeState(), "sync");
  const now = structuredClone(a.doc.paragraphs()), byA = () => changes(a.doc).filter(c => c.author === "A");
  assert.throws(() => decide(a, byA(), "reject"), /passage changed/);
  assert.deepEqual(a.doc.paragraphs(), now);
  decide(a, changes(a.doc).filter(c => c.author === "B"), "reject");
  decide(a, byA(), "reject");
  assert.deepEqual(a.doc.paragraphs(), script());
});

test("a co-writer replacing the same words and both neighbours invalidates a cached review range", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 5, "neon "));
  const change = changes(doc)[0]!, first = doc.range("a").start + 4;
  assert.deepEqual(change.range, { from: first + 1, to: first + 6 });
  const before = doc.paragraphs();
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.ydoc.transact(() => {
    peer.body.delete(first, 7);
    peer.body.insert(first, " neon l", {});
  });
  doc.applyUpdate(peer.encodeState(), "sync");
  assert.deepEqual(doc.paragraphs(), before);
  const stale = changes(doc)[0]!;
  assert.equal(stale.range, undefined);
  assert.throws(() => decide(s, [change], "reject"), /passage changed/);
  assert.equal(words(s), "Blue neon lights.");
  peer.ydoc.destroy();
  s.destroy();
});

test("moving later lines down keeps review offsets without looking up every character again", () => {
  const paragraphs: Paragraph[] = Array.from({ length: 60 }, (_, i) => ({
    id: String(i), type: "action", runs: [{ text: "The ship turns." }],
  }));
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs })), { doc } = s;
  for (let i = 0; i < paragraphs.length; i++) s.edit(() => {
    if (i % 3 === 0) doc.insertText(String(i), 4, "big ");
    if (i % 3 === 1) doc.deleteText(String(i), 4, 5);
    if (i % 3 === 2) doc.replaceText(String(i), 4, 8, "ferry");
  });
  const before = changes(doc);
  const lookup = doc.itemStart.bind(doc), has = doc.meta.has.bind(doc.meta);
  let calls = 0, anchorChecks = 0;
  doc.meta.has = key => {
    if (key.startsWith("trackChanges.anchor.") || key.startsWith("trackChanges.place.")) anchorChecks++;
    return has(key);
  };
  doc.itemStart = item => { calls++; return lookup(item); };
  s.edit(() => doc.insertText("0", 5, "r"));
  const after = changes(doc);
  assert.equal(before.length, paragraphs.length);
  assert.equal(after.length, before.length);
  assert.ok(calls < 10, `looked up ${calls} items`);
  assert.ok(anchorChecks < 10, `checked ${anchorChecks} saved anchor keys`);
  for (const [i, item] of after.entries()) {
    const { from, to } = before[i]!.range!;
    assert.deepEqual(item.range, { from: from + (i === 0 ? 0 : 1), to: to + 1 });
  }
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), after);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), paragraphs);
  copy.destroy();
  s.destroy();
});

test("reviewing a writer’s earlier proposals reuses verified positions without moving a prior display", t => {
  const s = writer(), { doc } = s;
  const compare = () => assert.deepEqual(displayChanges(s), changes(doc));
  t.after(trackSession(s));
  s.edit(() => doc.deleteText("c", 1, 3));
  s.edit(() => doc.replaceText("a", 1, 3, "lue blu"));
  const drawn = displayChanges(s);
  assert.deepEqual(drawn, changes(doc));
  const snap = structuredClone(drawn);
  const calls = t.mock.method(doc.meta, "forEach");
  for (const [i, char] of [..."fog "].entries()) {
    s.edit(() => doc.insertText("a", 3 + i, char));
    const before = calls.mock.callCount();
    const list = displayChanges(s);
    assert.equal(calls.mock.callCount(), before);
    assert.deepEqual(list, changes(doc));
    assert.deepEqual(drawn, snap);
  }
  assert.notEqual(displayChanges(s).at(-1)!.range!.from, drawn.at(-1)!.range!.from);
  s.undo.stopCapturing();
  s.edit(() => doc.splitParagraph("b", 2, "character"));
  compare();
  s.undo.undo();
  compare();
  s.undo.redo();
  compare();
  const copy = reopen(s);
  assert.deepEqual(displayChanges(copy), changes(copy.doc));
});

test("later passes over a revised line keep adjacent additions in order without reading the entire review", t => {
  const s = writer(), { doc } = s;
  t.after(trackSession(s));
  s.edit(() => updateRevisionState(doc, state => {
    const set = newRevisionSet(state, { date: "12/27/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.ydoc.on("update", (u: Uint8Array) => doc.applyUpdate(u, "peer"));
  t.after(() => peer.ydoc.destroy());
  const walks = t.mock.method(doc.meta, "forEach");
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  for (let pass = 1; pass <= 6; pass++) {
    s.undo.stopCapturing();
    for (const [i, letter] of [..."now "].entries()) {
      if (i === 2) peer.insertText("slug", 5, "X");
      s.edit(() => doc.insertText("a", 5 + i, letter));
      const before = walks.mock.callCount();
      const displayed = displayChanges(s);
      assert.equal(walks.mock.callCount(), before, `pass ${pass}, letter ${i + 1}`);
      assert.equal(displayed.length, pass);
      assert.deepEqual(displayed, changes(doc));
      clock += 200;
    }
    const beforeSplit = walks.mock.callCount();
    const line = s.edit(() => doc.splitParagraph("a", 9, "action"));
    const split = displayChanges(s);
    assert.equal(walks.mock.callCount(), beforeSplit, `pass ${pass}, split before earlier additions`);
    assert.deepEqual(split, changes(doc));
    const beforeJoin = walks.mock.callCount();
    s.edit(() => doc.mergeWithPrevious(line));
    const joined = displayChanges(s);
    assert.equal(walks.mock.callCount(), beforeJoin, `pass ${pass}, rejoin earlier additions`);
    assert.deepEqual(joined, changes(doc));

    // Deleting a selection can require a fresh read. Both paths must keep the same changes.
    const end = s.edit(() => doc.splitParagraph("a", 9, "action"));
    s.edit(() => doc.deleteRange({ paragraphId: "a", offset: 9 }, { paragraphId: end, offset: 0 }));
    assert.deepEqual(displayChanges(s), changes(doc));
    clock += 3000;
  }
  assert.equal(words(s), "Blue " + "now ".repeat(6) + "lights.");
  assert.deepEqual(displayChanges(s).map(c => c.range), changes(reopen(s).doc).map(c => c.range));
});

test("withdrawing line breaks keeps each Undo record small and rejection still restores the text", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  const write = () => {
    s.undo.stopCapturing();
    s.edit(() => doc.insertText("c", 0, "x"));
    const next = s.edit(() => doc.splitParagraph("a", 5, "action"));
    s.edit(() => doc.mergeWithPrevious(next));
  };
  for (let i = 0; i < 260; i++) write();
  const withdrawn = () => traces(doc).filter(([, entry]) => entry.why === GONE).map(([, entry]) => entry.to.length);
  const sizes = withdrawn();
  assert.ok(Math.max(...sizes) <= 128, sizes.join(", "));
  assert.equal(sizes.reduce((sum, n) => sum + n, 0), 260);
  for (let i = 0; i < 8; i++) s.undo.undo();
  assert.equal(words(s, "c"), "x".repeat(252) + "It's on.");
  for (let i = 0; i < 8; i++) s.undo.redo();
  assert.deepEqual(withdrawn(), sizes);
  for (let i = 0; i < 8; i++) s.undo.undo();
  write();
  assert.equal(withdrawn().reduce((sum, n) => sum + n, 0), 253);
  assert.deepEqual(displayChanges(s), changes(doc));

  const copy = reopen(s);
  t.after(() => copy.destroy());
  assert.equal(words(copy, "c"), "x".repeat(253) + "It's on.");
  decide(copy, changes(copy.doc), "reject");
  assert.equal(words(copy, "c"), "It's on.");
  assert.equal(words(copy), "Blue lights.");
  assert.deepEqual(traces(copy.doc), []);
});

test("a peer can reject a proposal after several batches of untracked edits", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  s.edit(() => doc.insertText("a", 5, "red "));
  const peer = reopen(s);
  t.after(() => peer.destroy());
  setTracking(s, false);
  for (let i = 0; i < 270; i++) {
    s.edit(() => doc.insertText("c", i, "x"));
    const next = s.edit(() => doc.splitParagraph("a", 0, "action"));
    s.edit(() => doc.mergeWithPrevious(next));
  }
  assert.ok(traces(doc).length > 1);
  peer.doc.applyUpdate(Y.encodeStateAsUpdate(doc.ydoc, Y.encodeStateVector(peer.doc.ydoc)), "peer");
  assert.deepEqual(changes(peer.doc), changes(doc));
  assert.equal(words(peer, "c"), "x".repeat(270) + "It's on.");
  decide(peer, changes(peer.doc), "reject");
  doc.applyUpdate(Y.encodeStateAsUpdate(peer.doc.ydoc, Y.encodeStateVector(doc.ydoc)), "peer");
  assert.deepEqual(doc.toScript(), peer.doc.toScript());
  assert.equal(words(s), "Blue lights.");
  assert.equal(words(s, "c"), "x".repeat(270) + "It's on.");
  assert.deepEqual(traces(doc), []);
});

test("earlier review records share unchanged character spans without changing on a later join", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  const at = doc.bodyIndex({ paragraphId: "a", offset: 0 });
  const first = textAt(doc, at, 1);
  const key = traceNew(doc, first, s.id)!;
  const before = traces(doc).find(([name]) => name === key)![1].to;
  traceNew(doc, textAt(doc, at + 3, 1), s.id);
  const next = traces(doc).find(([name]) => name === key)![1].to;
  assert.equal(next.length, 2);
  assert.equal(next[0], before[0]);
  assert.ok(Object.isFrozen(next[0]));
  assert.notEqual(first[0], before[0]);
  assert.equal(Object.isFrozen(first[0]), false);

  const joined = joinTyped(doc, [...next, ...textAt(doc, at + 1, 2)]);
  assert.deepEqual(joined, textAt(doc, at, 4));
  assert.deepEqual(before, first);
  assert.deepEqual(next, [...first, ...textAt(doc, at + 3, 1)]);
  const copy = ScreenplayDoc.fromUpdate(doc.encodeState());
  assert.deepEqual(traces(copy), traces(doc));
  copy.ydoc.destroy();
});

test("a new line carries earlier additions through more typing, Undo and rejection", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  s.edit(() => doc.insertText("a", 5, "neon "));
  s.undo.stopCapturing();
  const tail = s.edit(() => doc.splitParagraph("a", 5, "action"));
  assert.equal(words(s, tail), "neon lights.");
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.stopCapturing();
  s.edit(() => doc.insertText(tail, 2, "w "));
  assert.deepEqual(displayChanges(s), changes(doc));
  assert.equal(words(s, tail), "new on lights.");
  s.undo.undo();
  assert.equal(words(s, tail), "neon lights.");
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.redo();
  assert.deepEqual(displayChanges(s), changes(doc));
  decide(s, displayChanges(s), "reject");
  assert.equal(words(s), "Blue lights.");
  assert.equal(doc.has(tail), false);
  assert.deepEqual(changes(doc), []);
});

test("a reopened review keeps earlier additions, cuts and replacements on untouched lines", t => {
  const paragraphs = Array.from({ length: 301 }, (_, i): Paragraph => ({
    id: "line" + i, type: "action", runs: [{ text: "Blue lights along the road." }],
  }));
  const old = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  t.after(() => old.destroy());
  for (let i = 1; i <= 300; i++) {
    const id = "line" + i;
    if (i % 3 === 1) old.edit(() => old.doc.insertText(id, 5, "and red "));
    else if (i % 3 === 2) old.edit(() => old.doc.deleteText(id, 5, 3));
    else old.edit(() => old.doc.replaceText(id, 5, 11, "clouds"));
  }
  old.edit(() => updateRevisionState(old.doc, state => {
    const set = newRevisionSet(state, { date: "12/27/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  t.after(trackSession(s));
  const lookups = t.mock.method(doc, "itemStart");
  const opened = displayChanges(s);
  assert.equal(opened.length, 300);
  const visits = lookups.mock.callCount();
  assert.ok(visits <= 600, `looked up 600 live endpoints ${visits} times`);
  lookups.mock.restore();
  assert.deepEqual(opened, changes(doc));
  const walks = t.mock.method(doc.meta, "forEach");
  s.edit(() => doc.insertText("line0", 2, "u"));
  const afterEdit = walks.mock.callCount();
  const first = displayChanges(s), snapshot = structuredClone(first);
  assert.equal(walks.mock.callCount(), afterEdit);
  assert.deepEqual(first, changes(doc));
  for (const [i, char] of [..."nder"].entries()) {
    s.edit(() => doc.insertText("line0", 3 + i, char));
    const before = walks.mock.callCount();
    const displayed = displayChanges(s);
    assert.equal(walks.mock.callCount(), before);
    assert.deepEqual(displayed, changes(doc));
  }
  assert.deepEqual(first, snapshot);
  assert.equal(displayChanges(s).at(-1)!.range!.from, first.at(-1)!.range!.from + 4);

  // A letter inside an old addition changes its anchors even if its paragraph ID stays put.
  s.edit(() => doc.insertText("line1", 6, "X"));
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.undo();
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.redo();
  assert.deepEqual(displayChanges(s), changes(doc));
});

test("typing around a saved cut or inside an earlier addition checks only the affected anchors", t => {
  const old = writer("Jo");
  t.after(() => old.destroy());
  old.edit(() => old.doc.deleteText("a", 5, 3));
  old.edit(() => old.doc.insertText("c", 2, "never "));
  old.edit(() => old.doc.insertText("b", 1, "lex"));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  const opened = displayChanges(s), saved = structuredClone(opened);
  assert.equal(opened.length, 3);
  const walks = t.mock.method(doc.meta, "forEach");
  const check = () => {
    const before = walks.mock.callCount();
    const list = displayChanges(s);
    assert.equal(walks.mock.callCount(), before);
    assert.deepEqual(list, changes(doc));
    return list;
  };
  for (const id of ["a", "c", "b"]) {
    const offset = id === "a" ? 1 : 3;
    for (const [i, text] of [..."test"].entries()) {
      s.edit(() => doc.insertText(id, offset + i, text));
      check();
    }
  }
  assert.deepEqual(check().filter(c => !c.range).map(c => c.added).sort(), ["lex", "never "]);
  assert.deepEqual(opened, saved);
  s.undo.undo();
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.redo();
  assert.deepEqual(displayChanges(s), changes(doc));
  const copy = reopen(s);
  t.after(() => copy.destroy());
  assert.deepEqual(displayChanges(copy), changes(doc));
  copy.edit(() => copy.doc.insertText("a", 2, "y"));
  assert.deepEqual(displayChanges(copy), changes(copy.doc));
});

test("an open review checks only the affected anchors while Return is still on screen", t => {
  const old = writer("Elle");
  t.after(() => old.destroy());
  old.edit(() => old.doc.deleteText("a", 6, 2));
  old.edit(() => old.doc.insertText("b", 1, "lex"));
  old.edit(() => old.doc.insertText("c", 2, "never "));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  const original = displayChanges(s), saved = structuredClone(original);
  const walks = t.mock.method(doc.meta, "forEach");
  const check = () => {
    const start = walks.mock.callCount();
    const shown = displayChanges(s);
    assert.equal(walks.mock.callCount() - start, 0);
    assert.deepEqual(shown, changes(doc));
    return shown;
  };
  for (const id of ["a", "b", "c"]) {
    s.edit(() => doc.insertText(id, 1, "X"));
    check();
    const next = s.edit(() => doc.splitParagraph(id, 2, "action"));
    const split = check();
    assert.ok(split.some(c => c.breaks.includes(next) && c.range));
    s.edit(() => doc.mergeWithPrevious(next));
    check();
  }
  assert.deepEqual(original, saved);
  const line = s.edit(() => doc.splitParagraph("c", 1, "action"));
  check();
  s.edit(() => doc.insertText(line, 0, "By the pier. "));
  assert.deepEqual(displayChanges(s), changes(doc));
  s.undo.undo();
  assert.deepEqual(displayChanges(s), changes(doc));
});

test("cancelling a new line restores the saved review without walking every record", t => {
  const old = writer("Elle");
  t.after(() => old.destroy());
  old.edit(() => old.doc.deleteText("a", 5, 2));
  old.edit(() => old.doc.insertText("c", 2, "never "));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  displayChanges(s);
  s.edit(() => doc.insertText("a", 2, "n"));
  const before = displayChanges(s);
  const next = s.edit(() => doc.splitParagraph("a", 3, "action"));
  assert.deepEqual(displayChanges(s), changes(doc));
  s.edit(() => doc.mergeWithPrevious(next));
  const walks = t.mock.method(doc.meta, "forEach");
  const restored = displayChanges(s);
  assert.equal(walks.mock.callCount(), 0);
  assert.deepEqual(restored, before);
  assert.deepEqual(restored, changes(doc));

  const peer = reopen(s);
  t.after(() => peer.destroy());
  const other = s.edit(() => doc.splitParagraph("a", 3, "action"));
  peer.edit(() => peer.doc.insertText("b", 1, "lex"));
  doc.applyUpdate(peer.doc.encodeState(), "peer");
  s.edit(() => doc.mergeWithPrevious(other));
  const list = displayChanges(s);
  assert.deepEqual(list, changes(doc));
  assert.equal(list.length, before.length + 1);
});

test("a relay update can add to an already reopened review", t => {
  const original = writer("May");
  t.after(() => original.destroy());
  original.edit(() => original.doc.deleteText("c", 2, 2));
  const s = reopen(original), { doc } = s;
  t.after(() => s.destroy());
  s.edit(() => doc.insertText("b", 2, "X"));
  assert.equal(displayChanges(s).length, 2);
  s.edit(() => doc.insertText("b", 3, "Y"));
  assert.deepEqual(displayChanges(s), changes(doc));
  const peer = writer("Lee", ScreenplayDoc.fromUpdate(doc.encodeState()));
  t.after(() => peer.destroy());
  peer.edit(() => peer.doc.insertText("a", 6, "dim "));
  doc.applyUpdate(peer.doc.encodeState(), "peer");
  assert.equal(displayChanges(s).length, 3);
  s.edit(() => doc.insertText("b", 4, "Z"));
  const displayed = displayChanges(s);
  assert.deepEqual(displayed, changes(doc));
  decide(s, [displayed[0]!], "reject");
  assert.equal(words(s), "Blue lights.");
  assert.deepEqual(displayChanges(s), changes(doc));
});

test("the display includes another writer after a relay update and a decision", () => {
  const a = writer(), { doc } = a;
  const b = writer("Clara", ScreenplayDoc.fromUpdate(doc.encodeState()));
  a.edit(() => doc.insertText("a", 6, "two "));
  const earlier = displayChanges(a);
  assert.equal(earlier.length, 1);
  b.edit(() => b.doc.insertText("c", 3, "surely "));
  doc.applyUpdate(b.doc.encodeState(), "peer");
  assert.deepEqual(displayChanges(a), changes(doc));
  a.edit(() => doc.insertText("b", 1, "T"));
  const seen = displayChanges(a);
  assert.deepEqual(seen, changes(doc));
  assert.deepEqual(seen.map(c => c.author), ["Jo", "Jo", "Clara"]);
  decide(a, [seen.at(-1)!], "reject");
  assert.deepEqual(displayChanges(a), changes(doc));
  assert.equal(words(a, "c"), "It's on.");
  assert.equal(earlier.length, 1);
  a.undo.undo();
  assert.deepEqual(displayChanges(a), changes(doc));
});

test("typing among proposed cuts and additions follows the active line and shifts later proposals", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const paragraphs: Paragraph[] = Array.from({ length: 125 }, (_, i) => ({
    id: String(i), type: "action", runs: [{ text: "The ship turns." }],
  }));
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs })), { doc } = s;
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(doc, state => {
    const set = newRevisionSet(state, { date: "12/19/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  for (const [i, p] of paragraphs.entries()) s.edit(() => {
    if (i % 4 === 0) doc.deleteText(p.id, 4, 4);
    else if (i % 4 === 3) doc.replaceText(p.id, 4, 8, "boat");
    else doc.insertText(p.id, 4, "old ");
  });
  s.undo.stopCapturing();
  const before = changes(doc);
  const readLine = doc.linePosition.bind(doc);
  let unrelated = 0;
  doc.linePosition = id => {
    if (id !== "61") unrelated++;
    return readLine(id);
  };
  // Warm the proposal list even if the first key starts a new typing run.
  s.edit(() => doc.insertText("61", 8, "b"));
  s.edit(() => doc.insertText("61", 9, "l"));
  unrelated = 0;
  for (const [i, char] of [..."ue "].entries()) s.edit(() => doc.insertText("61", 10 + i, char));
  doc.linePosition = readLine;
  assert.equal(unrelated, 0);
  assert.equal(words(s, "61"), "The old blue ship turns.");
  s.edit(() => doc.insertText("122", 6, "d"));
  const actual = changes(doc);
  assert.equal(actual.length, before.length);
  assert.equal(actual[122]!.added, "oldd ");
  assert.equal(actual[61]!.added, "old blue ");
  assert.equal(actual[100]!.range!.from, before[100]!.range!.from + 5);
  assert.equal(actual[100]!.range!.from, actual[100]!.range!.to);
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), actual);
  assert.ok(s.undo.undo());
  // Redo creates new character IDs for the same proposed words.
  const proposals = (list: ReturnType<typeof changes>) => list.map(({ id, added, range }) => ({ id, added, range }));
  assert.deepEqual(proposals(changes(doc)), proposals(before));
  assert.ok(s.undo.redo());
  assert.deepEqual(proposals(changes(doc)), proposals(actual));
  stop();
  copy.destroy();
  s.destroy();
});

test("typing into an earlier cut keeps the original words and a change of writer starts a new proposal", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: script() });
  const s = new DocumentSession(doc);
  let author = "Jo";
  const stop = watchChanges(s, () => author);
  setTracking(s, true);
  s.edit(() => doc.deleteText("a", 5, 6));
  s.edit(() => doc.insertText("c", 0, "Wait. "));
  s.edit(() => doc.insertText("a", 5, "s"));
  s.edit(() => doc.insertText("a", 6, "ky"));
  author = "Sam";
  s.edit(() => doc.insertText("a", 8, "line"));
  assert.deepEqual(read(s), [["Jo", "lights", "sky"], ["Sam", "", "line"], ["Jo", "", "Wait. "]]);
  author = "Jo";
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText("a", 0, "A ");
  doc.applyUpdate(peer.encodeState(), "peer");
  s.edit(() => doc.insertText("a", 7, "evening "));
  assert.deepEqual(read(s), [["Jo", "lights", "evening sky"], ["Sam", "", "line"], ["Jo", "", "Wait. "]]);
  assert.equal(words(s), "A Blue evening skyline.");
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), changes(doc));
  decide(copy, changes(copy.doc), "reject");
  assert.equal(words(copy), "A Blue lights.");
  assert.equal(words(copy, "c"), "It's on.");
  copy.destroy();
  peer.ydoc.destroy();
  stop();
  s.destroy();
});

test("corrections, Return, Backspace and Tab leave proposals on other lines alone", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const paragraphs: Paragraph[] = Array.from({ length: 120 }, (_, i) => ({
    id: String(i), type: "action", runs: [{ text: "The ship turns." }],
  }));
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs })), { doc } = s;
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(doc, state => {
    const set = newRevisionSet(state, { date: "12/27/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  for (const [i, p] of paragraphs.entries()) {
    if (i === 60) continue;
    s.edit(() => i % 2 ? doc.deleteText(p.id, 4, 2) : doc.insertText(p.id, 4, "old "));
  }
  s.undo.stopCapturing();
  const before = changes(doc);
  s.edit(() => doc.insertText("60", 4, "cold "));
  const line = doc.linePosition.bind(doc);
  let reads = 0;
  doc.linePosition = id => {
    if (id === "10" || id === "111") reads++;
    return line(id);
  };
  for (let i = 8; i >= 4; i--) s.edit(() => doc.deleteText("60", i, 1));
  for (let i = 7; i >= 4; i--) s.edit(() => doc.deleteText("60", i, 1));
  s.edit(() => doc.insertText("60", 4, "ferry"));
  for (const at of [6, 10]) {
    const next = s.edit(() => doc.splitParagraph("60", at));
    s.edit(() => doc.mergeWithPrevious(next));
  }
  for (const type of ["character", "dialogue", "action"] as const) s.edit(() => doc.setType("60", type));
  s.edit(() => doc.insertText("112", 5, "no "));
  doc.linePosition = line;
  assert.equal(reads, 0, "unrelated lines should keep their positions");
  assert.equal(words(s, "60"), "The ferry turns.");
  assert.equal(words(s, "112"), "The ono ld ship turns.");
  const current = changes(doc);
  assert.equal(current.length, 120);
  assert.deepEqual(read(s)[60], ["Jo", "ship", "ferry"]);
  assert.equal(current[111]!.range!.from, before[110]!.range!.from + 1);
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), current);
  assert.ok(s.undo.undo());
  assert.equal(words(s, "60"), "The ship turns.");
  assert.ok(s.undo.redo());
  assert.equal(words(s, "60"), "The ferry turns.");
  copy.destroy();
  stop();
  s.destroy();
});

test("typing after a co-writer inserts on another line keeps the writer’s earlier positions", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const s = writer(), { doc } = s;
  const stop = trackSession(s);
  s.edit(() => doc.deleteText("a", 5, 6));
  s.edit(() => doc.insertText("c", 5, "really "));
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  const before = changes(doc);
  const line = doc.linePosition.bind(doc);
  let visits = 0;
  doc.linePosition = id => {
    if (id === "a") visits++;
    return line(id);
  };
  s.undo.clear();
  for (const [i, text] of ["C", "D", "E"].entries()) {
    peer.insertText("b", i, text);
    const packet = Y.encodeStateAsUpdate(peer.ydoc, Y.encodeStateVector(doc.ydoc));
    doc.applyUpdate(packet, "peer");
    doc.applyUpdate(packet, "peer");
    s.edit(() => doc.insertText("c", 5 + i, text));
  }
  doc.linePosition = line;
  assert.equal(visits, 0);
  assert.equal(words(s, "b"), "CDEASH");
  const now = changes(doc);
  assert.equal(now.length, 2);
  assert.deepEqual(now[0], before[0]);
  assert.equal(now[1]!.range!.from, before[1]!.range!.from + 3);
  assert.equal(now[1]!.added, "CDEreally ");
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), now);
  decide(copy, changes(copy.doc), "reject");
  assert.equal(words(copy), "Blue lights.");
  assert.equal(words(copy, "b"), "CDEASH");
  assert.equal(words(copy, "c"), "It's on.");
  copy.destroy();
  peer.ydoc.destroy();
  stop();
  s.destroy();
});

test("a co-writer’s first revised letter and later typing on another line leave earlier cuts in place", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const s = writer(), { doc } = s;
  const stop = trackSession(s);
  s.edit(() => updateRevisionState(doc, state => {
    const set = newRevisionSet(state, { date: "12/27/26" });
    return { sets: [set], currentSetId: set.id, tracking: true };
  }));
  s.edit(() => doc.deleteText("a", 5, 6));
  s.edit(() => doc.insertText("c", 5, "really "));
  const peer = writer("Sam", ScreenplayDoc.fromUpdate(doc.encodeState())), leave = trackSession(peer);
  const packets: Uint8Array[] = [];
  peer.doc.ydoc.on("update", packet => packets.push(packet));
  const type = (i: number, letter: string) => {
    peer.edit(() => peer.doc.insertText("b", i, letter));
    for (const packet of packets.splice(0)) doc.applyUpdate(packet, "peer");
    s.edit(() => doc.insertText("c", 5 + i, letter));
  };
  const line = doc.linePosition.bind(doc);
  let visits = 0;
  doc.linePosition = id => {
    if (id === "a") visits++;
    return line(id);
  };
  type(0, "A");
  type(1, "B");
  type(2, "C");
  doc.linePosition = line;
  assert.equal(visits, 0);
  assert.deepEqual(read(s), [["Jo", "lights", ""], ["Sam", "", "ABC"], ["Jo", "", "ABCreally "]]);
  peer.doc.applyUpdate(doc.encodeState(), "merge");
  assert.deepEqual(changes(peer.doc), changes(doc));
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), changes(doc));
  copy.destroy();
  leave();
  peer.destroy();
  stop();
  s.destroy();
});

test("a co-writer inserting inside a pending change forces the next key to read the anchors again", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("c", 5, "really "));
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText("c", 7, "z");
  doc.applyUpdate(peer.encodeState(), "peer");
  s.edit(() => doc.insertText("c", 8, "x"));
  assert.equal(words(s, "c"), "It's rezxally on.");
  const list = changes(doc);
  assert.equal(list.length, 2);
  assert.equal(list.find(item => item.added === "really ")!.range, undefined);
  const current = list.find(item => item.added === "x")!;
  assert.ok(current.range);
  decide(s, [current], "reject");
  assert.equal(words(s, "c"), "It's rezally on.");
  peer.ydoc.destroy();
  s.destroy();
});

test("an incoming insertion and a review decision in one packet leave the accepted text alone", t => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("c", 5, "really "));
  const peer = writer("Sam", ScreenplayDoc.fromUpdate(doc.encodeState()));
  decide(peer, changes(peer.doc), "accept");
  setTracking(peer, false);
  peer.edit(() => peer.doc.insertText("b", 0, "M"));
  setTracking(peer, true);
  doc.applyUpdate(Y.encodeStateAsUpdate(peer.doc.ydoc, Y.encodeStateVector(doc.ydoc)), "peer");
  s.edit(() => doc.insertText("c", 5, "yes, "));
  assert.deepEqual(read(s), [["Jo", "", "yes, "]]);
  decide(s, changes(doc), "reject");
  assert.equal(words(s, "b"), "MASH");
  assert.equal(words(s, "c"), "It's really on.");
  peer.destroy();
  s.destroy();
});

test("a second write during proposal tracking can replace a word without changing its length", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 5, "neon "));
  let changed = false;
  const replace = (event: Y.YMapEvent<unknown>) => {
    if (changed || ![...event.keysChanged].some(key => key.startsWith(CHANGE))) return;
    changed = true;
    s.followEdit(() => {
      doc.deleteText("a", 5, 5);
      doc.insertText("a", 5, "pink ");
    });
  };
  doc.meta.observe(replace);
  s.edit(() => doc.insertText("c", 0, "Yes. "));
  doc.meta.unobserve(replace);
  assert.ok(changed);
  assert.equal(changes(doc).find(edit => edit.added === "neon ")!.range, undefined);
  s.edit(() => doc.insertText("a", 7, "x"));
  assert.equal(words(s), "Blue pixnk lights.");
  assert.deepEqual(read(s).map(row => row[2]).sort(), ["Yes. ", "neon ", "x"]);
  const copy = reopen(s);
  assert.deepEqual(changes(doc), changes(copy.doc));
  copy.destroy();
  s.destroy();
});

test("reviewing tracked Returns leaves earlier paragraphs alone and distinguishes soft breaks", () => {
  const s = writer(), { doc } = s;
  const lines: string[] = [];
  let id = "c";
  for (let i = 0; i < 12; i++) {
    s.edit(() => { id = doc.splitParagraph(id, words(s, id).length); });
    lines.push(id);
    s.edit(() => doc.insertText(id, 0, "One two."));
    s.edit(() => doc.replaceText(id, 3, 4, "\n"));
  }
  const paragraphs = doc.paragraphs.bind(doc);
  let earlier = 0;
  doc.paragraphs = () => new Proxy(paragraphs(), {
    get(target, key, receiver) {
      if (key === "0") earlier++;
      return Reflect.get(target, key, receiver);
    },
  });
  const pending = changes(doc);
  doc.paragraphs = paragraphs;
  assert.equal(earlier, 0);
  assert.deepEqual(pending.map(c => c.breaks), lines.map(id => [id]));
  for (const [i, change] of pending.entries()) {
    assert.equal(change.added, "\nOne\ntwo.");
    assert.equal(change.range?.from, doc.range(lines[i]!).start - 1);
  }
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), pending);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), script());
  copy.destroy();
  s.destroy();
});

test("a tracked line follows text above it but a co-writer can still change it", () => {
  const s = writer(), { doc } = s;
  let id = "c";
  for (let i = 0; i < 20; i++) {
    s.edit(() => { id = doc.splitParagraph(id, words(s, id).length); });
    s.edit(() => doc.insertText(id, 0, "We wait."));
  }
  const before = changes(doc);
  assert.equal(before.length, 20);
  const lookup = doc.itemStart.bind(doc);
  let calls = 0;
  doc.itemStart = item => { calls++; return lookup(item); };
  s.edit(() => doc.insertText("a", 5, "neon "));
  const after = changes(doc).slice(1);
  doc.itemStart = lookup;
  assert.ok(calls < 10, `looked up ${calls} items while writing above tracked lines`);
  for (const [i, change] of after.entries()) {
    const { from, to } = before[i]!.range!;
    assert.deepEqual(change.range, { from: from + 5, to: to + 5 });
  }
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText(id, 3, "still ");
  doc.applyUpdate(peer.encodeState(), "sync");
  assert.equal(changes(doc).at(-1)!.range, undefined);
  assert.throws(() => decide(s, [after.at(-1)!], "reject"), /passage changed/);
  assert.equal(words(s, id), "We still wait.");
  const copy = reopen(s);
  assert.deepEqual(changes(copy.doc), changes(doc));
  copy.destroy();
  peer.ydoc.destroy();
  s.destroy();
});

test("Reject All removes consecutive proposals together and preserves the words between passages", t => {
  const s = writer(), { doc } = s;
  for (let id of ["a", "c"]) {
    for (let i = 0; i < 12; i++) {
      s.edit(() => { id = doc.splitParagraph(id, words(s, id).length); });
      s.edit(() => doc.insertText(id, 0, "We wait.", { italic: true }));
    }
  }
  const before = changes(doc), proposed = doc.paragraphs();
  assert.equal(before.length, 24);
  const batches = t.mock.method(doc, "replaceFragments");
  decide(s, before.toReversed(), "reject");
  assert.deepEqual(batches.mock.calls.map(call => call.arguments[0].length), [2]);
  assert.deepEqual(doc.paragraphs(), script());
  assert.deepEqual(changes(doc), []);
  s.undo.undo();
  assert.deepEqual(doc.paragraphs(), proposed);
  assert.deepEqual(changes(doc).map(c => c.added), before.map(c => c.added));
  const copy = reopen(s);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), script());
  s.undo.redo();
  assert.deepEqual(doc.paragraphs(), script());
  assert.deepEqual(changes(doc), []);
  copy.destroy();
  s.destroy();
});

test("two ranked cuts at the same gap keep their order around another writer's cut", () => {
  const cut = (doc: ScreenplayDoc) => doc.deleteText("a", 1, 1);
  const s = online([["Jo", cut], ["Bea", cut], ["Cy", cut]]);
  const { doc } = s, list = changes(doc);
  assert.deepEqual(list.map(c => fragmentText(c.removed)), ["l", "u", "e"]);
  // A move gave the outside cuts new places. The middle one arrived separately.
  const gap = doc.range("a").start + 1;
  const start = anchor(doc, gap, -1), end = anchor(doc, gap, 1);
  for (const [i, edit] of list.entries()) {
    retie(doc, edit, { start, end, left: start, right: end, rank: i === 1 ? undefined : 2 - i });
  }
  const order = (session: DocumentSession) => changes(session.doc).map(c => fragmentText(c.removed));
  for (const session of [s, reopen(s)]) {
    assert.deepEqual(order(session), ["e", "u", "l"]);
    // Their ranks disagree with the source text. A bulk rejection must
    // still refuse to put the letters back in a different order.
    assert.throws(() => decide(session, changes(session.doc), "reject"), /overlapping edits/);
    assert.equal(words(session), "B lights.");
    assert.deepEqual(order(session), ["e", "u", "l"]);
    session.destroy();
  }
});

test("a later placement overrides a cached proposal even when the paragraph is unchanged", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 5, "neon "));
  const shown = changes(doc)[0]!;
  retie(doc, shown, { rank: 2 });
  const current = changes(doc)[0]!;
  assert.notEqual(current.revision, shown.revision);
  assert.equal(current.rank, 2);
  assert.deepEqual(current.range, shown.range);
  assert.throws(() => decide(s, [shown], "reject"), /change was updated/);
  assert.equal(words(s), "Blue neon lights.");
  decide(s, [current], "reject");
  assert.equal(words(s), "Blue lights.");
  s.destroy();
});

test("a reused review anchor follows its character through splits, merges, Undo and open copies", () => {
  const s = writer(), { doc } = s;
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  const offset = doc.range("a").start + 2;
  const left = anchor(doc, offset, -1), right = anchor(doc, offset, 1);
  const check = (copy: ScreenplayDoc) => {
    for (const key of [left, right]) {
      const expected = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Uint8Array.from(key)), copy.ydoc);
      assert.equal(position(copy, key, true), expected?.index);
    }
  };
  check(doc);
  // The two files now have different item boundaries and offsets for the same character IDs.
  s.edit(() => doc.insertText("a", 2, "ink"));
  check(doc);
  check(peer);
  check(doc);
  assert.equal(position(doc, right, true), offset + 3);
  assert.equal(position(doc, left, true), offset);
  s.undo.undo();
  check(doc);
  s.undo.redo();
  check(doc);
  check(peer);
  // A damaged or reassigned array must never return the last position read from it.
  right.splice(0, right.length, ...anchor(doc, doc.range("c").end, -1));
  assert.equal(position(doc, right, true), doc.range("c").end);
  right.length = 0;
  assert.equal(position(doc, right, true), undefined);
  peer.ydoc.destroy();
  s.destroy();
});

test("checking a reopened review before the first Undo leaves the saved draft and its history alone", t => {
  const paragraphs = Array.from({ length: 301 }, (_, i): Paragraph => ({
    id: "line" + i, type: "action", runs: [{ text: "The car drives around the corner. ".repeat(2) }],
  }));
  const old = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  t.after(() => old.destroy());
  for (const { id } of paragraphs.slice(0, 300)) old.edit(() => old.doc.replaceText(id, 4, 7, "truck"));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  const before = doc.encodeState(), opened = displayChanges(s);
  assert.equal(opened.length, 300);
  for (const edit of opened) prepareReviewAnchor(doc, edit);
  assert.deepEqual(doc.encodeState(), before);
  assert.equal(s.undo.undoStack.length, 0);

  s.edit(() => doc.insertText("line300", 4, "red "));
  const calls = t.mock.method(doc, "relativePosition");
  s.undo.undo();
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(displayChanges(s), opened);
  assert.deepEqual(changes(doc), opened);
  s.undo.redo();
  assert.deepEqual(displayChanges(s), changes(doc));
});

test("deciding one saved proposal keeps the verified positions on untouched lines", t => {
  const paragraphs = Array.from({ length: 64 }, (_, i): Paragraph => ({
    id: "row" + i, type: "action", runs: [{ text: "A cab waits." }],
  }));
  const draft = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs }));
  t.after(() => draft.destroy());
  for (const { id } of paragraphs) draft.edit(() => draft.doc.replaceText(id, 2, 5, "train"));
  for (const action of ["accept", "reject"] as const) {
    const s = reopen(draft), { doc } = s;
    t.after(() => s.destroy());
    const list = displayChanges(s);
    assert.equal(list.length, paragraphs.length);
    for (const edit of list) prepareReviewAnchor(doc, edit);
    const lookups = t.mock.method(doc, "itemStart");
    decide(s, [list[30]!], action);
    assert.ok(lookups.mock.callCount() < 30, action + " resolved " + lookups.mock.callCount() + " character positions");
    lookups.mock.restore();
    assert.equal(words(s, "row30"), action === "accept" ? "A train waits." : "A cab waits.");
    assert.deepEqual(changes(doc).map(item => item.id), list.filter((_, i) => i !== 30).map(item => item.id));
    s.undo.undo();
    assert.deepEqual(read(s), read(draft));
    s.undo.redo();
    const peer = reopen(s);
    t.after(() => peer.destroy());
    assert.deepEqual(changes(peer.doc), changes(doc));
    assert.deepEqual(peer.doc.paragraphs(), doc.paragraphs());
  }
});

test("missing character IDs in a review record do not interrupt Undo", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  s.edit(() => doc.deleteText("a", 5, 1));
  const [cut] = changes(doc);
  assert.ok(cut?.sources);
  const key = CHANGE + "partial";
  for (const sources of [Array(1), [Array(3)]]) {
    doc.meta.set(key, { ...(doc.meta.get(CHANGE + cut.id) as object), id: "partial", sources });
    assert.deepEqual(changes(doc), [cut]);
  }
  s.undo.stopCapturing();
  s.edit(() => doc.insertText("c", 0, "Now "));
  s.undo.undo();
  assert.deepEqual(changes(doc), [cut]);
  assert.equal(words(s, "c"), "It's on.");
});

test("checking the remaining cuts reads an older move once and counts only the part restored", t => {
  const paragraphs: Paragraph[] = Array.from({ length: 128 }, (_, i) => ({
    id: "l" + i, type: "action", runs: [{ text: "The bell rings." }],
  }));
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs })), { doc } = s;
  t.after(() => s.destroy());
  for (const { id } of paragraphs) s.edit(() => doc.deleteText(id, 4, 5));
  const [first, second] = changes(doc);
  const [client, clock, length] = first!.sources![0]!;
  const [other, start] = second!.sources![0]!;
  assert.equal(length, 5);

  // Earlier files record the characters taken by a scene move without the copy.
  const taken = [client, clock + 2, 3];
  doc.meta.set(MOVE_KNOWLEDGE_PREFIX + client, [{ sv: "AA==", at: 0, spans: [], chars: [taken, [other, start, 1]] }]);
  let reads = 0;
  Object.defineProperty(taken, "1", { get: () => { reads++; return clock + 2; }, configurable: true });
  const partial = changes(doc);
  assert.equal(partial.length, paragraphs.length);
  assert.equal(partial.find(c => c.id === first!.id)?.conflict, true);
  assert.equal(partial.find(c => c.id === second!.id)?.conflict, true);
  assert.ok(reads > 0 && reads < 20, `read the same restored span ${reads} times`);

  // A rejection also restored the first three letters, including one
  // already covered by the move. Count that letter only once.
  trace(doc, [[client, clock, 3]], textAt(doc, doc.bodyIndex({ paragraphId: "l0", offset: 0 }), 3), HOME);
  const complete = changes(doc);
  assert.equal(complete.find(c => c.id === first!.id)?.kept, true);
  assert.equal(complete.find(c => c.id === second!.id)?.conflict, true);
  assert.equal(complete.filter(c => c.kept || c.conflict).length, 2);
});

test("reading a cut checks for scene moves only when a record could restore the text", t => {
  const s = writer(), { doc } = s;
  t.after(() => s.destroy());
  s.edit(() => doc.deleteText("a", 5, 1));
  const scans = t.mock.method(doc.meta, "entries");
  const [cut] = changes(doc);
  assert.ok(cut?.sources);
  assert.equal(fragmentText(cut.removed), "l");
  assert.equal(scans.mock.callCount(), 0);

  // An incoming copy of that character changes the answer even if no
  // new proposal was added.
  const at = doc.bodyIndex({ paragraphId: "a", offset: 1 });
  trace(doc, cut.sources, textAt(doc, at, 1), HOME);
  assert.equal(changes(doc)[0]?.kept, true);
  const fresh = reopen(s);
  t.after(() => fresh.destroy());
  assert.deepEqual(changes(fresh.doc), changes(doc));
});

test("Undo follows verified anchors in untouched paragraphs and checks identical replacement text again", t => {
  const old = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
    script()[0]!,
    ...Array.from({ length: 80 }, (_, i): Paragraph => ({
      id: "lead" + i, type: "action", runs: [{ text: "A car passes in the rain. ".repeat(6) }],
    })),
    { id: "before", type: "action", runs: [{ text: "They run outside." }] }, ...script().slice(1),
  ] }));
  t.after(() => old.destroy());
  old.edit(() => old.doc.insertText("a", 5, "street "));
  const s = reopen(old), { doc } = s;
  t.after(() => s.destroy());
  const first = displayChanges(s)[0]!;
  s.edit(() => doc.insertText("before", 5, "all "));
  s.undo.undo();
  s.undo.redo();
  const at = first.range!.from;
  assert.equal(changes(doc).find(e => e.id === first.id)?.range?.from, at + 4);
  const itemStart = doc.itemStart.bind(doc);
  let visits = 0;
  doc.itemStart = item => {
    const start = itemStart(item);
    if (start !== undefined && start >= doc.range("a").start && start < doc.range("a").end) visits++;
    return start;
  };
  s.undo.undo();
  assert.equal(visits, 0);
  doc.itemStart = itemStart;
  assert.deepEqual(displayChanges(s), [first]);
  assert.deepEqual(changes(doc), [first]);

  // Same words, new character IDs. The old anchors no longer point into the word.
  const peer = reopen(s);
  t.after(() => peer.destroy());
  const prior = doc.linePosition("a")!.key;
  peer.doc.replaceText("a", 5, 12, "street ");
  Y.applyUpdate(doc.ydoc, peer.doc.encodeState());
  assert.equal(words(s), "Blue street lights.");
  assert.notEqual(doc.linePosition("a")!.key, prior);
  const copy = reopen(s);
  t.after(() => copy.destroy());
  assert.deepEqual(changes(doc), changes(copy.doc));
  assert.deepEqual(displayChanges(s), changes(copy.doc));
  s.edit(() => doc.insertText("c", 4, " off"));
  s.undo.undo();
  const after = reopen(s);
  t.after(() => after.destroy());
  assert.deepEqual(changes(doc), changes(after.doc));
  assert.deepEqual(changes(doc)[0]?.range, first.range);
  decide(after, changes(after.doc), "reject");
  assert.deepEqual(after.doc.paragraph("a"), script()[1]);
});

test("repeated Undo keeps unchanged review anchors and refreshes a changed neighbour", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 5, "street "));
  s.undo.stopCapturing();
  s.edit(() => doc.insertText("c", 4, " off"));
  s.undo.undo();
  s.undo.redo();
  const relative = doc.relativePosition.bind(doc);
  const first = doc.range("a");
  let rewrites = 0;
  doc.relativePosition = (index, assoc) => {
    if (index >= first.start && index <= first.end) rewrites++;
    return relative(index, assoc);
  };
  s.undo.undo();
  assert.equal(rewrites, 0);
  assert.deepEqual(read(s), [["Jo", "", "street "]]);
  s.undo.redo();
  assert.equal(rewrites, 0);
  setTracking(s, false);
  s.edit(() => doc.deleteText("a", 4, 1));
  rewrites = 0;
  s.undo.undo();
  assert.ok(rewrites > 0);
  const copy = reopen(s);
  assert.deepEqual(read(copy), read(s));
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), script());
  copy.destroy();
  s.destroy();
});

test("anchors made and found in one walk are those Yjs makes and finds, as the text changes", () => {
  const s = writer(), { doc } = s, { body } = doc;
  const same = () => {
    for (let index = 0; index <= body.length; index++) for (const assoc of [-1, 1]) {
      const relative = Y.createRelativePositionFromTypeIndex(body, index, assoc), key = anchor(doc, index, assoc);
      assert.deepEqual(key, Array.from(Y.encodeRelativePosition(relative)));
      assert.equal(position(doc, key, true), position(doc, key));
    }
  };
  same();
  const old = Array.from({ length: body.length }, (_, i) => anchor(doc, i, i % 2 ? 1 : -1));
  // A replacement changes the character IDs even when the total length stays the same.
  s.edit(() => { doc.replaceText("a", 0, 4, "Pink"); same(); });
  same();
  s.edit(() => { doc.insertText("a", 4, " and green"); same(); });
  same();
  s.edit(() => { doc.deleteText("a", 2, 5); same(); doc.format("c", 1, 3, { bold: true }); same(); });
  // Only a record: the text is as it was.
  s.edit(() => doc.meta.set("other", 1));
  same();
  s.undo.undo();
  same();
  // Yjs splits the text without changing it.
  doc.ydoc.transact(tx => {
    Y.getItemCleanStart(tx, Y.createRelativePositionFromTypeIndex(body, 9, 1).item!);
    same();
  });
  same();
  for (const key of old) assert.equal(position(doc, key, true), position(doc, key));
});

test("Undo and the tracker share the neighbours of letters in a restored line", () => {
  const paragraphs: Paragraph[] = Array.from({ length: 120 }, (_, i) => ({
    id: String(i), type: "action", runs: [{ text: "The ship turns." }],
  }));
  const s = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs })), { doc } = s;
  s.undo.captureTimeout = Infinity;
  const text = "old wooden fishing ";
  for (const [i, c] of [...text].entries()) s.edit(() => doc.insertText("110", 4 + i, c));
  const proposed = doc.paragraphs();
  let old: Y.Item | undefined;
  for (let i = 0; i < 10; i++) {
    if (i === 3) old = Y.getItem(doc.ydoc.store, doc.relativePosition(doc.range("110").start + 11, 1).item!) as Y.Item;
    s.undo.undo();
    s.undo.redo();
  }
  assert.ok(old?.deleted);
  const { left } = old;
  let reads = 0;
  Object.defineProperty(old, "left", { configurable: true, get: () => { reads++; return left; } });
  try {
    for (let i = 0; i < 12; i++) {
      s.undo.undo();
      assert.deepEqual(doc.paragraphs(), paragraphs);
      s.undo.redo();
      assert.deepEqual(doc.paragraphs(), proposed);
    }
  } finally {
    Object.defineProperty(old, "left", { configurable: true, writable: true, value: left });
  }
  assert.equal(reads, 0, `looked behind a discarded letter ${reads} times`);
  const copy = reopen(s);
  assert.deepEqual(read(copy), [["Jo", "", text]]);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), paragraphs);
  copy.destroy();
  s.destroy();
});

test("later Undo steps leave discarded copies alone and keep the first source of a restored word", () => {
  const s = writer(), { doc } = s;
  s.edit(() => doc.insertText("a", 5, "neon "));
  s.undo.stopCapturing();
  s.edit(() => doc.insertText("c", 3, "now "));
  const word = doc.range("c").start + 3;
  const original = textAt(doc, word, 4);
  s.undo.undo();
  s.undo.redo();
  const [client, clock] = textAt(doc, word, 4)[0]!;
  const item = Y.getItem(doc.ydoc.store, Y.createID(client, clock));
  s.undo.undo();
  assert.ok(item.deleted);
  // The next Redo needs this item to make a new copy. Only that new
  // copy belongs to the subsequent step.
  s.undo.redo();
  s.undo.undo();
  const parent = item.parent;
  let reads = 0;
  Object.defineProperty(item, "parent", { configurable: true, get: () => { reads++; return parent; } });
  try {
    for (let i = 0; i < 12; i++) {
      s.undo.redo();
      const trace = traces(doc).find(([key]) => key === TRACE + doc.ydoc.clientID)![1];
      assert.deepEqual(trace.from.slice(0, original.length), original);
      assert.deepEqual(trace.to.slice(0, original.length), textAt(doc, word, 4));
      s.undo.undo();
    }
  } finally {
    Object.defineProperty(item, "parent", { configurable: true, writable: true, value: parent });
  }
  assert.equal(reads, 0, `read the discarded copy ${reads} times`);
  s.undo.redo();
  const copy = reopen(s);
  assert.deepEqual(read(copy), read(s));
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), script());
  copy.destroy();
  s.destroy();
});

test("Redo locates each restored passage once even when the last line was written first", () => {
  const s = writer(), { doc } = s;
  s.undo.captureTimeout = Infinity;
  const addition = "A light moves over the floor. ".repeat(5);
  for (const id of ["c", "a"]) {
    for (const [i, char] of [...addition].entries()) s.edit(() => doc.insertText(id, i, char));
  }
  const proposals = (draft: ScreenplayDoc) => changes(draft).map(({ id, paragraphId, added, range }) => ({ id, paragraphId, added, range }));
  const proposed = proposals(doc), paragraphs = doc.paragraphs();
  assert.deepEqual(proposed.map(entry => entry.paragraphId), ["a", "c"]);
  assert.equal(s.undo.undoStack.length, 1);
  s.undo.undo();
  assert.deepEqual(doc.paragraphs(), script());

  const lookup = doc.itemStart.bind(doc);
  let calls = 0;
  doc.itemStart = item => { calls++; return lookup(item); };
  try {
    s.undo.redo();
    assert.ok(calls < 20, `looked up ${calls} items for two restored passages`);
  } finally {
    doc.itemStart = lookup;
  }
  const trace = traces(doc).find(([key]) => key === TRACE + doc.ydoc.clientID)![1];
  const restored = proposed.flatMap(({ range, added }) => textAt(doc, range!.from, added.length));
  assert.deepEqual(trace.to.slice(0, restored.length), restored);
  assert.deepEqual(proposals(doc), proposed);
  assert.deepEqual(doc.paragraphs(), paragraphs);
  const copy = reopen(s);
  assert.deepEqual(proposals(copy.doc), proposed);
  assert.deepEqual(copy.doc.paragraphs(), paragraphs);
  decide(copy, changes(copy.doc), "reject");
  assert.deepEqual(copy.doc.paragraphs(), script());
  copy.destroy();
  s.destroy();
});

const SPEECH: Paragraph[] = [{ id: "x", type: "character", runs: [{ text: "NORA" }] }, { id: "y", type: "dialogue", runs: [{ text: "Wait." }] }];

test("rejecting a paste over a heading or an empty line gives the line its element and number back", () => {
  const over = writer();
  over.edit(() => {
    over.doc.deleteRange({ paragraphId: "slug", offset: 0 }, { paragraphId: "a", offset: 12 });
    over.doc.insertParagraphsAt({ paragraphId: "slug", offset: 0 }, SPEECH);
  });
  assert.equal(over.doc.paragraph("slug").type, "character");
  // A correction inside the paste is still the same change.
  over.edit(() => over.doc.insertText("slug", 4, "H"));
  for (const s of [reopen(over), over]) {
    decide(s, changes(s.doc), "reject");
    assert.deepEqual(s.doc.paragraphs(), script());
  }
  over.undo.undo();
  assert.equal(over.doc.paragraph("slug").type, "character");

  const empty = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [...script(), { id: "e", type: "action", alignment: "Center", runs: [] }] }));
  empty.edit(() => empty.doc.insertParagraphsAt({ paragraphId: "e", offset: 0 }, SPEECH));
  const kept = reopen(empty);
  decide(kept, changes(kept.doc), "accept");
  assert.equal(kept.doc.paragraph("e").type, "character");
  decide(empty, changes(empty.doc), "reject");
  assert.deepEqual(empty.doc.paragraph("e"), { id: "e", type: "action", alignment: "Center", runs: [] });
});

test("typing leaves a line's element out of the review, so a later change of element survives a rejection", () => {
  const s = writer();
  s.edit(() => s.doc.insertText("a", 5, "neon "));
  s.edit(() => s.doc.setType("a", "general"));
  decide(s, changes(s.doc), "reject");
  assert.equal(s.doc.paragraph("a").type, "general");
  assert.equal(words(s), "Blue lights.");
});

test("two writers paste over one heading while apart: rejecting both brings the heading back", () => {
  const jo = writer(), sam = writer("Sam", ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
  for (const s of [jo, sam]) s.edit(() => {
    s.doc.deleteRange({ paragraphId: "slug", offset: 0 }, { paragraphId: "slug", offset: 14 });
    s.doc.insertParagraphsAt({ paragraphId: "slug", offset: 0 }, SPEECH.slice(0, 1));
  });
  jo.doc.applyUpdate(sam.doc.encodeState());
  decide(jo, changes(jo.doc), "reject");
  assert.deepEqual(jo.doc.paragraphs(), script());
});

const at = (paragraphId: string, offset = 0) => ({ paragraphId, offset });
const LINES = ["Alpha one.", "Bravo two.", "Charlie three.", "Delta four."].map((text, i): Paragraph => ({ id: `l${i}`, type: "action", runs: [{ text }] }));
const lab = (...rest: Paragraph[]) => writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [script()[0]!, ...rest] }));
const pasted = (...lines: [Paragraph["type"], string][]) => lines.map(([type, text]): Paragraph => ({ id: "", type, runs: [{ text }] }));

test("typing over the first of two pasted lines leaves the lines above the paste alone, and both ways to reject it work", () => {
  for (const above of ["l1", "l3"]) for (const pick of [(list: ReturnType<typeof changes>) => list.slice(0, 1), (list: ReturnType<typeof changes>) => list]) {
    const s = lab(...LINES), { doc } = s, before = doc.paragraphs();
    let ids: string[] = [];
    s.edit(() => { ids = doc.insertParagraphsAt(at(above), pasted(["action", "Charlie three."], ["action", "Delta four."])); });
    s.edit(() => {
      const caret = doc.deleteRange(at(ids[0]!), at(ids[1]!));
      doc.insertText(caret.paragraphId, caret.offset, "X");
    });
    assert.deepEqual(read(s), [["Jo", "", "\nXDelta four."]]);
    decide(s, pick(changes(doc)), "reject");
    assert.deepEqual(doc.paragraphs(), before);
    assert.deepEqual(read(s), []);
  }
});

test("typing over a line just added corrects that addition, and does not show the line as removed", () => {
  const s = lab(...LINES), { doc } = s, before = doc.paragraphs();
  let id = "";
  s.edit(() => { id = doc.splitParagraph("l0", 10); });
  s.edit(() => doc.insertText(id, 0, "Hello."));
  s.edit(() => {
    const caret = doc.deleteRange(at(id), at("l1"));
    doc.insertText(caret.paragraphId, caret.offset, "Red ");
  });
  assert.deepEqual(read(s), [["Jo", "", "Red "]]);
  decide(s, changes(doc), "reject");
  assert.deepEqual(doc.paragraphs(), before);
});

test("a second paste over an earlier one and the heading above it still gives the heading its number back", () => {
  const s = lab(LINES[0]!, { id: "e", type: "action", runs: [] }, LINES[1]!), { doc } = s, before = doc.paragraphs();
  let ids: string[] = [];
  s.edit(() => { ids = doc.insertParagraphsAt(doc.deleteRange(at("l0"), at("e")), pasted(["sceneHeading", "INT. NEW"], ["action", "Go"])); });
  s.edit(() => { doc.insertParagraphsAt(doc.deleteRange(at("slug"), at(ids[1]!, 2)), pasted(["sceneHeading", "EXT. SEA"], ["action", "Wind."])); });
  assert.equal(doc.paragraph("slug").sceneNumber, undefined);
  decide(s, changes(doc), "reject");
  assert.deepEqual(doc.paragraphs(), before);
});

test("rejecting a paste over a heading keeps what a co-writer has set on that line since", () => {
  const jo = writer(), sam = writer("Sam", ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
  jo.edit(() => {
    jo.doc.insertParagraphsAt(jo.doc.deleteRange(at("slug"), at("slug", 14)), pasted(["sceneHeading", "EXT. SEA"], ["action", "Wind."]));
  });
  sam.doc.applyUpdate(jo.doc.encodeState());
  sam.edit(() => { sam.doc.setField("slug", "silentCast", { MARA: true }); sam.doc.setField("slug", "alignment", "Center"); });
  jo.doc.applyUpdate(sam.doc.encodeState());
  // A correction by the first writer takes the paste up again, not the other writer's settings.
  jo.edit(() => jo.doc.insertText("slug", 8, "SIDE"));
  decide(jo, changes(jo.doc), "reject");
  sam.doc.applyUpdate(jo.doc.encodeState());
  for (const { doc } of [jo, sam]) assert.deepEqual(doc.paragraphs(), [{ ...script()[0]!, silentCast: { MARA: true }, alignment: "Center" }, ...script().slice(1)]);
});

test("with locked numbers, rejecting a paste over a heading keeps a number a co-writer has given it since", t => {
  const next: Paragraph = { id: "next", type: "sceneHeading", sceneId: "next", sceneNumber: "8", runs: [{ text: "EXT. PIER - DAY" }] };
  for (const [renumber, more] of [[false, []], [true, []], [false, [next]], [true, [next]]] as const) {
    const jo = writer("Jo", ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [...script(), ...more] }));
    t.after(trackSession(jo));
    jo.edit(() => setSceneNumbersLocked(jo.doc, true));
    const before = jo.doc.paragraphs();
    jo.edit(() => {
      jo.doc.insertParagraphsAt(jo.doc.deleteRange(at("slug"), at("slug", 14)), pasted(["sceneHeading", "EXT. SEA"], ["action", "Wind."]));
    });
    const sam = writer("Sam", ScreenplayDoc.fromUpdate(jo.doc.encodeState()));
    if (renumber) sam.edit(() => sam.doc.setField("slug", "sceneNumber", "9"));
    jo.doc.applyUpdate(sam.doc.encodeState());
    decide(jo, changes(jo.doc), "reject");
    if (!renumber) assert.deepEqual(jo.doc.paragraphs(), before);
    else {
      const { sceneNumber, runs } = jo.doc.paragraph("slug");
      assert.deepEqual([sceneNumber, plainText(runs)], ["9", "INT. LAB - DAY"]);
      // 7B is no scene's number any more, so its OMITTED line stays.
      assert.deepEqual(jo.doc.paragraphs().filter(p => p.id !== "slug" && !(p.sceneNumber === "7B" && plainText(p.runs) === "OMITTED")), before.slice(1));
    }
  }
});

test("with locked numbers, lines pasted or typed beside an OMITTED scene don't block Reject all", t => {
  for (const paste of [false, true]) {
    const s = lab(...LINES), { doc } = s, before = doc.paragraphs();
    t.after(trackSession(s));
    s.edit(() => setSceneNumbersLocked(doc, true));
    s.edit(() => {
      const caret = doc.deleteRange(at("slug"), at("l0"));
      doc.insertText(caret.paragraphId, caret.offset, "X");
    });
    assert.equal(plainText(doc.paragraphs()[0]!.runs), "OMITTED");
    s.edit(() => { doc.insertParagraphsAt(at(paste ? "l0" : doc.paragraphs()[0]!.id), pasted(["action", "One."], ["action", "Two."])); });
    decide(s, changes(doc), "reject");
    assert.deepEqual(doc.paragraphs(), before);
  }
});

test("with locked numbers, rejecting a paste over an empty line takes the number the pasted heading was given", t => {
  const s = lab(LINES[0]!, { id: "e", type: "action", runs: [] }, LINES[1]!), { doc } = s, before = doc.paragraphs();
  t.after(trackSession(s));
  s.edit(() => setSceneNumbersLocked(doc, true));
  s.edit(() => { doc.insertParagraphsAt(at("e"), pasted(["sceneHeading", "EXT. SEA"])); });
  assert.ok(doc.paragraph("e").sceneNumber);
  s.edit(() => { doc.insertParagraphsAt(doc.deleteRange(at("e"), at("e", 8)), pasted(["character", "NORA"])); });
  decide(s, changes(doc), "reject");
  assert.deepEqual(doc.paragraphs(), before);
});
