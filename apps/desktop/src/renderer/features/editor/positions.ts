// Positions carried onto today's text after co-writers changed it: the selection, and what an input method's
// composition needs when it commits after a co-writer's edit, as counted in the text the editor last drew. Pure
// functions of the Y.Text.
import type { MoveSpan, ScreenplayDoc } from "@screenplay/engine";
import * as Y from "yjs";

import type { Selection } from "../../core/editor-bridge.ts";

/** A selection tied to its text, to be found again after others have edited it. */
export interface Held {
  anchor: Y.RelativePosition;
  head: Y.RelativePosition;
  /** How far the head was from the anchor. */
  length: number;
}

/**
 * A caret is tied to the character before it, so at the end of a paragraph it stays there when a co-writer presses
 * Return at the same spot (tied to the next character, it would jump into their new paragraph). A selection is tied to
 * its first and last characters, so that what a co-writer types right beside it stays out of it.
 */
export function holdSelection(doc: ScreenplayDoc, { anchor, head }: Selection): Held | null {
  if (!doc.has(anchor.paragraphId) || !doc.has(head.paragraphId)) return null;
  const from = doc.bodyIndex(anchor), to = doc.bodyIndex(head);
  const tie = (index: number, other: number) => Y.createRelativePositionFromTypeIndex(doc.body, index, index < other ? 0 : -1);
  const start = tie(from, to);
  return { anchor: start, head: from === to ? start : tie(to, from), length: to - from };
}

/**
 * A relative position for a body offset counted in the text as it was at a snapshot: after the character that was
 * before it, which Yjs then finds in today's text (or where it was, if it is gone). The start is the first character.
 */
export function relativeAt(body: Y.Text, state: Y.Snapshot, offset: number): Y.RelativePosition {
  const index = Math.max(0, offset - 1), assoc = offset ? -1 : 0;
  const at = (client: number, clock: number) => Y.createRelativePositionFromJSON({ type: null, tname: "body", item: { client, clock }, assoc });
  let count = 0;
  for (let item = body._start; item; item = item.right) {
    if (!item.countable) continue;
    const { client, clock } = item.id;
    // Characters added after the snapshot were not in the text; deleted ones were, if deleted since.
    const existed = Math.min(item.length, Math.max(0, (state.sv.get(client) ?? 0) - clock));
    if (!item.deleted) {
      if (index < count + existed) return at(client, clock + index - count);
      count += existed;
      continue;
    }
    for (let k = 0; k < existed; k++) {
      if (Y.isDeleted(state.ds, Y.createID(client, clock + k))) continue;
      if (count === index) return at(client, clock + k);
      count++;
    }
  }
  return Y.createRelativePositionFromJSON({ type: null, tname: "body", item: null, assoc });
}

/**
 * Where a held selection is, as body offsets. A caret goes along with letters that a co-writer moved or that Undo
 * brought back. A selection does so only if it is as long there as it was, or all in one line: it doesn't grow over
 * lines that are in between.
 */
export function selectionNow(ydoc: Y.Doc, held: Held): { anchor: number; head: number } | null {
  const find = (follows: boolean) => {
    const anchor = Y.createAbsolutePositionFromRelativePosition(held.anchor, ydoc, follows);
    const head = held.head === held.anchor ? anchor : Y.createAbsolutePositionFromRelativePosition(held.head, ydoc, follows);
    return anchor && head ? { anchor: anchor.index, head: head.index, body: head.type as Y.Text } : null;
  };
  const isWhole = ({ anchor, head, body }: NonNullable<ReturnType<typeof find>>) => head - anchor === held.length
    || Math.sign(head - anchor) === Math.sign(held.length) && !body.toString().slice(Math.min(anchor, head), Math.max(anchor, head)).includes("\n");
  const moved = find(true), now = moved && isWhole(moved) ? moved : find(false);
  return now && { anchor: now.anchor, head: now.head };
}

/** The Yjs IDs of the characters between two body offsets counted in the text as it was at a snapshot. */
export function charactersAt(body: Y.Text, state: Y.Snapshot, from: number, to: number): MoveSpan[] {
  const out: MoveSpan[] = [];
  let count = 0;
  for (let item = body._start; item && count < to; item = item.right) {
    if (!item.countable) continue;
    const { client, clock } = item.id;
    const existed = Math.min(item.length, Math.max(0, (state.sv.get(client) ?? 0) - clock));
    if (!item.deleted && count + existed <= from) {
      count += existed;
      continue;
    }
    for (let k = 0; k < existed && count < to; k++) {
      if (item.deleted && Y.isDeleted(state.ds, Y.createID(client, clock + k))) continue;
      if (count >= from) out.push([client, clock + k, 1]);
      count++;
    }
  }
  return out;
}
