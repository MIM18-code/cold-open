import assert from "node:assert/strict";
import { test } from "node:test";
import { ScreenplayDoc } from "@screenplay/engine";
import * as Y from "yjs";

import type { EditorBridge, Position } from "../src/renderer/core/editor-bridge.ts";
import { moveLocation, observeNavigation, recordJump } from "../src/renderer/core/location-history.ts";
import { DocumentSession } from "../src/renderer/core/session.ts";

const place = (i: number, offset = 2): Position => ({ paragraphId: "p" + i, offset });

function open(count: number) {
  const doc = ScreenplayDoc.fromScript({
    titlePage: [],
    paragraphs: Array.from({ length: count }, (_, i) => ({ id: "p" + i, type: "action", runs: [{ text: "To the ferry." }] })),
  });
  const session = new DocumentSession(doc);
  let head = place(0);
  const editor = {
    getSelection: () => ({ anchor: head, head }),
    setSelection: (p: Position, to = p) => { head = to; },
    revealParagraph: (id: string, options?: { select?: boolean; offset?: number }) => {
      if (options?.select) editor.setSelection({ paragraphId: id, offset: options.offset ?? 0 });
    },
    focus() {},
  } as EditorBridge;
  const stop = observeNavigation(() => session, editor);
  return {
    doc, session, editor,
    back: () => moveLocation(session, editor, -1) ? head : null,
    forward: () => moveLocation(session, editor, 1) ? head : null,
    close: () => { stop(); session.destroy(); doc.ydoc.destroy(); },
  };
}

test("jumps and their return trips do not walk the first half of a long script", () => {
  const { doc, session, back, forward, close } = open(500);
  doc.paragraphs();
  const middle = Y.getItem(doc.ydoc.store, doc.relativePosition(doc.bodyIndex(place(250)), 1).item!) as Y.Item;
  const { left, right } = middle;
  let reads = 0;
  Object.defineProperties(middle, {
    left: { configurable: true, get: () => { reads++; return left; } },
    right: { configurable: true, get: () => { reads++; return right; } },
  });
  try {
    recordJump(session, place(485), place(490));
    recordJump(session, place(490), place(499));
    assert.deepEqual(back(), place(490));
    assert.deepEqual(back(), place(485));
    assert.equal(back(), null);
    assert.deepEqual(forward(), place(490));
    assert.deepEqual(forward(), place(499));
    assert.equal(reads, 0);
  } finally {
    Object.defineProperties(middle, {
      left: { configurable: true, writable: true, value: left },
      right: { configurable: true, writable: true, value: right },
    });
    close();
  }
});

test("Back follows the writer through Undo and a co-writer's edit without recording another jump", () => {
  const { doc, session, editor, back, forward, close } = open(5);
  const peer = ScreenplayDoc.fromUpdate(doc.encodeState());
  try {
    editor.revealParagraph("p2", { select: true, offset: 5 });
    editor.setSelection(place(3), place(4, 6));
    session.edit(() => doc.deleteText("p2", 2, 6));
    session.undo.undo();
    peer.insertText("p2", 0, "Now ");
    doc.applyUpdate(peer.encodeState(), "remote");
    assert.deepEqual(back(), place(2, 9));
    assert.deepEqual(back(), place(0));
    assert.equal(back(), null);
    assert.deepEqual(forward(), place(2, 9));
    assert.deepEqual(forward(), place(4, 6));
    assert.equal(forward(), null);
  } finally { peer.ydoc.destroy(); close(); }
});

test("a split keeps Back on the original line and a new destination replaces Forward", () => {
  const { doc, session, editor, back, forward, close } = open(4);
  try {
    recordJump(session, place(0, 10), place(3));
    session.edit(() => doc.splitParagraph("p0", 4, "action"));
    assert.deepEqual(back(), place(0, 4));
    editor.setSelection(place(2));
    assert.equal(forward(), null);
    assert.deepEqual(back(), place(0, 4));
    assert.equal(back(), null);
  } finally { close(); }
});
