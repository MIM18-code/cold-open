// The script's own formatting in its Y.Text (body-text.ts): what one writer sets never runs on because of another's edit.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";

import { deletions, deltaOf, indexedText, ownMarkers } from "../src/body-text.ts";
import { moveScene, plainText, sceneBlocks, ScreenplayDoc, setSceneColor, type Paragraph } from "../src/index.ts";

const LINES: Paragraph[] = ([
  ["h1", "sceneHeading", "INT. BARN - DAY"], ["a1", "action", "Hay falls slowly down."], ["h2", "sceneHeading", "EXT. YARD - DAY"],
  ["a2", "action", "Hens scatter."], ["h3", "sceneHeading", "INT. SILO - NIGHT"], ["a3", "action", "Dust settles."],
] as const).map(([id, type, text]) => ({ id, type, runs: [{ text }], ...(type === "sceneHeading" ? { sceneId: id } : {}) }));

test("replacing many passages counts each new deletion without recounting the earlier ones", () => {
  const peer = new Y.Doc(), doc = new Y.Doc();
  peer.getText().insert(0, "a".repeat(512));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  const text = doc.getText();
  text.insert(512, "b".repeat(256));
  const tx = doc.transact(transaction => {
    for (let i = 0; i < 64; i++) text.delete(0, 2);
    assert.equal(deletions(transaction), 128);
    const first = transaction.deleteSet.clients.get(peer.clientID)![0]!;
    const { len } = first;
    let reads = 0;
    Object.defineProperty(first, "len", { configurable: true, get: () => { reads++; return len; } });
    try {
      for (let i = 1; i <= 128; i++) {
        text.delete(0, 2);
        text.delete(text.length - 1, 1);
        assert.equal(deletions(transaction), 128 + 3 * i);
      }
    } finally { Object.defineProperty(first, "len", { value: len, writable: true }); }
    assert.ok(reads < 4, `read the first deletion ${reads} times`);
    return transaction;
  });
  // The observer sees merged spans from both writers.
  assert.equal(tx.deleteSet.clients.size, 2);
  assert.equal(deletions(tx), 512);
  assert.equal(text.toString(), "a".repeat(128) + "b".repeat(128));
  doc.destroy();
  peer.destroy();
});

interface Pair { a: ScreenplayDoc; b: ScreenplayDoc; undo: Y.UndoManager; sync: () => void }

/** Runs with either writer having the lower client ID, which decides who comes first at one place. */
function writers(run: (pair: Pair) => void): void {
  for (const [first, second] of [[10, 20], [20, 10]]) {
    const origin = new Y.Doc();
    origin.clientID = 1;
    const base = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES }, origin).encodeState();
    const [a, b] = [first!, second!].map((client) => {
      const doc = ScreenplayDoc.fromUpdate(base);
      doc.ydoc.clientID = client;
      return doc;
    }) as [ScreenplayDoc, ScreenplayDoc];
    const sync = () => {
      for (let round = 0; round < 2; round++) for (const [to, from] of [[b, a], [a, b]] as const) to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)), "remote");
      assert.deepEqual(a.toScript(), b.toScript());
    };
    run({ a, b, undo: new Y.UndoManager([a.body, a.meta], { captureTimeout: 0 }), sync });
  }
}

/** Each line as "id:type:text", with its bold text in stars and any other field after it. */
const lines = (doc: ScreenplayDoc) => doc.paragraphs().map(({ id, type, runs, sceneId, ...rest }) =>
  [id, type, runs.map((run) => run.bold ? `*${run.text}*` : run.text).join("") + (Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "")].join(":"));
const line = (doc: ScreenplayDoc, id: string) => lines(doc).find((text) => text.startsWith(`${id}:`));
const unchanged = (doc: ScreenplayDoc, ...ids: string[]) => {
  for (const id of ids) {
    const { type, runs, sceneId } = LINES.find((paragraph) => paragraph.id === id)!;
    assert.deepEqual(doc.paragraph(id), { id, type, runs, ...(sceneId ? { sceneId } : {}) });
  }
};
/** Each character with its attributes: toDelta() also starts a new piece at a marker that changes nothing. */
const characters = (body: Y.Text) => (body.toDelta() as { insert: string; attributes?: object }[]).flatMap(({ insert, attributes = {} }) =>
  [...insert].map((char) => char + JSON.stringify(Object.entries(attributes).sort())));
const markers = ({ body }: ScreenplayDoc) => {
  let count = 0;
  for (let item = body._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentFormat) count++;
  return count;
};

test("a change that keeps some text as it is goes on after it, also with no attributes given", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [{ id: "a", type: "action", runs: [{ text: "ABCDE" }] }] });
  doc.body.applyDelta([{ retain: 1 }, { retain: 2, attributes: {} }, { delete: 1 }]);
  assert.equal(plainText(doc.paragraphs()[0]!.runs), "ABDE");
});

test("one writer's edits do what they do in any Y.Text", () => {
  for (let seed = 1; seed <= 300; seed++) {
    let state = seed;
    const pick = (count: number) => Math.floor((state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296 * count);
    const attributes = () => Object.fromEntries(["bold", "color", "id"].filter(() => pick(2)).map((key) => [key, pick(4) ? pick(3) + 1 : null]));
    const [own, plain] = [new Y.Doc().getText(), new Y.Doc().getText()];
    ownMarkers(own);
    const copy = new Y.Doc().getText();
    own.observe((event) => {
      assert.deepEqual(event.delta, deltaOf(event));
      copy.applyDelta(event.delta);
    });
    for (let step = 0; step < 40; step++) {
      const at = pick(own.length + 1), length = pick(own.length - at + 1), given = attributes(), text = "abcdefgh".slice(0, 1 + pick(4));
      const edit = [
        (body: Y.Text) => body.insert(at, text, { ...given }),
        (body: Y.Text) => { if (length) body.delete(at, length); },
        (body: Y.Text) => { if (length) body.format(at, length, { ...given }); },
        (body: Y.Text) => body.applyDelta([...(at ? [{ retain: at }] : []), { insert: text, attributes: { ...given } }, ...(length ? [{ delete: length }] : []), { insert: "z" }]),
      ][pick(4)]!;
      edit(own);
      edit(plain);
      assert.deepEqual(characters(own), characters(plain), `seed ${seed}, step ${step}`);
      // Observers are told of the text, not of formatting alone.
      assert.equal(copy.toString(), own.toString());
    }
    own.delete(0, own.length);
    assert.equal(own.length, 0);
  }
});

test("a single insertion reports its actual marks, and a second edit in the transaction cancels that shortcut", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES });
  const { body, ydoc } = doc;
  const undo = new Y.UndoManager(body, { captureTimeout: 0 });
  const seen: unknown[] = [];
  body.observe(event => {
    assert.deepEqual(event.delta, deltaOf(event));
    seen.push(event.delta);
  });
  const at = doc.bodyIndex({ paragraphId: "a3", offset: 3 });
  const attributes = { bold: true, "fdx:RevisionID": "2" };
  doc.insertFormatted("a3", 3, "one", attributes);
  assert.deepEqual(seen[0], [{ retain: at }, { insert: "one", attributes }]);
  doc.insertText("a3", 4, "a", { bold: false });
  assert.deepEqual(seen[1], [{ retain: at + 1 }, { insert: "a", attributes: { "fdx:RevisionID": "2" } }]);
  ydoc.transact(() => {
    doc.insertText("a3", 5, "X");
    doc.insertText("a1", 1, "Y");
  });
  ydoc.transact(() => {
    doc.insertText("a3", 6, "Z");
    doc.deleteText("a1", 0, 1);
  });
  undo.undo();
  undo.redo();
  assert.equal(seen.length, 6);
});

test("a change of element type reports no inserted or deleted text without traversing the script", () => {
  const doc = ScreenplayDoc.fromScript({
    titlePage: [],
    paragraphs: Array.from({ length: 100 }, (_, i) => ({ id: String(i), type: "action", runs: [{ text: "The wind comes up." }] })),
  });
  const { body, ydoc } = doc;
  const first = body._start!, right = first.right;
  let reads = 0;
  const events: unknown[] = [];
  body.observe(event => {
    Object.defineProperty(first, "right", { get: () => { reads++; return right; }, configurable: true });
    try { events.push(event.delta); }
    finally { Object.defineProperty(first, "right", { value: right, writable: true }); }
    assert.deepEqual(event.delta, deltaOf(event));
  });
  doc.setType("99", "dialogue");
  doc.setType("99", "sceneHeading");
  doc.format("99", 4, 4, { bold: true });
  assert.deepEqual(events, [[], [], []]);
  assert.equal(reads, 0);
  ydoc.transact(() => {
    doc.setType("99", "action");
    doc.insertText("97", 5, "snow");
  });
  assert.deepEqual(events.at(-1), [{ retain: doc.range("97").start + 5 }, { insert: "snow" }]);
  ydoc.transact(() => {
    doc.deleteText("97", 5, 4);
    doc.setType("99", "dialogue");
  });
  assert.deepEqual(events.at(-1), [{ retain: doc.range("97").start + 5 }, { delete: 4 }]);
  ydoc.destroy();
});

test("review metadata around one change leaves its text delta intact", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES });
  const { body, ydoc, meta } = doc;
  const first = body._start!, right = first.right;
  let reads = 0, checked = 0;
  body.observe(event => {
    Object.defineProperty(first, "right", { get: () => { reads++; return right; }, configurable: true });
    try { void event.delta; }
    finally { Object.defineProperty(first, "right", { value: right, writable: true }); }
    assert.deepEqual(event.delta, deltaOf(event));
    checked++;
  });
  const at = doc.range("a3").start + 2;
  meta.set("proposal", true);
  ydoc.transact(() => {
    meta.delete("proposal");
    body.insert(at, "snow", { italic: true });
    meta.set("where", at);
  });
  ydoc.transact(() => {
    meta.delete("where");
    body.delete(at, 4);
    meta.set("removed", 4);
  });
  assert.equal(reads, 0);
  ydoc.transact(() => {
    meta.set("decision", true);
    body.insert(at, "mist");
    meta.set("history", "mist");
    body.delete(at + 2, 1);
  });
  assert.equal(checked, 3);
  ydoc.destroy();
});

test("deletion deltas count text across marks and include any further edits in the transaction", () => {
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES });
  const { body, ydoc } = doc;
  const seen: unknown[] = [];
  body.observe(event => {
    assert.deepEqual(event.delta, deltaOf(event));
    seen.push(event.delta);
  });
  doc.format("a1", 2, 5, { bold: true });
  const at = doc.bodyIndex({ paragraphId: "a1", offset: 1 });
  doc.deleteText("a1", 1, 6);
  assert.deepEqual(seen.at(-1), [{ retain: at }, { delete: 6 }]);
  doc.deleteText("a1", 1, 2);
  assert.deepEqual(seen.at(-1), [{ retain: at }, { delete: 2 }]);
  ydoc.transact(() => {
    doc.deleteText("a3", 1, 2);
    doc.deleteText("a1", 2, 1);
  });
  ydoc.transact(() => {
    body.applyDelta([{ retain: at }, { delete: 2 }]);
    body.insert(at, "up");
  });
  body.delete(0, body.length + 5);
  assert.equal(body.length, 0);
  assert.equal(seen.length, 6);
  ydoc.destroy();
});

test("a co-writer's single insertion and deletion keep the formatting at the edit and leave later paragraphs alone", () => {
  const a = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES });
  a.format("a1", 1, 9, { bold: true, italic: true });
  const b = ScreenplayDoc.fromUpdate(a.encodeState());
  const send = () => {
    const before = b.paragraphs();
    b.applyUpdate(Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(b.ydoc)), "remote");
    const after = b.paragraphs();
    assert.deepEqual(b.patchedRange(before, after), { from: 1, to: 2 });
    assert.equal(after.at(-1), before.at(-1));
    assert.deepEqual(b.toScript(), a.toScript());
  };
  a.insertText("a1", 4, "there");
  send();
  a.deleteText("a1", 5, 2);
  send();
  a.ydoc.destroy();
  b.ydoc.destroy();
});

test("a writer can keep typing far down a draft as a peer edits on either side of the caret", () => {
  const paragraphs = Array.from({ length: 320 }, (_, i): Paragraph => ({
    id: `a${i}`, type: "action", runs: [{ text: `A line in the draft with several words. ${i}` }],
  }));
  const a = ScreenplayDoc.fromScript({ paragraphs, titlePage: [] }), b = ScreenplayDoc.fromUpdate(a.encodeState());
  a.body.observe(event => assert.deepEqual(event.delta, deltaOf(event)));
  const send = (from: ScreenplayDoc, to: ScreenplayDoc) =>
    to.applyUpdate(Y.encodeStateAsUpdate(from.ydoc, Y.encodeStateVector(to.ydoc)), "remote");
  const checkCaret = () => {
    const at = a.bodyIndex({ paragraphId: "a290", offset: 8 });
    for (const index of [0, 1, at - 6_000, at - 257, at - 256, at - 255, at - 1, at, at + 1, a.body.length - 1, a.body.length]) {
      for (const side of [-1, 0, 1]) assert.deepEqual(a.relativePosition(index, side), Y.createRelativePositionFromTypeIndex(a.body, index, side));
    }
  };
  a.ydoc.on("beforeAllTransactions", checkCaret);
  let text = plainText(a.paragraph("a290").runs);
  for (let i = 0; i < 12; i++) {
    a.insertText("a290", 5 + i, "x", { bold: true });
    text = text.slice(0, 5 + i) + "x" + text.slice(5 + i);
    send(a, b);
    b.ydoc.transact(() => {
      b.insertText(`a${i}`, 3, "one");
      b.deleteText(`a${30 + i}`, 1, 2);
      b.insertText("a319", 0, "end");
      if (i === 6) b.format("a90", 1, 3, { italic: true });
    });
    send(b, a);
    checkCaret();
    assert.equal(plainText(a.paragraph("a290").runs), text);
    assert.deepEqual(a.toScript(), b.toScript());
  }
  const fresh = ScreenplayDoc.fromUpdate(a.encodeState());
  assert.deepEqual(fresh.toScript(), a.toScript());
  for (const doc of [a, b, fresh]) doc.ydoc.destroy();
});

test("opening positions match the normal Yjs runs across soft breaks, cuts and a co-writer's formatting", () => {
  const source = new Y.Doc(), other = new Y.Doc();
  const body = source.getText(), peer = other.getText();
  ownMarkers(body);
  ownMarkers(peer);
  const line = "One. Two. Three. 🌒".repeat(300);
  for (let i = 0; i < 24; i++) {
    body.insert(body.length, "\n", { id: String(i), type: "action" });
    body.insert(body.length, line, { italic: true, color: i % 2 ? "blue" : "black" });
    body.insert(body.length, "\n", { soft: true });
    body.insert(body.length, "She looks over.", { revision: String(i) });
  }
  Y.applyUpdate(other, Y.encodeStateAsUpdate(source));
  peer.format(6_000, 13_000, { bold: true });
  body.delete(24_000, 120);
  Y.applyUpdate(source, Y.encodeStateAsUpdate(other, Y.encodeStateVector(source)));
  const indexed = indexedText(body)!;
  assert.deepEqual(indexed.runs, body.toDelta());
  assert.equal(indexed.byId.size, 24);
  for (const [id, item] of indexed.byId) assert.equal(indexed.byItem.get(item), id);
  for (const index of [104_100, 8_320, 70_350, 15_000]) {
    const copy = new Y.Doc(), fresh = copy.getText();
    ownMarkers(fresh);
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(source));
    copy.clientID = source.clientID;
    for (const text of [body, fresh]) text.insert(index, "late");
    assert.deepEqual(body.toDelta(), fresh.toDelta());
    assert.deepEqual(Y.encodeStateAsUpdate(source), Y.encodeStateAsUpdate(copy));
    copy.destroy();
  }
  source.destroy();
  other.destroy();
});

test("the opening read leaves embeds and snapshot formatting to Yjs", () => {
  const doc = new Y.Doc(), body = doc.getText();
  body.insert(0, "Night. ".repeat(16_000));
  body.insertEmbed(20, { imported: true });
  assert.equal(indexedText(body), undefined);
  body.delete(20, 1);
  body.format(10_000, 4, { ychange: { type: "added" } });
  assert.equal(indexedText(body), undefined);
  doc.destroy();
});

test("editing earlier pages reuses the formatting already read on the way down", () => {
  const paragraphs = Array.from({ length: 640 }, (_, i): Paragraph => ({
    id: String(i), type: i % 2 ? "action" : "dialogue",
    runs: [{ text: "Clouds drift", italic: true }, { text: " past the moon." }, { text: " She turns.", bold: true }],
  }));
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
  doc.insertText("635", 7, "still ");
  const first = doc.body._start!, right = first.right;
  let reads = 0;
  Object.defineProperty(first, "right", { get: () => { reads++; return right; }, configurable: true });
  try {
    for (const i of [605, 550, 480, 275, 200]) {
      doc.insertText(String(i), 7, "still ");
      doc.format(String(i), 8, 5, { underline: true });
      doc.deleteText(String(i), 14, 2);
    }
  } finally { Object.defineProperty(first, "right", { value: right, writable: true }); }
  assert.equal(reads, 0);
  const copy = ScreenplayDoc.fromUpdate(doc.encodeState());
  assert.deepEqual(copy.toScript(), doc.toScript());
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  peer.ydoc.transact(() => {
    peer.insertText("30", 5, " dark");
    peer.deleteText("151", 4, 5);
  });
  doc.applyUpdate(peer.encodeState(), "remote");
  doc.insertText("90", 7, "tall ");
  peer.insertText("90", 7, "tall ");
  assert.deepEqual(doc.body.toDelta(), peer.body.toDelta());
  assert.deepEqual(doc.toScript(), peer.toScript());
  for (const d of [doc, copy, peer]) d.ydoc.destroy();
});

test("returning to later pages skips the middle even after typing on the first page", () => {
  const paragraphs = Array.from({ length: 640 }, (_, i): Paragraph => ({
    id: String(i), type: "action",
    runs: [{ text: "Clouds drift", italic: true }, { text: " past the moon." }, { text: " She turns.", bold: true }],
  }));
  const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs });
  doc.insertText("638", 20, "low ");
  const id = Y.createRelativePositionFromTypeIndex(doc.body, doc.range("310").start).item!;
  const middle = Y.getItem(doc.ydoc.store, id), right = middle.right;
  let reads = 0;
  Object.defineProperty(middle, "right", { get: () => { reads++; return right; }, configurable: true });
  try {
    for (const line of ["180", "620", "1", "611", "0", "575"]) {
      doc.insertText(line, 20, "new ");
      doc.format(line, 20, 3, { underline: true });
    }
  } finally { Object.defineProperty(middle, "right", { value: right, writable: true }); }
  assert.equal(reads, 0);
  const copy = ScreenplayDoc.fromUpdate(doc.encodeState());
  assert.deepEqual(copy.toScript(), doc.toScript());
  doc.ydoc.destroy();
  copy.ydoc.destroy();
});

test("a formatting change across stored positions and a co-writer's changes invalidate the affected samples", () => {
  const d = new Y.Doc(), text = d.getText();
  ownMarkers(text);
  for (let i = 0; i < 400; i++) text.insert(text.length, "Clouds drift across the sky. ", { italic: i % 2 === 0 });
  const other = new Y.Doc(), peer = other.getText();
  ownMarkers(peer);
  const sync = (a: Y.Doc, b: Y.Doc) => Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  function compare(index: number, words: string) {
    const fresh = new Y.Doc(), body = fresh.getText();
    ownMarkers(body);
    sync(d, fresh);
    fresh.clientID = d.clientID;
    body.insert(index, words);
    text.insert(index, words);
    assert.deepEqual(text.toDelta(), body.toDelta());
    assert.deepEqual(Y.encodeStateAsUpdate(d), Y.encodeStateAsUpdate(fresh));
    fresh.destroy();
  }
  text.insert(11000, "End.");
  text.insert(1300, "Beginning.");
  text.format(1400, 7000, { bold: true });
  compare(7500, "Still bold.");
  compare(9500, "Beyond it.");
  text.insert(1550, "Earlier.");
  sync(d, other);
  peer.format(5200, 4800, { underline: true });
  sync(other, d);
  compare(9600, "Later.");
  d.destroy();
  other.destroy();
});

test("an edit that starts near the last one writes what it writes from the start of the script", () => {
  for (let seed = 1; seed <= 8; seed++) for (const batch of [false, true]) {
    let state = seed;
    const pick = (count: number) => Math.floor((state = (state * 1664525 + 1013904223) % 4294967296) / 4294967296 * count);
    const edits = Array.from({ length: 120 }, (_, i) => ({ what: pick(12), at: pick(3) ? 24_000 / 120 * i + pick(400) : pick(24_000), length: 1 + pick(90), value: pick(4) ? pick(3) + 1 : null }));
    const texts = [true, false].map((isNear) => {
      const doc = new Y.Doc(), body = doc.getText();
      doc.clientID = 1;
      ownMarkers(body);
      for (let i = 0; i < 400; i++) body.applyDelta([{ retain: body.length }, { insert: "\n", attributes: { id: i } }, { insert: "A line of the script that is long enough to count.".slice(i % 9) }]);
      const run = () => {
        for (const { what, at, length, value } of edits) doc.transact(transaction => {
          // After an edit at the start, the next one goes from there.
          if (!isNear) body.applyDelta([{ retain: 1 }]);
          const split = (index: number) => Y.getItemCleanStart(transaction, Y.createRelativePositionFromTypeIndex(body, index).item!);
          const start = Math.min(at, body.length - 200), attributes = { [what % 2 ? "bold" : "id"]: value };
          if (what < 3) body.insert(start, "word", what ? undefined : attributes);
          else if (what < 5) body.insert(start, "\n", { id: `new ${at}` });
          else if (what < 7) body.delete(start, length);
          else if (what < 9) body.format(start, length, attributes);
          else if (what < 11) body.applyDelta([{ retain: start }, { delete: length }, { insert: "other words" }, { retain: length }, { retain: length, attributes }]);
          // As Undo and a co-writer's changes do, without going through the text's own functions.
          else split(start >> 1).delete(transaction);
          if (start > 456) split(start - 256 - length);
        });
      };
      if (batch) doc.transact(run);
      else run();
      const items: unknown[] = [];
      for (let item = body._start; item; item = item.right) for (let i = 0; i < item.length; i++)
        items.push([item.id.client, item.id.clock + i, item.deleted, item.content instanceof Y.ContentFormat && !item.deleted ? [item.content.key, item.content.value] : ""]);
      return items;
    });
    assert.deepEqual(texts[0], texts[1], `seed ${seed}, batch ${batch}`);
  }
});

test("a deleted line takes its markers along, and Undo brings them back", () => {
  writers(({ a, undo }) => {
    const before = markers(a), text = lines(a);
    a.format("a1", 4, 5, { bold: true });
    undo.stopCapturing();
    a.deleteParagraph("a1");
    assert.ok(markers(a) < before);
    undo.undo();
    assert.equal(line(a, "a1"), "a1:action:Hay *falls* slowly down.");
    undo.undo();
    assert.deepEqual(lines(a), text);
    assert.equal(markers(a), before);
  });
});

test("two deletions at the same moment, or Undo after a co-writer's, leave the formatting of all other lines alone", () => {
  writers(({ a, b, sync }) => {
    a.format("a1", 4, 5, { bold: true });
    a.format("a1", 10, 6, { bold: true });
    sync();
    a.deleteText("a1", 4, 6);
    b.deleteText("a1", 9, 7);
    sync();
    assert.equal(line(a, "a1"), "a1:action:Hay  down.");
    unchanged(a, "h2", "a2", "h3", "a3");
  });
  writers(({ a, b, undo, sync }) => {
    a.format("a1", 4, 5, { bold: true });
    b.format("a1", 10, 6, { bold: true });
    sync();
    undo.stopCapturing();
    b.deleteText("a1", 9, 1);
    sync();
    undo.undo();
    sync();
    assert.equal(line(a, "a1"), "a1:action:Hay falls*slowly* down.");
    unchanged(a, "h2", "a2", "h3", "a3");
  });
});

test("Undo of a field or a mark that a co-writer has changed since does not give it to the lines below", () => {
  writers(({ a, b, undo, sync }) => {
    setSceneColor(a, "h1", "#ff0000");
    sync();
    setSceneColor(b, "h1", "#00ff00");
    sync();
    undo.undo();
    sync();
    unchanged(a, "a1", "h2", "a2", "h3", "a3");
  });
  writers(({ a, b, undo, sync }) => {
    a.format("a1", 0, 22, { bold: true });
    sync();
    b.format("a1", 4, 5, { bold: false });
    sync();
    undo.undo();
    sync();
    unchanged(a, "h2", "a2", "h3", "a3");
  });
});

test("an emptied line keeps its type, and so does the line below it, whatever a co-writer does there", () => {
  for (const edit of [
    (doc: ScreenplayDoc) => void doc.splitParagraph("a1", 0),
    (doc: ScreenplayDoc) => doc.deleteParagraph("a1"),
    (doc: ScreenplayDoc) => doc.setType("a1", "transition"),
    (doc: ScreenplayDoc) => void moveScene(doc, "h3", "h2"),
  ]) writers(({ a, b, sync }) => {
    a.deleteText("a1", 0, 22);
    edit(b);
    sync();
    unchanged(a, "h1", "h2", "a2", "h3", "a3");
  });
});

test("Backspace on an empty line leaves the line below it alone in a script that beta 43 wrote", () => {
  const old = new Y.Doc(), body = old.getText("body");
  Y.applyUpdate(old, ScreenplayDoc.fromScript({ titlePage: [], paragraphs: LINES }).encodeState());
  // Return twice, a whole line put into the first of the two, and Return after that.
  const at = body.toString().indexOf("\nEXT."), after = "Say it again.";
  body.insert(at, "\n", { id: "n1", type: "dialogue" });
  body.insert(at + 1, "\n", { id: "n2", type: "dialogue" });
  body.insert(at + 2, "I never said that.", {});
  body.insert(at + 1, after, {});
  body.insert(at + 1 + after.length, "\n", { id: "n3", type: "dialogue" });
  const doc = ScreenplayDoc.fromUpdate(Y.encodeStateAsUpdate(old));
  assert.equal(line(doc, "n3"), "n3:dialogue:");
  doc.mergeWithPrevious("n3");
  assert.equal(line(doc, "n2"), "n2:dialogue:I never said that.");
  unchanged(doc, "a1", "h2", "a2");
});

test("a change to a line stays on it when a co-writer puts lines above it at the same moment", () => {
  writers(({ a, b, sync }) => {
    a.setType("h2", "action");
    b.splitParagraph("a1", 22);
    moveScene(b, "h3", "h2");
    sync();
    assert.equal(a.paragraph("h2").type, "action");
    unchanged(a, "a1", "h3", "a3");
  });
  writers(({ a, b, sync }) => {
    setSceneColor(a, "h2", "#ff0000");
    moveScene(b, "h3", "h2");
    sync();
    unchanged(a, "h1", "a1", "h3", "a3", "a2");
    assert.notDeepEqual(a.paragraph("h2"), LINES[2]);
  });
});

test("a scene that a co-writer drops below a line being set in bold is not bold", () => {
  writers(({ a, b, sync }) => {
    a.format("a1", 10, 12, { bold: true });
    moveScene(b, "h3", "h2");
    sync();
    assert.deepEqual(sceneBlocks(a.paragraphs()).map((scene) => scene.sceneId), ["h1", "h3", "h2"]);
    assert.equal(line(a, "a1"), "a1:action:Hay falls *slowly down.*");
    unchanged(a, "h3", "a3", "h2", "a2");
  });
});

test("what a co-writer types at the end of a line stays there when Undo brings back the deleted line below", () => {
  writers(({ a, b, undo, sync }) => {
    a.deleteParagraph("a2");
    sync();
    b.insertText("h2", 15, "!");
    sync();
    undo.undo();
    sync();
    assert.equal(plainText(a.paragraph("h2").runs), "EXT. YARD - DAY!");
    unchanged(a, "a2");
  });
});

// Yjs does so at the start of the text and beside deleted text.
test("a reader whose Yjs tidies its own copy, as Backlot's does, still has the script after Undo", () => writers(({ a, b, undo, sync }) => {
  const reader = new Y.Doc(), text = reader.getText("body");
  const follow = () => {
    sync();
    Y.applyUpdate(reader, Y.encodeStateAsUpdate(a.ydoc, Y.encodeStateVector(reader)), "remote");
    assert.deepEqual(characters(text), characters(a.body));
  };
  follow();
  b.format("a2", 0, 12, { bold: true });
  follow();
  const count = markers(a), before = a.toScript();
  for (const changes of [
    [() => a.setType("h1", "action")],
    [() => a.setType("a1", "dialogue"), () => a.deleteText("h1", 12, 3)],
    [() => a.format("a2", 0, 12, { bold: false }), () => a.deleteParagraph("h2")],
    [() => a.deleteRange({ paragraphId: "h1", offset: 4 }, { paragraphId: "a2", offset: 5 })],
  ]) {
    for (const change of changes) { change(); follow(); }
    assert.ok(markers(a) <= count, "nothing hidden is left");
    for (const _ of changes) { undo.undo(); follow(); }
    assert.deepEqual(a.toScript(), before);
  }
}));

test("reading a change never edits the script", () => {
  writers(({ a, b, sync }) => {
    let updates = 0;
    b.body.observe((event) => { void event.delta; void event.changes; });
    b.ydoc.on("update", (_update, origin) => { if (origin !== "remote") updates++; });
    a.format("a1", 0, 9, { bold: true });
    a.setType("a2", "general");
    a.insertParagraph(3, { type: "general", runs: [{ text: "New." }] });
    sync();
    assert.equal(updates, 0);
  });
});
