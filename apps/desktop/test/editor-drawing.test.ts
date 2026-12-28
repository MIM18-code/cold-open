// The editor's shortcuts for drawing a long script give what the long way round gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Paragraph } from "@screenplay/engine";
import { Decoration, DecorationSet } from "prosemirror-view";

import { indexDecorations, replaceSource, type DecorationBatch } from "../src/renderer/features/editor/decoration-index.ts";
import { bodyIndexOf, buildDoc, drawingChange, drawingRanges, movedBlock, paragraphPositions, paragraphStart, topRange } from "../src/renderer/features/editor/schema.ts";

const line = (id: string, more: Partial<Paragraph> = {}): Paragraph => ({ id, type: "action", runs: [{ text: `Line ${id} of the script.` }], ...more });
const lines = (count: number) => Array.from({ length: count }, (_, i) => line(`p${i}`));

test("a long draft redraws only the changed line and keeps both columns in one group", () => {
  const list = lines(600);
  const boundary = buildDoc(list).child(0).childCount;
  list[boundary - 1]!.dual = { block: "duet", side: 1 };
  list[boundary]!.dual = { block: "duet", side: 2 };
  const doc = buildDoc(list);
  doc.check();
  const positions = paragraphPositions(doc);
  let index = 0;
  for (const { id, runs } of list) {
    const { start, node } = positions.get(id)!;
    assert.equal(paragraphStart(doc, id), start);
    assert.equal(node, doc.nodeAt(start));
    assert.equal(bodyIndexOf(doc, start + 1), index + 1);
    index += 1 + runs[0]!.text.length;
  }
  assert.equal(paragraphStart(doc, "absent"), undefined);
  assert.equal(bodyIndexOf(doc, doc.content.size), index);
  const dual = doc.firstChild!.lastChild!;
  assert.equal(dual.type.name, "dual");
  assert.equal(dual.child(0).childCount, 1);
  assert.equal(dual.child(1).childCount, 1);

  const i = list.length - 8, next = list.slice();
  next[i] = line(list[i]!.id, { runs: [{ text: "The ferry leaves." }] });
  const { from, to, after } = drawingChange(doc, next, i, i + 1, list.length - i - 1);
  assert.equal(from, positions.get(list[i]!.id)!.start);
  assert.equal(to, positions.get(list[i + 1]!.id)!.start);
  assert.equal(after.childCount, 1);
  assert.equal(after.firstChild!.textContent, "The ferry leaves.");
});

test("the batch position map keeps the first copy of an ID and belongs to one drawing", () => {
  const previous = lines(600);
  previous[450] = line("p10", { runs: [{ text: "The other copy." }] });
  const first = buildDoc(previous);
  const stored = paragraphPositions(first).get("p10")!;
  assert.equal(stored.start, paragraphStart(first, "p10"));
  assert.equal(stored.node.textContent, "Line p10 of the script.");
  const replacement = buildDoc([line("p10", { runs: [{ text: "Short." }] })]);
  const next = first.replace(stored.start, stored.start + stored.node.nodeSize, replacement.slice(0, replacement.content.size));
  const now = paragraphPositions(next).get("p10")!;
  assert.equal(now.node, next.nodeAt(now.start));
  assert.equal(now.node.textContent, "Short.");
  assert.equal(paragraphPositions(first).get("p10"), stored);
});

test("distant edits keep the passage between them, even in a large set of replacements", () => {
  const before = lines(8000), next = before.slice();
  before[8]!.dual = { block: "duet", side: 1 };
  before[9]!.dual = { block: "duet", side: 2 };
  const change = (i: number) => { next[i] = { ...before[i]!, runs: [{ text: "Changed." }] }; };
  before[200]!.dual = { block: "intact", side: 1 };
  before[201]!.dual = { block: "intact", side: 2 };
  change(9);
  change(17);
  change(7999);
  assert.deepEqual(drawingRanges(before, next, 9, 8000), [{ from: 8, to: 10 }, { from: 17, to: 18 }, { from: 7999, to: 8000 }]);
  for (let i = 0; i < 4000; i += 2) change(i);
  assert.deepEqual(drawingRanges(before, next, 0, 8000), [{ from: 0, to: 3999 }, { from: 7999, to: 8000 }]);
});

test("a refresh keeps matching page breaks and removes a duplicate at a shared position", () => {
  const doc = buildDoc(lines(600));
  const page = (key: string) => Decoration.widget(1, () => document.createElement("div"), { key, source: "pages" });
  const original = DecorationSet.create(doc, [page("2"), page("2"), page("3")]);
  const same = replaceSource(doc, original, "pages", [page("2"), page("2"), page("3")]);
  assert.equal(same, original);
  const fewer = replaceSource(doc, same, "pages", [page("2"), page("3")]);
  assert.deepEqual(fewer.find().map(d => d.spec.key), ["2", "3"]);
  const moved = replaceSource(doc, fewer, "pages", [page("3"), page("2A")]);
  assert.deepEqual(moved.find().map(d => d.spec.key), ["3", "2A"]);
});

test("repainting a replacement keeps its shorter gap and equal-length click targets in order", () => {
  const doc = buildDoc(lines(600));
  const first = () => {}, second = () => {};
  const marks = (start: number, swapped = false) => [
    Decoration.inline(start, start + 7, { class: "add" }, { source: "review", onClick: swapped ? second : first }),
    Decoration.inline(start, start + 7, { class: "add" }, { source: "review", onClick: swapped ? first : second }),
    Decoration.inline(start, start + 1, { class: "gap" }, { source: "review", onClick: first }),
  ];
  const current = DecorationSet.create(doc, marks(2));
  const whole = replaceSource(doc, current, "review", marks(2));
  assert.ok(whole === current, "replaced an unchanged proposal because its gap was drawn first");
  const changed = replaceSource(doc, whole, "review", marks(2, true));
  assert.deepEqual(changed.find().map(d => d.spec.onClick), [first, second, first]);

  const all = [...paragraphPositions(doc).values()].flatMap(({ start }) => marks(start + 1));
  const many = DecorationSet.create(doc, all.slice());
  const queue: DecorationBatch[] = [];
  assert.ok(replaceSource(doc, many, "review", all, queue) === many);
  assert.equal(queue.length, 0);
});

test("a new tooltip changes a mark even when its range and action stay the same", () => {
  const doc = buildDoc(lines(600));
  const onClick = () => {};
  const word = (title: string) => Decoration.inline(2, 4, { class: "word", title }, { source: "proof", onClick });
  const original = DecorationSet.create(doc, [word("wind")]);
  const changed = replaceSource(doc, original, "proof", [word("wind or win")]);
  assert.notEqual(changed, original);
  assert.equal(replaceSource(doc, changed, "proof", [word("wind or win")]), changed);
});

test("refreshing marks keeps untouched groups, but replaces changed actions and overlapping marks in order", () => {
  const doc = buildDoc(lines(600));
  const first = doc.firstChild!, firstEnd = first.nodeSize, last = doc.content.size - doc.lastChild!.nodeSize;
  const mark = (pos: number, click: () => void) => Decoration.inline(pos + 2, pos + 4, { class: "word" }, { source: "proof", onClick: click });
  const a = () => {}, b = () => {};
  const outside = Decoration.inline(2, 4, { class: "other" }, { source: "another" });
  const original = DecorationSet.create(doc, [mark(0, a), outside, mark(last, a), mark(last, b)]);
  const same = replaceSource(doc, original, "proof", [mark(0, a), mark(last, a), mark(last, b)]);
  assert.equal(same, original);
  const changed = replaceSource(doc, same, "proof", [mark(0, a), mark(last, b), mark(last, a)]);
  assert.equal(changed.forChild(0, first), original.forChild(0, first));
  assert.deepEqual(changed.find(last).map(d => d.spec.onClick), [b, a]);
  const fewer = replaceSource(doc, changed, "proof", [mark(0, a), mark(last, a)]);
  assert.deepEqual(fewer.find(last).map(d => d.spec.onClick), [a]);
  const cleared = replaceSource(doc, fewer, "proof", []);
  assert.deepEqual(cleared.find(0, firstEnd).map(d => d.spec.source), ["another"]);
  assert.equal(cleared.find().length, 1);
});

test("drawing many new underlines in parts keeps their order and leaves unchanged ones alone", () => {
  const doc = buildDoc(lines(800));
  const starts = [...paragraphPositions(doc).values()].map(({ start }) => start);
  const mark = (pos: number, word: string) => Decoration.inline(pos + 1, pos + 5, { title: word }, { source: "proof", word });
  const old = starts.map(pos => mark(pos, "old"));
  const next = starts.flatMap((pos, i) => i % 2 ? [mark(pos, "a"), mark(pos, "b")] : [mark(pos, "old")]);
  const current = DecorationSet.create(doc, old);
  const full = replaceSource(doc, current, "proof", next);
  const waiting: DecorationBatch[] = [];
  let drawn = replaceSource(doc, current, "proof", next, waiting);
  assert.equal(drawn, current);
  assert.ok(waiting.length > 1);
  for (const batch of waiting) {
    const remove = batch.remove.find(), add = batch.add.find();
    assert.ok(remove.length < 400);
    assert.deepEqual(add.map(d => d.from), remove.flatMap(d => [d.from, d.from]));
    drawn = drawn.remove(remove).add(doc, add);
  }
  assert.deepEqual(drawn.find(), full.find());
  const count = waiting.length;
  assert.equal(replaceSource(doc, drawn, "proof", next, waiting), drawn);
  assert.equal(waiting.length, count);
});

test("indexed decorations are those ProseMirror finds for each paragraph", () => {
  const doc = buildDoc([...lines(60), line("l", { dual: { block: "d", side: 1 } }), line("r", { dual: { block: "d", side: 2 } }), ...lines(20)]);
  const make = (long: boolean) => {
    const list: Decoration[] = [];
    doc.forEach((node, at, i) => {
      if (i % 2) list.push(Decoration.inline(at + 2, at + 5, { class: "mark" }));
      if (i % 5 === 0) {
        const widget = () => document.createElement("span");
        list.push(Decoration.widget(at, widget, { key: `break-${i}` }), Decoration.widget(at + 4, widget, { key: `in-${i}` }));
      }
      if (i % 7 === 0) list.push(Decoration.node(at, at + node.nodeSize, { class: "whole" }));
    });
    if (long) list.push(Decoration.inline(4, 200, { class: "selection" }));
    return DecorationSet.create(doc, list);
  };
  const frozen = make(false);
  Object.freeze(frozen);
  assert.equal(indexDecorations(frozen), frozen);
  for (const long of [false, true]) {
    const plain = make(long), indexed = indexDecorations(make(long));
    // A new ProseMirror that keeps its sets another way would turn the index off: this says so.
    assert.ok(Object.hasOwn(indexed, "forChild"));
    const inside = (set: DecorationSet, at: number, node: typeof doc) => {
      const found: unknown[] = [];
      set.forChild(at, node).forEachSet(s => found.push(...s.find().map(d => [d.from, d.to, d.spec.key])));
      return found;
    };
    let some = 0;
    doc.forEach((node, at) => {
      const expected = inside(plain, at, node);
      some += expected.length;
      assert.deepEqual(inside(indexed, at, node), expected);
    });
    assert.ok(some > 40);
  }
});

test("a moved block is found, whichever way it went, and is the shorter side of the move", () => {
  const list = lines(30), move = (from: number, to: number, before: number) => {
    const block = list.slice(from, to), rest = [...list.slice(0, from), ...list.slice(to)];
    const at = before > from ? before - block.length : before;
    return [...rest.slice(0, at), ...block, ...rest.slice(at)];
  };
  assert.deepEqual(movedBlock(list, move(3, 6, 20)), [3, 6]);
  assert.deepEqual(movedBlock(list, move(20, 24, 2)), [20, 24]);
  assert.deepEqual(movedBlock(list, move(0, 2, 30)), [0, 2]);
  // A long block that goes past a short one: the short one is taken out.
  assert.deepEqual(movedBlock(list, move(5, 25, 28)), [25, 28]);
  assert.equal(movedBlock(list, list), null);
  assert.equal(movedBlock(list, [...list].reverse()), null);
  assert.equal(movedBlock(list, list.slice(1)), null);
  assert.equal(movedBlock(list, move(3, 6, 20).map((p) => (p.id === "p10" ? { ...p } : p))), null);
  for (let from = 0; from < 29; from += 3) for (let before = 0; before <= 30; before += 2) for (const size of [1, 4]) {
    if (from + size > 30 || (before >= from && before <= from + size)) continue;
    const next = move(from, from + size, before), found = movedBlock(list, next)!;
    const left = [...list.slice(0, found[0]), ...list.slice(found[1])], block = list.slice(...found);
    const at = next.indexOf(block[0]!);
    assert.deepEqual([...left.slice(0, at), ...block, ...left.slice(at)], next);
  }
});

test("a move that would take a dual-dialogue block apart is not taken for one", () => {
  const dual = [line("l", { dual: { block: "d", side: 1 } }), line("r", { dual: { block: "d", side: 2 } })];
  const list = [...lines(4), ...dual, line("x"), line("y")];
  assert.deepEqual(movedBlock(list, [...dual, ...list.slice(0, 4), ...list.slice(6)]), [4, 6]);
  assert.equal(movedBlock(list, [list[0]!, list[1]!, list[2]!, dual[0]!, list[3]!, dual[1]!, ...list.slice(6)]), null);
  const doc = buildDoc(list), [from, to] = topRange(doc, 4, 6);
  assert.equal(doc.nodeAt(from)!.type.name, "dual");
  assert.equal(to - from, doc.nodeAt(from)!.nodeSize);
  assert.deepEqual(topRange(doc, 0, list.length), [0, doc.content.size]);
});
