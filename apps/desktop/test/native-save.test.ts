import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ScreenplayDoc } from "@screenplay/engine";
import * as Y from "yjs";
import { decodeNative, encodeForSave, encodeNative, nativeContents, sharesHistory } from "../src/renderer/core/fileformat.ts";
import { packDraft, type CapturedDraft } from "../src/renderer/core/native-state.ts";
import { readSession } from "../src/renderer/features/file/formats.ts";

const script = () => ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [
  { id: "a", type: "action", runs: [{ text: "Mara waits." }] },
  { id: "b", type: "action", runs: [{ text: "A car passes." }] },
] });

test("each save stands alone after a cut, incoming text, a split and Undo", async () => {
  const doc = script(), undo = new Y.UndoManager(doc.body);
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  const check = async () => {
    const file = await encodeForSave(doc);
    assert.deepEqual(nativeContents(file).state, nativeContents(encodeNative(doc)).state);
    const reopened = decodeNative(file).doc;
    try { assert.deepEqual(reopened.toScript(), doc.toScript()); }
    finally { reopened.ydoc.destroy(); }
    file.fill(0); // The caller owns its bytes. Its next save cannot depend on them.
  };
  try {
    await check();
    const before = Y.encodeStateVector(doc.ydoc);
    doc.deleteText("a", 0, 5);
    assert.deepEqual(Y.encodeStateVector(doc.ydoc), before);
    await check();
    peer.insertText("b", 0, "Outside, ", { italic: true });
    doc.applyUpdate(peer.encodeState(), "remote");
    await check();
    undo.stopCapturing();
    doc.splitParagraph("b", 8);
    await check();
    undo.undo();
    assert.equal(doc.paragraphs().length, 2);
    await check();
  } finally { undo.destroy(); doc.ydoc.destroy(); peer.ydoc.destroy(); }
});

test("the first save after Open reuses the file and includes IDs repaired on the way in", async (t) => {
  const source = script();
  source.setRepairs(false);
  source.insertParagraph(1, source.paragraph("a"));
  assert.match(source.validate().join("\n"), /repeats ID/);
  // Buffer.slice() would keep a view of the caller's bytes.
  const data = Buffer.from(encodeNative(source));
  const { session } = readSession({ data, name: "Draft.screenplay", path: "/tmp/Draft.screenplay" });
  const { doc } = session;
  try {
    data.fill(0);
    assert.deepEqual(doc.validate(), []);
    assert.equal(new Set(doc.paragraphs().map(p => p.id)).size, 3);
    doc.deleteText("b", 2, 4);
    const capture = t.mock.method(doc, "encodeState");
    const file = await encodeForSave(doc);
    assert.equal(capture.mock.callCount(), 0);
    assert.deepEqual(nativeContents(file).state, nativeContents(encodeNative(doc)).state);
    const reopened = decodeNative(file).doc;
    try { assert.deepEqual(reopened.toScript(), doc.toScript()); }
    finally { reopened.ydoc.destroy(); }
  } finally { session.destroy(); doc.ydoc.destroy(); source.ydoc.destroy(); }
});

test("a save preserves an update that arrived before the words it depends on", async (t) => {
  const doc = script(), peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  try {
    await encodeForSave(doc);
    const sent: Uint8Array[] = [];
    peer.ydoc.on("update", (update: Uint8Array) => sent.push(update));
    peer.insertText("a", 0, "Later");
    peer.insertText("a", 5, ", ");
    doc.applyUpdate(sent[1]!, "remote");
    assert.ok(doc.ydoc.store.pendingStructs);
    const reopened = decodeNative(await encodeForSave(doc), { forEditing: true }).doc;
    try {
      reopened.applyUpdate(sent[0]!, "remote");
      doc.applyUpdate(sent[0]!, "remote");
      assert.deepEqual(reopened.toScript(), peer.toScript());
      // The file opened with a gap. Establish a complete base only once the missing edit arrives.
      const capture = t.mock.method(reopened, "encodeState");
      const complete = await encodeForSave(reopened);
      assert.equal(capture.mock.callCount(), 1);
      assert.deepEqual(nativeContents(complete).state, nativeContents(encodeNative(peer)).state);
      reopened.insertText("b", 0, "Outside. ");
      const again = await encodeForSave(reopened);
      assert.equal(capture.mock.callCount(), 1);
      assert.deepEqual(nativeContents(again).state, nativeContents(encodeNative(reopened)).state);
      assert.deepEqual(nativeContents(await encodeForSave(doc)).state, nativeContents(encodeNative(doc)).state);
    } finally { reopened.ydoc.destroy(); }
  } finally { doc.ydoc.destroy(); peer.ydoc.destroy(); }
});

function holdSaves(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  const jobs: SaveWorker[] = [];
  class SaveWorker {
    draft!: CapturedDraft;
    onmessage!: (event: { data: ReturnType<typeof packDraft> }) => void;
    onmessageerror!: () => void;
    postMessage(draft: CapturedDraft) { this.draft = structuredClone(draft); jobs.push(this); }
    finish() { this.onmessage({ data: packDraft(this.draft) }); }
    terminate() {}
  }
  Object.assign(globalThis, { Worker: SaveWorker });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else Reflect.deleteProperty(globalThis, "Worker");
  });
  return jobs;
}

test("overlapping saves capture their own edits even when the older worker fails last", async t => {
  const doc = script();
  doc.meta.set("storyboard", "z".repeat(100_000));
  const first = await encodeForSave(doc);
  const jobs = holdSaves(t);
  try {
    doc.insertText("b", 0, "First. ");
    const earlier = encodeForSave(doc, "First"), earlyState = nativeContents(encodeNative(doc)).state;
    doc.insertText("a", 0, "Second. ");
    const later = encodeForSave(doc, "Second"), lateState = nativeContents(encodeNative(doc)).state;
    doc.deleteText("a", 0, 2);
    for (const { draft } of jobs) {
      assert.deepEqual(draft.base, nativeContents(first).state);
      assert.ok(draft.update.byteLength < 1000);
    }
    jobs[1]!.finish();
    assert.deepEqual(nativeContents(await later).state, lateState);
    jobs[0]!.onmessageerror();
    assert.deepEqual(nativeContents(await earlier).state, earlyState);
    const next = encodeForSave(doc);
    assert.deepEqual(jobs[2]!.draft.base, lateState);
    jobs[2]!.finish();
    assert.deepEqual(nativeContents(await next).state, nativeContents(encodeNative(doc)).state);
  } finally {
    doc.ydoc.destroy();
  }
});

test("autosave, recovery and history share one worker but own their headers and bytes", async t => {
  const doc = script();
  t.after(() => doc.ydoc.destroy());
  await encodeForSave(doc);
  const jobs = holdSaves(t);
  doc.insertText("b", 0, "Quiet. ");
  const expected = nativeContents(encodeNative(doc)).state;
  const autosave = encodeForSave(doc, "Script", "draft-one");
  const recovery = encodeForSave(doc, "Recovered", null);
  const history = encodeForSave(doc, "Past", "draft-two");
  doc.insertText("a", 0, "Much later. ");
  assert.equal(jobs.length, 1);
  jobs[0]!.finish();
  const saved = await autosave;
  assert.equal(nativeContents(saved).header.historyId, "draft-one");
  assert.deepEqual(nativeContents(saved).state, expected);
  saved.fill(0);
  const backup = await recovery;
  assert.equal(nativeContents(backup).header.title, "Recovered");
  assert.equal(nativeContents(backup).header.historyId, null);
  assert.deepEqual(nativeContents(backup).state, expected);
  backup.fill(0);
  assert.equal(nativeContents(await history).header.historyId, "draft-two");
  assert.deepEqual(nativeContents(await history).state, expected);
});

test("a deletion with the same state vector needs its own save, even if the older worker fails", async t => {
  const doc = script();
  t.after(() => doc.ydoc.destroy());
  await encodeForSave(doc);
  const jobs = holdSaves(t);
  const before = Y.encodeStateVector(doc.ydoc);
  const original = nativeContents(encodeNative(doc)).state;
  const a = encodeForSave(doc), b = encodeForSave(doc);
  doc.deleteText("a", 2, 1);
  assert.deepEqual(Y.encodeStateVector(doc.ydoc), before);
  const after = nativeContents(encodeNative(doc)).state;
  const c = encodeForSave(doc);
  assert.equal(jobs.length, 2);
  jobs[0]!.onmessageerror();
  for (const result of await Promise.all([a, b])) assert.deepEqual(nativeContents(result).state, original);
  jobs[1]!.finish();
  assert.deepEqual(nativeContents(await c).state, after);
});

test("matching text with different offline records or profiles needs separate workers", async t => {
  const doc = script(), peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  t.after(() => { doc.ydoc.destroy(); peer.ydoc.destroy(); });
  peer.insertText("b", 0, "Here. ");
  doc.applyUpdate(peer.encodeState(), "remote");
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage),
      get length() { return storage.size; }, key: (i: number) => [...storage.keys()][i] ?? null } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const jobs = holdSaves(t);
  const first = encodeForSave(doc);
  doc.previousWrites.set(peer.ydoc.clientID, 1);
  const second = encodeForSave(doc);
  storage.clear();
  const third = encodeForSave(doc), copy = encodeForSave(doc);
  assert.equal(jobs.length, 3);
  for (const job of jobs) job.finish();
  const files = await Promise.all([first, second, third, copy]);
  assert.ok(files.every(file => nativeContents(file).header.localEdits));
  for (const file of files.slice(2)) {
    const reopened = decodeNative(file).doc;
    try { assert.equal(reopened.previousWrites.get(peer.ydoc.clientID), 1); }
    finally { reopened.ydoc.destroy(); }
  }
});

test("a half-written file is damaged, and never counts as another copy to merge", () => {
  const doc = script();
  try {
    const data = encodeNative(doc);
    assert.equal(sharesHistory(doc, data), true);
    // Cut in the script, and in the header.
    for (const length of [data.length - 60, 20]) {
      const half = data.slice(0, length);
      assert.throws(() => decodeNative(half), /This file is damaged and can't be opened\./);
      assert.equal(sharesHistory(doc, half), false);
    }
  } finally { doc.ydoc.destroy(); }
});
