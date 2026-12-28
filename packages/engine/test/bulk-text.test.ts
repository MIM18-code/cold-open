import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { ScreenplayDoc, plainText, type Paragraph } from "../src/index.ts";

const paragraphs: Paragraph[] = Array.from({ length: 1600 }, (_, i) => ({
  id: `p${i}`, type: "action", runs: [{ text: "At the station, they cross the empty platform and take the last train home. 🚂" }],
}));
const seed = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
const initial = seed.encodeState();

function makeBatch(start = initial) {
  const writer = ScreenplayDoc.fromUpdate(start);
  let frame: Uint8Array | undefined;
  writer.ydoc.on("update", update => { frame = update; });
  writer.ydoc.transact(() => {
    for (let i = 0; i < 700; i++) writer.insertText(`p${(i * 293) % 1450}`, 7, "old ");
    // A later insertion may refer to text written earlier in the same batch.
    for (let i = 0; i < 50; i++) writer.insertText(`p${(i * 293) % 1450}`, 7, "very ");
  });
  assert.ok(frame && frame.length > 4096);
  return { writer, frame };
}

test("a large co-writer batch splits its source strings once in order and reports one ordinary remote edit", () => {
  const { writer, frame } = makeBatch();
  const doc = ScreenplayDoc.fromUpdate(initial), standard = ScreenplayDoc.fromUpdate(initial);
  doc.paragraphs();
  const original = doc.ydoc.store.clients.get(seed.ydoc.clientID)!;
  // No split should have to move the tail of the original array.
  const size = original.length;
  const events: unknown[] = [];
  doc.ydoc.on("update", bytes => events.push(bytes));
  doc.body.observe((event, tx) => events.push([tx.origin, tx.local, event.delta]));
  const expected: unknown[] = [];
  standard.ydoc.on("update", bytes => expected.push(bytes));
  standard.body.observe((event, tx) => expected.push([tx.origin, tx.local, event.delta]));
  doc.applyUpdate(frame, "peer");
  Y.applyUpdate(standard.ydoc, frame, "peer");
  assert.equal(original.length, size);
  assert.equal(events.length, 2);
  assert.deepEqual(events, expected);
  assert.deepEqual(doc.encodeState(), standard.encodeState());
  assert.deepEqual(doc.toScript(), writer.toScript());
  doc.applyUpdate(frame, "replay");
  assert.equal(events.length, 2);
  assert.deepEqual(doc.encodeState(), standard.encodeState());
});

test("typing at the same positions, local Undo and later peer changes still agree with Yjs", () => {
  const { writer, frame } = makeBatch();
  const doc = ScreenplayDoc.fromUpdate(initial);
  const undo = new Y.UndoManager(doc.body);
  doc.insertText("p0", 7, "new ");
  const standard = ScreenplayDoc.fromUpdate(doc.encodeState());
  Y.applyUpdate(standard.ydoc, frame, "peer");
  Y.transact(doc.ydoc, () => doc.applyUpdate(frame, "folder"), "folder", false);
  assert.deepEqual(doc.encodeState(), standard.encodeState());
  assert.ok(undo.undo());
  writer.deleteText("p0", 7, 9);
  writer.insertText("p293", 16, "now ");
  doc.applyUpdate(Y.encodeStateAsUpdate(writer.ydoc, Y.encodeStateVector(doc.ydoc)), "peer");
  writer.applyUpdate(Y.encodeStateAsUpdate(doc.ydoc, Y.encodeStateVector(writer.ydoc)), "peer");
  assert.deepEqual(doc.toScript(), writer.toScript());
  assert.equal(plainText(doc.paragraph("p0").runs), plainText(paragraphs[0]!.runs));
  undo.destroy();
});

test("a batch received before its base and then replayed leaves no changes pending", () => {
  const writer = ScreenplayDoc.fromUpdate(initial);
  writer.insertText("p0", 0, "First ");
  const doc = ScreenplayDoc.fromUpdate(initial);
  const update = Y.encodeStateAsUpdate(writer.ydoc, Y.encodeStateVector(doc.ydoc));
  const frames: Uint8Array[] = [];
  writer.ydoc.on("update", bytes => frames.push(bytes));
  writer.ydoc.transact(() => {
    for (let i = 1; i < 700; i++) writer.insertText("p" + i, 7, "old ");
  });
  doc.applyUpdate(frames[0]!, "early");
  assert.ok(doc.ydoc.store.pendingStructs);
  doc.applyUpdate(update, "catch-up");
  doc.applyUpdate(frames[0]!, "repeat");
  assert.equal(doc.ydoc.store.pendingStructs, null);
  assert.deepEqual(doc.encodeState(), writer.encodeState());
  assert.deepEqual(doc.toScript(), writer.toScript());
});

test("a writer can undo and redo the local text a peer split in many places", () => {
  const doc = ScreenplayDoc.fromUpdate(initial);
  const undo = new Y.UndoManager(doc.body);
  doc.ydoc.transact(() => {
    for (let i = 0; i < 400; i++) doc.insertText("p" + i, 7, "closed ");
  });
  const writer = ScreenplayDoc.fromUpdate(doc.encodeState());
  const standard = ScreenplayDoc.fromUpdate(doc.encodeState());
  writer.ydoc.transact(() => {
    for (let i = 0; i < 400; i++) {
      writer.insertText("p" + i, 11, "🎬");
      writer.insertText("p" + i, 8, "x");
      writer.insertText("p" + i, 25, "y");
    }
  });
  const frame = Y.encodeStateAsUpdate(writer.ydoc, Y.encodeStateVector(doc.ydoc));
  doc.applyUpdate(frame, "peer");
  Y.applyUpdate(standard.ydoc, frame, "peer");
  assert.deepEqual(doc.encodeState(), standard.encodeState());
  assert.ok(undo.undo());
  const text = plainText(doc.paragraph("p0").runs);
  assert.ok(text.startsWith("At the x🎬station"));
  assert.ok(undo.redo());
  assert.deepEqual(doc.toScript(), writer.toScript());
  undo.destroy();
});
