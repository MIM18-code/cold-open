// The editor's shortcuts for drawing a long script give what the long way round gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Paragraph } from "@screenplay/engine";
import { Decoration, DecorationSet } from "prosemirror-view";

import { indexDecorations } from "../src/renderer/features/editor/decoration-index.ts";
import { buildDoc, movedBlock, topRange } from "../src/renderer/features/editor/schema.ts";

const line = (id: string, more: Partial<Paragraph> = {}): Paragraph => ({ id, type: "action", runs: [{ text: `Line ${id} of the script.` }], ...more });
const lines = (count: number) => Array.from({ length: count }, (_, i) => line(`p${i}`));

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
    assert.equal(Object.hasOwn(indexed, "forChild"), !long);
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
