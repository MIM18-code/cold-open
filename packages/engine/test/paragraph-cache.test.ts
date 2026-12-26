// The cached paragraph list: kept through writes that leave the text alone, and never older than the text.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { moveScene, type Paragraph, plainText, ScreenplayDoc } from "../src/index.ts";

const paragraphs = (count: number): Paragraph[] => Array.from({ length: count }, (_, i) =>
  ({ id: `p${i}`, type: i % 5 ? "action" : "sceneHeading", ...(i % 5 ? {} : { sceneId: `s${i}` }), runs: [{ text: `Line ${i} of it.` }] }));
const make = () => ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(20) } as never);
const entries = (doc: ScreenplayDoc) => (doc as unknown as { cache?: { entries: unknown } }).cache?.entries;
const send = (from: ScreenplayDoc, to: ScreenplayDoc) => to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
const inside = (doc: ScreenplayDoc) => doc as unknown as { entries(): unknown[]; readEntries(): { entries: unknown[] } };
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

/** A script and a co-writer's copy. `reads` counts how often the script has read all its text. */
function pair() {
  const doc = make(), other = ScreenplayDoc.fromUpdate(doc.encodeState()), cache = inside(doc), readEntries = cache.readEntries.bind(doc), count = { reads: 0 };
  cache.readEntries = () => { count.reads++; return readEntries(); };
  const replace = (at: number, text: string) => other.ydoc.transact(() => { other.insertText("p1", at, text); other.deleteText("p1", 8, 1); });
  return { doc, other, count, replace, send: () => send(other, doc), check: () => assert.deepEqual(cache.entries(), readEntries().entries) };
}

test("a local split or join keeps the other paragraphs and their offsets without rereading the script", () => {
  const { doc, count, check } = pair();
  doc.insertText("p3", 2, "two\nlines", { italic: true });
  doc.setField("p3", "dual", { block: "pair", side: 1 });
  doc.format("p3", 0, 4, { bold: true });
  const before = doc.paragraphs();
  const content = structuredClone(before);
  const last = doc.range("p19");
  count.reads = 0;

  const tail = doc.splitParagraph("p3", 7, "dialogue");
  const split = doc.paragraphs();
  check();
  assert.equal(doc.patchedRange(before, split), undefined);
  assert.equal(split[4]!.id, tail);
  assert.deepEqual(split[4]!.dual, before[3]!.dual);
  assert.equal(split[5], before[4]);
  assert.equal(doc.indexOf("p19"), 20);
  assert.deepEqual(doc.range("p19"), { start: last.start + 1, end: last.end + 1 });
  assert.equal(doc.mergeWithPrevious(tail), "p3");
  check();
  const joined = doc.paragraphs();
  assert.equal(doc.patchedRange(split, joined), undefined);
  assert.equal(doc.has(tail), false);
  assert.deepEqual(doc.range("p19"), last);
  assert.equal(doc.indexOf("p19"), 19);
  assert.equal(joined[4], before[4]);
  assert.deepEqual(joined, content);
  assert.deepEqual(before, content);
  assert.equal(count.reads, 0);
});

test("a break between in-place edits discards the older redraw range and keeps both edits", () => {
  const { doc, count, check } = pair();
  const before = doc.paragraphs();
  count.reads = 0;
  doc.ydoc.transact(() => {
    doc.insertText("p1", 2, "x");
    const tail = doc.splitParagraph("p2", 3);
    doc.insertText(tail, 0, "second");
    doc.insertText("p8", 0, "third");
    check();
    const split = doc.paragraphs();
    assert.equal(doc.patchedRange(before, split), undefined);
    assert.equal(split[3]!.id, tail);
    doc.mergeWithPrevious(tail);
    doc.insertText("p12", 0, "last");
    assert.equal(doc.patchedRange(split, doc.paragraphs()), undefined);
  });
  check();
  assert.deepEqual(doc.paragraphs(), read(doc));
  assert.equal(count.reads, 0);
});

test("a split or join uses offsets after the transaction's opening edits", () => {
  const { doc, check } = pair();
  const editEarlier = () => {
    doc.ydoc.off("beforeTransaction", editEarlier);
    doc.insertText("p0", 0, "A longer heading. ");
  };
  const before = plainText(doc.paragraph("p3").runs);
  doc.ydoc.on("beforeTransaction", editEarlier);
  const tail = doc.splitParagraph("p3", 4);
  check();
  assert.equal(plainText(doc.paragraph(tail).runs), before.slice(4));

  doc.ydoc.on("beforeTransaction", editEarlier);
  assert.equal(doc.mergeWithPrevious(tail), "p3");
  check();
  assert.equal(plainText(doc.paragraph("p3").runs), before);
});

test("Return at the start keeps the text and its ID below the new line", () => {
  const { doc, count, check } = pair();
  for (const id of ["p0", "p3", "p19"]) {
    const before = doc.paragraphs();
    const index = doc.indexOf(id);
    count.reads = 0;
    const above = doc.splitParagraph(id, 0);
    check();
    const split = doc.paragraphs();
    assert.equal(split[index]!.id, above);
    assert.deepEqual(split[index]!.runs, []);
    assert.equal(split[index + 1], before[index]);
    assert.equal(doc.mergeWithPrevious(id), id);
    assert.equal(doc.has(above), false);
    assert.deepEqual(doc.paragraphs(), before);
    check();
    assert.equal(count.reads, 0);
  }
});

test("a trailing Return and a join past an empty line keep the surviving IDs", () => {
  const { doc, count, check } = pair();
  const before = doc.paragraphs();
  count.reads = 0;
  const inserted = doc.splitParagraph("p4", plainText(before[4]!.runs).length);
  assert.equal(doc.paragraphs()[4], before[4]);
  assert.equal(doc.mergeWithPrevious("p5"), "p5");
  assert.equal(doc.paragraphs()[5], before[5]);
  assert.equal(doc.has(inserted), false);
  const end = doc.splitParagraph("p19", 1);
  assert.equal(doc.indexOf(end), 20);
  check();
  doc.mergeWithPrevious(end);
  check();
  assert.deepEqual(doc.paragraphs(), before);
  assert.equal(count.reads, 0);
});

test("splitting inside an emoji reads the replacement characters from the shared text", () => {
  const { doc, check } = pair();
  doc.insertText("p1", 0, "😀");
  const tail = doc.splitParagraph("p1", 1);
  check();
  assert.deepEqual(doc.paragraphs(), read(doc));
  doc.mergeWithPrevious(tail);
  check();
});

test("a co-writer's typing changes only their own lines in the list, and doesn't make the script read all its text again", () => {
  const { doc, other, count, send, check } = pair();
  other.format("p2", 5, 4, { bold: true });
  send();
  const before = doc.paragraphs();
  count.reads = 0;
  const edits = [
    () => other.insertText("p2", 7, "x"),
    () => other.deleteText("p1", 0, 3),
    () => other.ydoc.transact(() => { other.insertText("p4", 0, "a"); other.insertText("p4", 12, "z"); other.replaceText("p9", 1, 4, "word"); }),
  ];
  for (const edit of edits) {
    edit();
    send();
    check();
  }
  assert.equal(count.reads, 0);
  assert.deepEqual(doc.paragraphs().filter((paragraph, i) => paragraph !== before[i]).map(({ id }) => id), ["p1", "p2", "p4", "p9"]);
});

test("a co-writer's letter that arrives while an earlier one is being shown is read", () => {
  const { doc, other, replace, send, check } = pair();
  doc.paragraphs();
  let isFirst = true;
  doc.body.observe(() => {
    if (!isFirst) return;
    isFirst = false;
    replace(4, "b");
    send();
  });
  replace(3, "a");
  send();
  assert.equal(plainText(doc.paragraph("p1").runs), plainText(other.paragraph("p1").runs));
  check();
});

test("a co-writer's edit read before the transaction that brought it ends isn't made twice", () => {
  const { doc, other, replace, send, check } = pair();
  doc.paragraphs();
  for (const edit of [() => replace(3, "a"), () => other.deleteText("p1", 2, 1)]) {
    edit();
    doc.ydoc.transact(() => { send(); doc.paragraphs(); });
    check();
  }
});

test("a format boundary inside an emoji never splits its text or leaves the two writers with different words", () => {
  const { doc, other, send, check } = pair();
  other.insertText("p2", 0, "a🙂b");
  send();
  const text = plainText(other.paragraph("p2").runs);

  // Clearing a mark that was not set used to split the character without even sending an update.
  other.format("p2", 2, 1, { bold: false });
  send();
  for (const d of [doc, other]) assert.equal(plainText(d.paragraph("p2").runs), text);

  for (const [offset, length] of [[1, 1], [2, 1]] as const) {
    other.format("p2", offset, length, { bold: true });
    send();
    check();
    assert.deepEqual(doc.paragraph("p2").runs.filter((r) => r.bold), [{ text: "🙂", bold: true }]);
    assert.deepEqual(doc.paragraphs(), other.paragraphs());
    other.format("p2", offset, length, { bold: false });
    send();
    assert.equal(plainText(doc.paragraph("p2").runs), text);
    assert.deepEqual(doc.paragraphs(), other.paragraphs());
  }
});

test("half an emoji reads as Yjs keeps it", () => {
  const { doc, other, send, check } = pair();
  // Undo keeps deleted text too.
  other.ydoc.gc = false;
  doc.insertText("p1", 0, "😀😀");
  other.applyUpdate(doc.encodeState());
  doc.deleteText("p1", 1, 2);
  check();
  doc.insertText("p2", 0, "😀");
  other.applyUpdate(doc.encodeState());
  doc.paragraphs();
  other.ydoc.transact(() => { other.insertText("p2", 1, "gone"); other.deleteText("p2", 1, 4); });
  send();
  check();
});

test("the paragraph list matches the text through random edits, formatting, settings, undo and a co-writer", () => {
  let seed = Number(process.env.SEED ?? 11);
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const doc = make(), other = new ScreenplayDoc(new Y.Doc(), { repair: false }), undo = new Y.UndoManager([doc.body, doc.meta], { captureTimeout: 0 });
  // Writes from inside an observer run as transactions of their own, before the first one is cleaned up.
  doc.body.observe((_event, tx) => {
    if (tx.origin === "nested") return;
    const kind = random(6);
    if (kind === 0) doc.ydoc.transact(() => doc.meta.set("count", random(100)), "nested");
    if (kind === 1) { doc.ydoc.transact(() => doc.meta.set("count", random(100)), "nested"); doc.ydoc.transact(() => doc.body.format(3 + random(20), 4, { bold: true }), "nested"); }
    if (kind === 2) doc.ydoc.transact(() => { doc.meta.set("count", random(100)); doc.body.format(3 + random(20), 4, { bold: null }); doc.meta.set("count", random(100)); }, "nested");
  });
  const cache = inside(doc), check = () => assert.deepEqual(cache.entries(), cache.readEntries().entries);
  doc.ydoc.on("afterTransaction", () => { if (random(5)) check(); });
  // A co-writer, whose edits come one at a time or many at once.
  const { body } = other, spot = () => random(Math.min(body.length, 80) + 1), some = (at: number) => Math.min(body.length - at, 1 + random(5));
  const type = () => body.insert(spot(), random(2) ? "a" : "word "), erase = () => { const at = spot(); body.delete(at, some(at)); };
  const theirs = [
    type, type, type, erase, erase,
    () => other.ydoc.transact(() => { type(); erase(); type(); }),
    () => other.ydoc.transact(() => { const at = spot(); body.insert(at, "gone"); body.delete(at, 4); }),
    () => { const at = spot(); body.format(at, some(at), { [["bold", "id", "sceneId", "type", "soft"][random(5)]!]: [true, null, "s5"][random(3)] }); },
    () => body.insert(spot(), "\n"),
    () => body.insertEmbed(spot(), {}),
    () => { const scenes = other.scenes(); if (scenes.length > 2) moveScene(other, scenes[random(scenes.length)]!.sceneId, scenes[random(scenes.length)]!.sceneId); },
    () => { if (!random(5)) other.load({ titlePage: [], paragraphs: paragraphs(20) }); },
  ];
  // A view that reads the script when a setting changes, with other transactions already waiting.
  let reads = 0;
  doc.meta.observe(() => { reads++; check(); });
  const write = (text: string) => { const { id } = doc.paragraphs()[random(doc.paragraphs().length)]!; doc.insertText(id, random(plainText(doc.paragraph(id).runs).length + 1), text); };
  const edits: (() => void)[] = [
    () => doc.meta.set(`key${random(4)}`, random(100)),
    () => doc.meta.delete(`key${random(4)}`),
    () => write("x"),
    () => doc.body.format(2 + random(200), 3, { italic: random(2) ? true : null }),
    () => doc.ydoc.transact(() => { doc.meta.set("both", random(9)); doc.body.insert(4, "y"); }),
    // An edit that keeps the list up to date, then one in the same transaction that doesn't and leaves the length alone.
    () => doc.ydoc.transact(() => {
      write("w");
      const at = 3 + random(200);
      if (random(2)) doc.body.format(at, 3, { bold: random(2) ? true : null });
      else if (doc.body.toString()[at] === " ") { doc.body.delete(at, 1); doc.body.insert(at, "_"); }
    }),
    () => undo.undo(),
    () => undo.redo(),
    () => doc.setRepairs(!!random(2)),
    () => { send(doc, other); other.meta.set("theirs", random(9)); send(other, doc); },
  ];
  for (let i = 0; i < 1000; i++) {
    edits[random(edits.length)]!();
    theirs[random(theirs.length)]!();
    if (random(3)) send(other, doc);
  }
  assert.ok(reads > 200);
});
