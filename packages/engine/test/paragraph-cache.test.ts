// The cached paragraph list: kept through writes that leave the text alone, and never older than the text.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { type Paragraph, ScreenplayDoc } from "../src/index.ts";

const paragraphs = (count: number): Paragraph[] => Array.from({ length: count }, (_, i) =>
  ({ id: `p${i}`, type: i % 5 ? "action" : "sceneHeading", ...(i % 5 ? {} : { sceneId: `s${i}` }), runs: [{ text: `Line ${i} of it.` }] }));
const make = () => ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(20) } as never);
const entries = (doc: ScreenplayDoc) => (doc as unknown as { cache?: { entries: unknown } }).cache?.entries;
/** What a copy with no cache reads. */
const read = (doc: ScreenplayDoc) => { const copy = new Y.Doc(); Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc.ydoc)); return new ScreenplayDoc(copy, { repair: false }).paragraphs(); };

test("a note or a setting doesn't make the script read all its text again", () => {
  const doc = make();
  doc.paragraphs();
  const before = entries(doc);
  doc.meta.set("note", { text: "Mind the lamp." });
  doc.meta.delete("note");
  assert.equal(doc.paragraphs().length, 20);
  assert.equal(entries(doc), before);
});

test("a rewrite of the same length after another edit in one transaction is read", () => {
  const doc = make();
  doc.paragraphs();
  doc.ydoc.transact(() => {
    doc.setType("p1", "transition");
    const at = doc.body.toString().indexOf("Line 2");
    doc.body.delete(at, 4);
    doc.body.insert(at, "Word");
  });
  assert.deepEqual(doc.paragraphs(), read(doc));
});

test("clearing formatting after another edit in one transaction is read", () => {
  const doc = make();
  doc.body.format(doc.body.toString().indexOf("Line 2"), 4, { bold: true });
  doc.paragraphs();
  doc.ydoc.transact(() => {
    doc.insertText("p1", 1, "x");
    doc.body.format(doc.body.toString().indexOf("Line 2"), 4, { bold: null });
  });
  assert.deepEqual(doc.paragraphs(), read(doc));
});

test("the paragraph list matches the text through random edits, formatting, settings, undo and a co-writer", () => {
  let seed = Number(process.env.SEED ?? 11);
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const doc = make(), other = new ScreenplayDoc(new Y.Doc()), undo = new Y.UndoManager([doc.body, doc.meta], { captureTimeout: 0 });
  // Writes from inside an observer run as transactions of their own, before the first one is cleaned up.
  doc.body.observe((_event, tx) => {
    if (tx.origin === "nested") return;
    const kind = random(6);
    if (kind === 0) doc.ydoc.transact(() => doc.meta.set("count", random(100)), "nested");
    if (kind === 1) { doc.ydoc.transact(() => doc.meta.set("count", random(100)), "nested"); doc.ydoc.transact(() => doc.body.format(3 + random(20), 4, { bold: true }), "nested"); }
    if (kind === 2) doc.ydoc.transact(() => { doc.meta.set("count", random(100)); doc.body.format(3 + random(20), 4, { bold: null }); doc.meta.set("count", random(100)); }, "nested");
  });
  // A view that reads the script when a setting changes, with other transactions already waiting.
  let reads = 0;
  doc.meta.observe(() => { reads++; assert.deepEqual(doc.paragraphs(), read(doc)); });
  const edits: (() => void)[] = [
    () => doc.meta.set(`key${random(4)}`, random(100)),
    () => doc.meta.delete(`key${random(4)}`),
    () => doc.insertText(doc.paragraphs()[random(20) % doc.paragraphs().length]!.id, 1, "x"),
    () => doc.body.format(2 + random(200), 3, { italic: random(2) ? true : null }),
    () => doc.ydoc.transact(() => { doc.meta.set("both", random(9)); doc.body.insert(4, "y"); }),
    // An edit that keeps the list up to date, then one in the same transaction that doesn't and leaves the length alone.
    () => doc.ydoc.transact(() => {
      doc.insertText(doc.paragraphs()[random(20) % doc.paragraphs().length]!.id, 1, "w");
      const at = 3 + random(200);
      if (random(2)) doc.body.format(at, 3, { bold: random(2) ? true : null });
      else if (doc.body.toString()[at] === " ") { doc.body.delete(at, 1); doc.body.insert(at, "_"); }
    }),
    () => undo.undo(),
    () => undo.redo(),
    () => { Y.applyUpdate(other.ydoc, Y.encodeStateAsUpdate(doc.ydoc)); other.meta.set("theirs", random(9)); if (random(2)) other.insertText(other.paragraphs()[2]!.id, 0, "z"); Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(other.ydoc)); },
  ];
  for (let i = 0; i < 1500; i++) {
    edits[random(edits.length)]!();
    if (random(3)) assert.deepEqual(doc.paragraphs(), read(doc), `edit ${i}`);
  }
  assert.ok(reads > 200);
});
