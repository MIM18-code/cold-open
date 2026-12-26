// A format marker stays at the old site of a move. Each Undo step keeps the letters and line breaks whose formatting it
// changed, so that it finds them where they are now.
import * as Y from "yjs";
import { formatted, type Formatted } from "./body-text.ts";
import type { ScreenplayDoc } from "./doc.ts";
import { deleteSetOf, follow, isIn, joinSpans, retiredCopies, type MoveSpan, type RecordedMove, type Unwanted } from "./move-knowledge.ts";
import { format, looksOf } from "./structural-move-conflicts.ts";

type Step = Y.UndoManager["undoStack"][number];
type Looks = Record<string, unknown>;
export interface Change extends Formatted { moved?: boolean; writer?: number }
const formats = new WeakMap<Step, Change[]>();
const isSame = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function keepMarks(step: Step, tx: Y.Transaction): void {
  const changes = formatted.get(tx);
  if (changes) formats.set(step, [...formats.get(step) ?? [], ...changes]);
}

/** Gives each text its looks, all on one way through the script. */
function paint(doc: ScreenplayDoc, wanted: readonly { at: MoveSpan; looks: Looks }[]): void {
  if (wanted.length) doc.ydoc.transact(transaction => {
    const items = new Map<unknown, Looks>(), edits: { start: number; end: number; looks: Looks }[] = [];
    // Yjs splits the text where the spans begin and end.
    for (const { at } of wanted) Y.iterateDeletedStructs(transaction, deleteSetOf([at]), () => {});
    for (const { at, looks } of wanted) Y.iterateDeletedStructs(transaction, deleteSetOf([at]), item => { items.set(item, { ...items.get(item), ...looks }); });
    for (let item = doc.body._start, start = 0; item; item = item.right) if (!item.deleted && item.countable) {
      const looks = items.get(item), last = edits.at(-1), end = start + item.length;
      if (looks) if (last?.end === start && isSame(last.looks, looks)) last.end = end; else edits.push({ start, end, looks });
      start = end;
    }
    for (const { start, end, looks } of edits) doc.body.format(start, end - start, structuredClone(looks));
  });
}

/** Lets each change go along with its letters. Returns it for those that the mover hadn't seen it on: only this writer knows about them. */
export function transferredMarks(doc: ScreenplayDoc, changes: readonly Change[], moves: RecordedMove[], unwanted: readonly Unwanted[] = []): Change[] {
  const { clientID } = doc.ydoc, replacing = retiredCopies(doc, moves, unwanted);
  const taken = moves.filter(m => m.copy).map(m => ({ set: deleteSetOf(m.chars), known: m.known, mover: m.mover }));
  return changes.flatMap(change => {
    const unseen: MoveSpan[] = [], writer = change.writer ?? clientID;
    change.chars = follow(doc, change.chars).map(({ from, to, live }) => {
      // A writer may have formatted a restored copy before it met the other Undo.
      if (live && isIn(replacing, from)) {
        change.moved = true;
        unseen.push(to);
        return to;
      }
      const move = live && taken.find(({ set }) => isIn(set, from));
      if (!move) return from;
      if (move.mover !== writer) {
        change.moved = true;
        if ((move.known.get(writer) ?? 0) < change.clock) unseen.push(to);
      }
      return to;
    });
    return unseen.length ? [{ ...change, chars: unseen }] : [];
  });
}

export const hasMoved = (step: Step): boolean => !!formats.get(step)?.some(change => change.moved);

export function applyMarks(doc: ScreenplayDoc, changes: readonly Change[]): void {
  const clock = Y.getState(doc.ydoc.store, doc.ydoc.clientID) + 1;
  paint(doc, changes.flatMap(change => {
    change.writer = doc.ydoc.clientID;
    change.clock = clock;
    return follow(doc, change.chars).flatMap(({ to, live }) => live ? [{ at: to, looks: { [change.key]: change.value } }] : []);
  }));
}

/** Where the text of a step, or `only` this part of it, still looks as the step left it, how it looked before, and what takes that back again. */
function standing(doc: ScreenplayDoc, step: Step, only?: readonly MoveSpan[]) {
  const changes = formats.get(step) ?? [], wanted: { at: MoveSpan; looks: Looks }[] = [], attributes: Looks = {};
  const parts = changes.map(({ chars }) => follow(doc, chars)), chars = parts.map(list => list.flatMap(({ from, live }) => live ? [] : [from]));
  const sets = parts.map(list => deleteSetOf(list.flatMap(({ to, live }) => live ? [to] : []))), limit = only && deleteSetOf(only), of = new Map<unknown, number[]>();
  if (changes.length) doc.ydoc.transact(transaction => {
    for (const set of limit ? [...sets, limit] : sets) Y.iterateDeletedStructs(transaction, set, () => {});
    sets.forEach((set, i) => Y.iterateDeletedStructs(transaction, set, item => { of.set(item, [i, ...of.get(item) ?? []]); }));
  });
  for (let item = of.size ? doc.body._start : null; item; item = item.right) if (!item.deleted) {
    if (item.content instanceof Y.ContentFormat) format(attributes, item.content);
    const at: MoveSpan = [item.id.client, item.id.clock, item.length], now = { ...attributes }, looks: Looks = {}, others = new Set<string>();
    // From the last change to the first, up to one that a co-writer has changed since.
    for (const i of !limit || isIn(limit, at) ? of.get(item) ?? [] : []) {
      const { key, value, was } = changes[i]!;
      if (!isSame(now[key], value)) others.add(key);
      if (others.has(key)) continue;
      now[key] = looks[key] = was;
      chars[i]!.push(at);
    }
    if (Object.keys(looks).length) wanted.push({ at, looks });
  }
  return { wanted, turned: changes.map(({ key, value, was }, i): Omit<Change, "clock"> => ({ chars: joinSpans(chars[i]!), key, value: was, was: value })).toReversed() };
}

/** What the Undo of a step will do is what its Redo has to take back, and the other way round. */
export const turnedMarks = (doc: ScreenplayDoc, step: Step) => standing(doc, step).turned;

export function turnMarks(tx: Y.Transaction, turned: ReturnType<typeof turnedMarks>): void {
  const clock = (tx.beforeState.get(tx.doc.clientID) ?? 0) + 1;
  formatted.set(tx, turned.map(change => ({ ...change, clock })));
}

/** Undo the formatting of a step, or of `only` this text, where it is still as the step left it. Returns whether any was. */
export function takeBackMarks(doc: ScreenplayDoc, step: Step, only?: readonly MoveSpan[]): boolean {
  const { wanted } = standing(doc, step, only);
  paint(doc, wanted);
  return wanted.length > 0;
}

/** For text that is about to take the place of its copy: what was changed about the copy's looks since goes along. */
export function keepLooks(doc: ScreenplayDoc, parts: readonly { from: MoveSpan; to: MoveSpan }[]): () => void {
  const copies = looksOf(doc, parts.map(({ to }) => to));
  return () => {
    const back = parts.flatMap(({ from }, i) => follow(doc, [from]).map(({ to }) => ({ to, copy: copies[i]! }))), looks = looksOf(doc, back.map(({ to }) => to));
    paint(doc, back.map(({ to, copy }, i) => ({ at: to, looks: Object.fromEntries(
      Object.keys({ ...looks[i], ...copy }).flatMap(key => isSame(looks[i]![key], copy[key]) ? [] : [[key, copy[key] ?? null]])) })).filter(({ looks }) => Object.keys(looks).length));
  };
}
