// Positions in the text as the editor last drew it, carried onto today's text after co-writers changed it: what
// an input method's composition needs when it commits after a co-writer's edit. Pure functions of the Y.Text.
import type { MoveSpan } from "@screenplay/engine";
import * as Y from "yjs";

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
 * Where the ends of a selection are. A caret goes along with letters that a co-writer moved, and a selection only when
 * both its ends moved: it doesn't grow over what is in between.
 */
export function selectionNow(ydoc: Y.Doc, ends: [Y.RelativePosition, Y.RelativePosition]): (Y.AbsolutePosition | null)[] {
  const isGone = ({ item }: Y.RelativePosition) => !!item && Y.getItem(ydoc.store, item).deleted;
  const follows = Y.compareRelativePositions(...ends) || ends.every(isGone);
  return ends.map(at => Y.createAbsolutePositionFromRelativePosition(at, ydoc, follows));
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
