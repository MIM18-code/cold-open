// The cached paragraph list: kept through writes that leave the text alone, and never older than the text.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { type BodyFragment, moveScene, onlyFormatsBody, type Paragraph, parseFdx, plainText, ScreenplayDoc, scriptNotes, textAt } from "../src/index.ts";

const paragraphs = (count: number): Paragraph[] => Array.from({ length: count }, (_, i) =>
  ({ id: `p${i}`, type: i % 5 ? "action" : "sceneHeading", ...(i % 5 ? {} : { sceneId: `s${i}` }), runs: [{ text: `Line ${i} of it.` }] }));
const make = () => ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(20) } as never);
const entries = (doc: ScreenplayDoc) => (doc as unknown as { cache?: { entries: unknown } }).cache?.entries;
const send = (from: ScreenplayDoc, to: ScreenplayDoc) => to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)));
const inside = (doc: ScreenplayDoc) => doc as unknown as { entries(): unknown[]; readEntries(): { entries: unknown[] } };
/** What a copy with no cache reads. */
const read = (doc: ScreenplayDoc) => { const copy = new Y.Doc(); Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc.ydoc)); return new ScreenplayDoc(copy, { repair: false }).paragraphs(); };

test("loading Final Draft notes reads the paragraphs a bounded number of times", () => {
  const doc = new ScreenplayDoc(), cache = inside(doc), readEntries = cache.readEntries.bind(doc);
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const notes = letters.map((letter, i) =>
    `<ScriptNote Range="${i},${i + 1}"><Paragraph><Text>${letter}</Text></Paragraph></ScriptNote>`).join("");
  let reads = 0;
  cache.readEntries = () => { reads++; return readEntries(); };
  try {
    doc.load(parseFdx(`<FinalDraft DocumentType="Script"><Content><Paragraph Type="Action"><Text>${letters.join("")}</Text></Paragraph></Content><ScriptNotes>${notes}</ScriptNotes></FinalDraft>`));
    assert.ok(reads <= 3, `${reads} full reads for ${letters.length} notes`);
    assert.deepEqual(scriptNotes(doc).map(n => [n.text, n.state, n.from?.offset, n.to?.offset]),
      letters.map((letter, i) => [letter, "anchored", i, i + 1]));
  } finally { doc.ydoc.destroy(); }
});

test("only formatting leaves review positions intact across a follow-up", () => {
  const doc = make();
  const formatting: boolean[] = [];
  doc.body.observe((_event, tx) => formatting.push(onlyFormatsBody(tx, doc.body)));
  doc.formatRuns("p1", 2, 3, { "fdx:RevisionID": "1" });
  doc.setDeletionMarks("p1", [{ offset: 2, setId: "1" }]);
  doc.setType("p1", "dialogue");
  doc.deleteText("p1", 2, 1);
  doc.insertText("p1", 2, "a");
  doc.ydoc.transact(() => {
    doc.formatRuns("p1", 0, 1, { bold: true });
    doc.meta.set("note", "Read this again.");
  });
  assert.deepEqual(formatting, [true, true, false, false, false, false]);
  doc.ydoc.destroy();
});

test("opening a large draft keeps the formatting and breaks needed for the first edit near the end", () => {
  const lines = paragraphs(2400);
  for (const p of lines) p.runs = [
    { text: "A man waits across the street. ", italic: true },
    { text: "A light goes out upstairs." },
  ];
  const original = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: lines });
  let base: Uint8Array | undefined;
  const doc = ScreenplayDoc.fromUpdate(original.encodeState(), vector => { base = vector; });
  assert.deepEqual(base, Y.encodeStateVector(original.ydoc));
  assert.deepEqual(doc.paragraphs(), lines);
  const middle = Y.getItem(doc.ydoc.store, Y.createRelativePositionFromTypeIndex(doc.body, doc.range("p1200").start).item!);
  const right = middle.right;
  let reads = 0;
  Object.defineProperty(middle, "right", { get: () => { reads++; return right; }, configurable: true });
  try {
    doc.insertText("p2398", 8, "alone ");
    const at = doc.range("p2230").start - 1, point = doc.bodyCursor(at);
    assert.ok(point.item);
    assert.equal(point.start, at);
  } finally { Object.defineProperty(middle, "right", { value: right, writable: true }); }
  assert.equal(reads, 0);
  assert.deepEqual(inside(doc).entries(), inside(doc).readEntries().entries);
  original.ydoc.destroy();
  doc.ydoc.destroy();
});

test("opening positions do not outlive ID repairs or remote formatting before the first edit", () => {
  const original = new ScreenplayDoc(new Y.Doc(), { repair: false });
  const lines = paragraphs(120);
  for (const p of lines) p.runs = [{ text: "She takes a seat. ".repeat(55) }];
  lines[100]!.id = lines[70]!.id;
  original.load({ titlePage: [], paragraphs: lines });
  const state = original.encodeState();
  let vector: Uint8Array | undefined;
  const doc = ScreenplayDoc.fromUpdate(state, v => { vector = v; });
  const reference = ScreenplayDoc.fromUpdate(state);
  assert.deepEqual(vector, Y.encodeStateVector(original.ydoc));
  assert.deepEqual(doc.paragraphs(), reference.paragraphs());
  assert.equal(new Set(doc.paragraphs().map(p => p.id)).size, lines.length);
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.format("p112", 10, 500, { bold: true });
  send(peer, doc);
  doc.insertText("p112", 300, "now ");
  assert.deepEqual(inside(doc).entries(), inside(doc).readEntries().entries);
  send(doc, peer);
  assert.deepEqual(peer.toScript(), doc.toScript());
  for (const copy of [doc, original, peer, reference]) copy.ydoc.destroy();
});

test("review applies a saved draft and its later repairs together", () => {
  const source = new ScreenplayDoc(new Y.Doc(), { repair: false });
  const lines = paragraphs(200);
  lines[93]!.id = lines[17]!.id;
  source.load({ titlePage: [], paragraphs: lines });
  const base = source.encodeState(), vector = Y.encodeStateVector(source.ydoc);
  const edited = ScreenplayDoc.fromUpdate(base);
  const peer = ScreenplayDoc.fromUpdate(edited.encodeState());
  peer.format("p100", 1, 4, { bold: true });
  peer.insertText("p50", 5, "long ago ");
  edited.deleteText("p60", 2, 3);
  edited.splitParagraph("p85", 5);
  send(peer, edited);
  const update = Y.encodeStateAsUpdate(edited.ydoc, vector);
  const merged = ScreenplayDoc.fromUpdate(Y.mergeUpdates([base, update]));
  let opened: Uint8Array | undefined;
  const split = ScreenplayDoc.fromUpdate([base, update], v => { opened = v; });
  assert.deepEqual(opened, Y.encodeStateVector(edited.ydoc));
  assert.deepEqual(split.paragraphs(), edited.paragraphs());
  assert.deepEqual(split.encodeState(), merged.encodeState());
  assert.deepEqual(inside(split).entries(), inside(split).readEntries().entries);
  split.replaceText("p170", 0, 4, "Page");
  send(split, peer);
  assert.deepEqual(peer.toScript(), split.toScript());
  for (const doc of [source, edited, peer, merged, split]) doc.ydoc.destroy();
});

test("resolving a saved selection agrees with Yjs across splits, co-writers and Undo", () => {
  const doc = make(), { body, ydoc } = doc;
  const undo = new Y.UndoManager(body, { captureTimeout: 0 });
  const points = [0, 1, doc.range("p6").start + 1, doc.range("p6").start + 4, doc.range("p18").end, body.length];
  const anchors = points.flatMap(index => [-1, 0, 1].map(assoc => doc.relativePosition(index, assoc)));
  const notes = ydoc.getText("notes");
  notes.insert(0, "note");
  anchors.push(Y.createRelativePositionFromTypeIndex(notes, 1));
  const verify = () => {
    doc.paragraphs();
    for (const point of anchors) for (const follow of [true, false]) {
      const expected = Y.createAbsolutePositionFromRelativePosition(point, ydoc, follow);
      const actual = doc.absolutePosition(point, follow);
      assert.equal(actual?.type, expected?.type);
      assert.equal(actual?.assoc, expected?.assoc);
      assert.equal(actual?.index, expected?.index);
    }
  };
  verify();
  doc.deleteText("p6", 0, 7);
  verify();
  undo.undo();
  verify();
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText("p4", 0, "A boat 🚤");
  peer.splitParagraph("p6", 2, "action");
  send(peer, doc);
  verify();
  const end = doc.relativePosition(doc.range("p18").start + 5, -1);
  anchors.push(end);
  doc.deleteText("p18", 1, 6);
  verify();
  undo.undo();
  verify();
  undo.redo();
  verify();
  undo.destroy();
  peer.ydoc.destroy();
  ydoc.destroy();
});

test("indexed body offsets follow splits, joins, deleted text, Undo and co-writers", () => {
  const doc = make(), { body } = doc;
  const undo = new Y.UndoManager(body, { captureTimeout: 0 });
  const check = () => {
    const text = body.toString();
    doc.paragraphs();
    let at = 0;
    for (let item = body._start; item; item = item.right) {
      assert.equal(doc.itemStart(item), at);
      if (!item.deleted && item.countable) at += item.length;
    }
    for (let index = 0; index <= body.length; index++) {
      assert.equal(doc.bodySlice(index, index + 5), text.slice(index, index + 5));
      for (const assoc of [-1, 0, 1]) {
        const expected = Y.createRelativePositionFromTypeIndex(body, index, assoc);
        assert.ok(Y.compareRelativePositions(doc.relativePosition(index, assoc), expected));
        if (assoc === 1) {
          const id = expected.item;
          assert.deepEqual(textAt(doc, index, 1), id ? [[id.client, id.clock, 1]] : []);
        }
      }
    }
  };
  check();
  doc.insertText("p1", 2, "over\nthe bridge");
  doc.deleteText("p15", 1, 4);
  check();
  const tail = doc.splitParagraph("p2", 4);
  doc.splitParagraph("p8", 0);
  check();
  doc.mergeWithPrevious(tail);
  doc.mergeWithPrevious("p8");
  check();
  undo.undo();
  check();
  undo.redo();
  const other = ScreenplayDoc.fromUpdate(doc.encodeState());
  other.ydoc.transact(() => {
    other.insertText("p3", 2, "rain");
    other.deleteText("p18", 1, 4);
  });
  send(other, doc);
  check();
  doc.ydoc.transact(() => { body.delete(5, 3); body.insert(5, "car"); check(); });
  check();
  undo.destroy();
});

test("tracked breaks and multi-line edits read only the cached paragraphs they span", () => {
  const doc = make(), { body } = doc;
  doc.insertText("p17", 3, "over\nthe bridge");
  const tail = doc.splitParagraph("p17", 4);
  doc.splitParagraph(tail, 0);
  doc.paragraphs();
  const text = body.toString(), at = doc.range("p17").start;
  let reads = 0;
  body.toString = () => { reads++; return text; };
  for (let from = at - 2; from <= text.length; from++) {
    for (let to = from; to <= text.length + 1; to++) {
      assert.equal(doc.bodySlice(from, to), text.slice(from, to));
    }
  }
  assert.equal(doc.bodySlice(0, 1), "\n");
  assert.equal(doc.bodySlice(0, text.length), text);
  assert.equal(reads, 0);
});

test("newly split lines have their own indexed breaks and a right anchor at the end needs no text walk", () => {
  const doc = make(), { body, ydoc } = doc;
  doc.paragraphs();
  doc.bodyCursor(doc.range("p6").start);
  let id = "p19";
  ydoc.transact(() => {
    for (let i = 0; i < 20; i++) {
      id = doc.splitParagraph(id, plainText(doc.paragraph(id).runs).length);
      doc.insertText(id, 0, "A new line.");
    }
  });
  const offset = doc.range(id).start - 1;
  const marker = Y.getItem(ydoc.store, Y.createRelativePositionFromTypeIndex(body, offset).item!);
  const end = Y.createRelativePositionFromTypeIndex(body, body.length, 1);
  const { left } = marker, start = body._start;
  let reads = 0;
  Object.defineProperty(marker, "left", { configurable: true, get: () => { reads++; return left; } });
  Object.defineProperty(body, "_start", { configurable: true, get: () => { reads++; return start; } });
  try {
    assert.equal(doc.itemStart(marker), offset);
    assert.ok(Y.compareRelativePositions(doc.relativePosition(body.length, 1), end));
    assert.equal(reads, 0);
  } finally {
    Object.defineProperty(marker, "left", { configurable: true, writable: true, value: left });
    Object.defineProperty(body, "_start", { configurable: true, writable: true, value: start });
  }
  doc.mergeWithPrevious(id);
  assert.equal(doc.has(id), false);
  assert.deepEqual(doc.paragraphs(), read(doc));
});

test("reading unchanged lines does not recount past writers for each position", t => {
  const doc = make(), { ydoc, body } = doc;
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText("p1", 1, "more ");
  send(peer, doc);
  const lines = doc.paragraphs();
  const scans = t.mock.method(ydoc.store.clients, "values");
  const check = () => {
    const before = scans.mock.callCount();
    for (const { id } of lines) assert.ok(doc.linePosition(id));
    assert.ok(scans.mock.callCount() - before <= 1, "each line checked every writer");
  };
  check();
  const start = doc.bodyIndex({ paragraphId: "p7", offset: 0 });
  ydoc.transact(() => {
    doc.meta.set("title", "Morning");
    check();
    body.delete(start, 4);
    body.insert(start, "Word");
    assert.equal(doc.bodySlice(start, start + 4), "Word");
  });
  assert.deepEqual(doc.paragraphs(), read(doc));
  check();
});

test("a review anchor reuses its offset until its own line changes", () => {
  const doc = make();
  doc.insertText("p13", 6, "word");
  const at = () => doc.range("p13").start + 6;
  const id = Y.createRelativePositionFromTypeIndex(doc.body, at(), 1).item!;
  const item = Y.getItem(doc.ydoc.store, id);
  const position = () => doc.itemStart(item)! + id.clock - item.id.clock;
  assert.equal(position(), at());
  const { left } = item;
  let reads = 0;
  Object.defineProperty(item, "left", { configurable: true, get: () => { reads++; return left; } });
  try {
    doc.insertText("p2", 1, "new ");
    assert.equal(position(), at());
    assert.equal(reads, 0);
  } finally {
    Object.defineProperty(item, "left", { configurable: true, writable: true, value: left });
  }
  const tail = doc.splitParagraph("p13", 2);
  assert.equal(position(), doc.range(tail).start + 4);
  doc.mergeWithPrevious(tail);
  assert.equal(position(), at());
  doc.insertText("p13", 1, "new ");
  assert.equal(position(), at() + 4);
});

test("review replacements keep formatted runs and offsets live for other edits in the same transaction", () => {
  const doc = make();
  doc.paragraphs();
  const cached = entries(doc);
  const undo = new Y.UndoManager(doc.body);
  doc.ydoc.transact(() => {
    for (const id of ["p13", "p4", "p19"]) {
      const { start, end } = doc.range(id);
      doc.replaceFragment(start + 1, end, { runs: [
        { text: "Last", bold: true }, { text: " light\n", italic: true }, { text: "🌙", fdx: { Color: "#112233" } },
      ], paragraphs: [] });
      doc.replaceFragment(start, start + 1, { runs: [], paragraphs: [] });
      doc.replaceFragment(start, start, { runs: [{ text: "The " }], paragraphs: [] });
      assert.deepEqual(doc.paragraphs(), read(doc));
      assert.equal(entries(doc), cached);
    }
  });
  assert.deepEqual(doc.paragraphs(), read(doc));
  undo.undo();
  assert.deepEqual(doc.paragraphs(), paragraphs(20));
  undo.redo();
  assert.deepEqual(doc.paragraphs(), read(doc));
  undo.destroy();
});

test("a note or a setting doesn't make the script read all its text again", () => {
  const doc = make();
  doc.paragraphs();
  const before = entries(doc);
  doc.meta.set("note", { text: "Mind the lamp." });
  doc.meta.delete("note");
  assert.equal(doc.paragraphs().length, 20);
  assert.equal(entries(doc), before);
});

test("the locked scene list survives action edits and follows changes to headings", () => {
  const doc = make();
  const check = () => assert.deepEqual(doc.sceneHeadings(), read(doc).filter(p => p.type === "sceneHeading"));
  const original = doc.sceneHeadings();
  doc.insertText("p1", 0, "A ");
  const action = doc.splitParagraph("p1", 3, "action");
  assert.equal(doc.sceneHeadings(), original);
  doc.mergeWithPrevious(action);
  assert.equal(doc.sceneHeadings(), original);

  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.insertText("p2", 0, "A ");
  send(peer, doc);
  assert.equal(doc.sceneHeadings(), original);
  peer.insertText("p5", 0, "INT. ");
  send(peer, doc);
  check();
  assert.equal(plainText(original[1]!.runs), "Line 5 of it.");

  const scene = doc.splitParagraph("p3", 3, "sceneHeading");
  check();
  doc.mergeWithPrevious(scene);
  check();
  doc.setType("p4", "sceneHeading");
  check();
  doc.setType("p4", "action");
  check();
  const tail = doc.splitParagraph("p5", 3, "action");
  check();
  doc.mergeWithPrevious(tail);
  check();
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

test("new review records after a patch keep it current, but intervening text and format changes invalidate it", () => {
  const { doc, count, check } = pair();
  doc.paragraphs();
  count.reads = 0;
  doc.ydoc.transact(() => {
    doc.insertText("p3", 2, "city");
    doc.meta.set("review", true);
    check();
    doc.ydoc.getMap("moves").set("trace", 1);
  });
  check();
  assert.equal(count.reads, 0);
  doc.ydoc.transact(() => {
    doc.insertText("p3", 2, "town");
    doc.body.format(doc.range("p4").start, 2, { italic: true });
    doc.meta.set("review2", true);
  });
  check();
  assert.equal(count.reads, 1);
  doc.ydoc.transact(() => {
    doc.insertText("p3", 2, "dock");
    doc.body.delete(doc.range("p4").start, 1);
    doc.meta.set("review3", true);
  });
  check();
  assert.equal(count.reads, 2);
});

test("a remote update after a local patch in one transaction cannot pass for review metadata", () => {
  const { doc, other, check, send } = pair();
  other.format("p8", 2, 5, { bold: true });
  doc.ydoc.transact(() => {
    doc.insertText("p1", 0, "The ");
    send();
    doc.meta.set("review", true);
  });
  check();
  assert.equal(doc.paragraph("p8").runs[1]?.bold, true);
});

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
  assert.deepEqual(doc.changedRange(before, split), { from: 3, to: 4 });
  assert.equal(split[4]!.id, tail);
  assert.deepEqual(split[4]!.dual, before[3]!.dual);
  assert.equal(split[5], before[4]);
  assert.equal(doc.indexOf("p19"), 20);
  assert.deepEqual(doc.range("p19"), { start: last.start + 1, end: last.end + 1 });
  assert.equal(doc.mergeWithPrevious(tail), "p3");
  check();
  const joined = doc.paragraphs();
  assert.equal(doc.patchedRange(split, joined), undefined);
  assert.deepEqual(doc.changedRange(split, joined), { from: 3, to: 5 });
  assert.equal(doc.changedRange(before, joined), undefined);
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
    assert.equal(doc.changedRange(split, doc.paragraphs()), undefined);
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

test("a batch of co-writer edits shifts each later line once, including after the shift changes sign", () => {
  const { doc, other, count, send, check } = pair();
  const before = doc.paragraphs();
  const last = inside(doc).entries().at(-1) as { start: number };
  const previous = last.start;
  let start = previous, writes = 0;
  Object.defineProperty(last, "start", {
    get: () => start,
    set: (at: number) => { writes++; start = at; },
  });
  count.reads = 0;
  other.ydoc.transact(() => {
    other.insertText("p0", 0, "A");
    other.insertText("p0", 4, "B");
    other.deleteText("p3", 0, 7);
    other.insertText("p4", 0, "12345");
    other.replaceText("p9", 3, 5, "first");
    other.insertText("p9", plainText(other.paragraph("p9").runs).length, "!");
    other.deleteText("p17", 0, 1);
  });
  send();
  check();
  const after = doc.paragraphs();
  assert.deepEqual(after, other.paragraphs());
  assert.deepEqual(doc.patchedRange(before, after), { from: 0, to: 18 });
  assert.equal(after[19], before[19]);
  assert.equal(count.reads, 0);
  assert.notEqual(start, previous);
  assert.equal(writes, 1);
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

test("Undo reads one whole line only when the step and all its formatting fit", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(120) });
  const undo = new Y.UndoManager(doc.body, { captureTimeout: 0 });
  const check = () => assert.deepEqual(inside(doc).entries(), inside(doc).readEntries().entries);
  const step = (edit: () => void, local: boolean) => {
    const before = doc.paragraphs();
    doc.ydoc.transact(edit);
    const after = doc.paragraphs();
    check();
    undo.undo();
    const restored = doc.paragraphs();
    assert.deepEqual(restored, before);
    if (local) assert.deepEqual(doc.patchedRange(after, restored), { from: 101, to: 102 });
    check();
    undo.redo();
    assert.deepEqual(doc.paragraphs(), after);
    check();
  };
  step(() => doc.insertText("p101", 3, "two ", { bold: true }), true);
  step(() => doc.format("p101", 2, 7, { italic: true }), true);
  step(() => doc.deleteText("p101", 3, 4), true);
  // A second change lies beyond the next break, or before the place the writer remembers.
  for (const other of ["p102", "p3"]) step(() => {
    doc.insertText(other, 4, "X");
    doc.insertText("p101", 3, "Y");
  }, false);
  step(() => doc.body.format(doc.range("p101").start + 2, 41, { underline: true }), false);
  step(() => doc.insertText("p101", 3, "word\nword"), false);
  step(() => doc.splitParagraph("p101", 4), false);
  undo.destroy();
  doc.ydoc.destroy();
});

test("restoring separate passages in one walk writes the same Yjs operations as individual replacements", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(160) });
  for (let i = 4; i < 160; i += 7) {
    doc.format("p" + i, 1, 9, { italic: true });
    doc.insertText("p" + i, 4, "later ", { bold: true });
  }
  const control = ScreenplayDoc.fromUpdate(doc.encodeState());
  // Two independent runs from the same writer. Compare the character IDs as well as the wording.
  control.ydoc.clientID = doc.ydoc.clientID;
  const undo = new Y.UndoManager(doc.body, { captureTimeout: 0 });
  const referenceUndo = new Y.UndoManager(control.body, { captureTimeout: 0 });
  const check = () => {
    assert.deepEqual(inside(doc).entries(), inside(doc).readEntries().entries);
    assert.deepEqual(doc.paragraphs(), control.paragraphs());
    assert.deepEqual(doc.encodeState(), control.encodeState());
  };
  for (let round = 0; round < 8; round++) {
    const parts: { from: number; to: number; fragment: BodyFragment }[] = [];
    for (let i = round; i < 160; i += 5) {
      const { start, end } = doc.range("p" + i);
      const from = start + i % 3, to = Math.min(from + i % 6, end);
      const runs: BodyFragment["runs"] = i % 3 ? [{ text: "This ", bold: true }, { text: i % 4 ? "way" : "way\nout", italic: true }] : [];
      parts.push({ from, to, fragment: { runs, paragraphs: [] } });
    }
    doc.replaceFragments(parts);
    control.ydoc.transact(() => {
      for (const { from, to, fragment } of parts.toReversed()) control.replaceFragment(from, to, fragment);
    });
    check();
    undo.undo();
    referenceUndo.undo();
    check();
    undo.redo();
    referenceUndo.redo();
    check();
  }
  const old = doc.encodeState(), fragment = { runs: [], paragraphs: [] };
  for (const at of [4, 5, 6, NaN, doc.body.length + 1]) {
    assert.throws(() => doc.replaceFragments([{ from: 4, to: 6, fragment }, { from: at, to: at, fragment }]), RangeError);
    assert.deepEqual(doc.encodeState(), old);
  }
  undo.destroy();
  referenceUndo.destroy();
  control.ydoc.destroy();
  doc.ydoc.destroy();
});

test("a batch of restorations shifts the last untouched line once", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(130) });
  const cache = inside(doc).entries();
  const tail = cache.at(-1) as { start: number };
  const parts = Array.from({ length: 128 }, (_, i) => {
    const from = doc.range("p" + i).start + 2;
    return { from, to: from + 1, fragment: { runs: [{ text: "more", bold: true as const }], paragraphs: [] } };
  });
  let at = tail.start, shifts = 0;
  Object.defineProperty(tail, "start", {
    get: () => at, set: (value: number) => { shifts++; at = value; }, configurable: true,
  });
  try { doc.replaceFragments(parts); }
  finally { Object.defineProperty(tail, "start", { value: at, writable: true }); }
  assert.equal(shifts, 1);
  assert.equal(inside(doc).entries(), cache);
  assert.deepEqual(cache, inside(doc).readEntries().entries);
  doc.ydoc.destroy();
});

test("a restored line reuses both ends of each word until the next edit", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(120) });
  const { body, ydoc } = doc;
  const undo = new Y.UndoManager([body, doc.meta], { captureTimeout: Infinity });
  doc.paragraphs();
  for (let i = 0; i < 40; i++) {
    doc.insertText("p101", 3 + i, "x");
    doc.meta.set("proposal", i);
  }
  undo.undo();
  undo.redo();
  const at = doc.range("p101").start + 42;
  const expected = Y.createRelativePositionFromTypeIndex(body, at);
  const item = Y.getItem(ydoc.store, expected.item!) as Y.Item;
  const { left } = item;
  let reads = 0;
  Object.defineProperty(item, "left", { configurable: true, get: () => { reads++; return left; } });
  try {
    assert.equal(doc.itemStart(item), at);
    assert.equal(reads, 0);
    assert.equal(doc.bodyCursor(at).start, at);
  } finally {
    Object.defineProperty(item, "left", { configurable: true, writable: true, value: left });
  }
  doc.insertText("p99", 1, "Earlier ");
  assert.equal(doc.itemStart(item), at + 8);
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.replaceText("p101", 42, 43, "M");
  send(peer, doc);
  const moved = doc.relativePosition(at + 8, 0);
  assert.ok(!Y.compareRelativePositions(moved, expected));
  assert.ok(Y.compareRelativePositions(moved, Y.createRelativePositionFromTypeIndex(body, at + 8)));
  assert.deepEqual(doc.paragraphs(), read(doc));
  peer.ydoc.destroy();
  undo.destroy();
  ydoc.destroy();
});

test("repeating the same Undo step skips old deletions but still sees changes made in the gap", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(120) });
  const { body, ydoc } = doc;
  const undo = new Y.UndoManager([body, doc.meta], { captureTimeout: Infinity });
  doc.paragraphs();
  for (let i = 0; i < 20; i++) {
    doc.insertText("p101", 3 + i, "x");
    doc.meta.set("proposal", i);
  }
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  let old: Y.Item | undefined;
  for (let i = 0; i < 12; i++) {
    if (i === 3) old = Y.getItem(ydoc.store, doc.relativePosition(doc.range("p101").start + 10, 1).item!) as Y.Item;
    undo.undo();
    undo.redo();
  }
  assert.ok(old?.deleted);
  const { right } = old;
  let reads = 0;
  Object.defineProperty(old, "right", { configurable: true, get: () => { reads++; return right; } });
  try {
    for (let i = 0; i < 10; i++) {
      undo.undo();
      undo.redo();
    }
  } finally {
    Object.defineProperty(old, "right", { configurable: true, writable: true, value: right });
  }
  assert.equal(reads, 0, `crossed an old deletion ${reads} times`);
  peer.insertText("p101", 10, "peer");
  send(peer, doc);
  assert.ok(plainText(doc.paragraph("p101").runs).includes("peer"));
  assert.deepEqual(doc.paragraphs(), read(doc));
  undo.undo();
  assert.deepEqual(doc.paragraphs(), read(doc));
  undo.redo();
  assert.deepEqual(doc.paragraphs(), read(doc));
  peer.ydoc.destroy();
  undo.destroy();
  ydoc.destroy();
});

test("repeating Undo and Redo in a heavily revised line keeps the rest of the draft cached", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: paragraphs(120) });
  const undo = new Y.UndoManager([doc.body, doc.meta], { captureTimeout: Infinity });
  const before = doc.paragraphs();
  // Each key also updates a pending proposal, leaving separate character IDs.
  for (let i = 0; i < 120; i++) {
    doc.insertText("p101", 3 + i, "x");
    doc.meta.set("proposal", i);
  }
  const after = doc.paragraphs();
  for (let i = 0; i < 40; i++) {
    const current = doc.paragraphs();
    undo.undo();
    const restored = doc.paragraphs();
    assert.deepEqual(restored, before);
    assert.deepEqual(doc.patchedRange(current, restored), { from: 101, to: 102 });
    undo.redo();
    assert.deepEqual(doc.paragraphs(), after);
    assert.deepEqual(doc.patchedRange(restored, doc.paragraphs()), { from: 101, to: 102 });
  }
  assert.deepEqual(inside(doc).entries(), inside(doc).readEntries().entries);
  undo.destroy();
  doc.ydoc.destroy();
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
