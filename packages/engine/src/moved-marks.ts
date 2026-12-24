// A format marker stays at the old site of a move. Keep the IDs of the letters that actually
// changed on the Undo step. Clearing a mark can appear in Yjs's delta as a retain to the end of the script.
import * as Y from "yjs";
import type { ScreenplayDoc } from "./doc.ts";
import { deleteSetOf, follow, isIn, textAt, type MoveSpan, type RecordedMove } from "./move-knowledge.ts";
import { rangesOf } from "./structural-move-conflicts.ts";

type Step = Y.UndoManager["undoStack"][number];
type Marks = Record<string, boolean | null>;
interface Change { chars: MoveSpan[]; marks: Marks; clock: number; moved?: boolean }
const formats = new WeakMap<Step | Y.Transaction, Change[]>();

export function rememberMarks(doc: ScreenplayDoc, tx: Y.Transaction, start: number, length: number, marks: Marks): void {
  const { store, clientID } = doc.ydoc;
  const clock = Math.max((tx.beforeState.get(clientID) ?? 0) + 1, Y.getState(store, clientID));
  const changes = formats.get(tx) ?? [];
  changes.push({ chars: textAt(doc, start, length), marks, clock });
  formats.set(tx, changes);
}

export function keepMarks(step: Step, tx: Y.Transaction): void {
  const changes = formats.get(tx);
  if (changes) formats.set(step, [...formats.get(step) ?? [], ...changes]);
}

/** Only this writer knows about a change that the mover hadn't seen. */
export function transferredMarks(doc: ScreenplayDoc, steps: Step[], moves: RecordedMove[]): Change[] {
  const taken = moves.filter(m => m.copy && !m.restored).map(m => ({ set: deleteSetOf(m.chars), seen: m.known.get(doc.ydoc.clientID) ?? 0 }));
  const pending: Change[] = [];
  for (const step of steps) for (const change of formats.get(step) ?? []) {
    const chars: MoveSpan[] = [];
    change.chars = follow(doc, change.chars).map(({ from, to, live }) => {
      const move = live && taken.find(({ set }) => isIn(set, from));
      if (!move) return from;
      change.moved = true;
      if (move.seen < change.clock) chars.push(to);
      return to;
    });
    if (chars.length) pending.push({ ...change, chars });
  }
  return pending;
}

export function movedMarks(step: Step): Change[] {
  const changes = formats.get(step);
  return changes?.some(c => c.moved) ? changes.toReversed() : [];
}

export function applyMarks(doc: ScreenplayDoc, changes: Change[], undo?: Y.Transaction): boolean {
  let applied = false;
  for (const { chars, marks } of changes) {
    const next = undo ? Object.fromEntries(Object.entries(marks).map(([key, on]) => [key, on ? null : true])) : marks;
    for (const { start, end } of rangesOf(doc, follow(doc, chars).flatMap(p => p.live ? [p.to] : []))) {
      doc.body.format(start, end - start, { ...next });
      if (undo) rememberMarks(doc, undo, start, end - start, next);
      applied = true;
    }
  }
  return applied;
}
