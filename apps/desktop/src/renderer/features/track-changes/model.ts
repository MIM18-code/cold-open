// One record per proposed edit. The draft always contains the new wording. Only the review record holds
// deleted text, including formatting and any paragraph breaks needed to put it back.
import {
  asParagraph, asRun, currentAnchor, cutRuns, follow, indexAfter, isOmitted, joinSpans, newId, OMITTED, pair, partOf, plainText, recordedMoves, recordRestored, ScreenplayDoc, type BodyFragment, type MoveKnowledge, type Paragraph, type Unwanted,
} from "@screenplay/engine";
import * as Y from "yjs";

import { GONE, HOME, joinTyped, original, OVER, SAME, SETTLED, SHARED, textAt, TRACE, trace, traceNew, traces, traceUndo } from "./original.ts";
import { decideMove, followMove, learn, MOVE, movedScenes, moves, ORDER } from "./moves.ts";
import type { WithdrawnMove } from "../../core/scene-copies.ts";
import { LOCAL_ORIGIN, type DocumentSession } from "../../core/session.ts";
import { records, resolveAnchor, swapAlternative, SWAPPED_ALTERNATIVE } from "../rewrite/records.ts";

export const TRACKING = "trackChanges.enabled";
export const CHANGE = "trackChanges.edit.";
const MOVED = "trackChanges.anchor.";
/** Where a move or a decision beside a change put it. A key of its own, as its writer may go on with it at that moment. */
const PLACED = "trackChanges.place.";
const REANCHOR = Symbol("track-changes-reanchor");
export const CHANGED = "The passage changed again. Review the overlapping edits individually.";

export type Source = [client: number, clock: number, length: number];

interface Edit {
  id: string;
  revision: string;
  author: string;
  sessionId: string;
  time: number;
  added: string;
  removed: BodyFragment;
  /** Original character IDs in reading order distinguish concurrent replacements from edits to adjacent words. */
  sources?: Source[];
  /** All that was ever written for this change. Some of it may be deleted again. */
  written?: Source[];
  /** Missing on what beta 42 saved, which has its sources in the order of their IDs. */
  ordered?: true;
  conflict?: boolean;
  /** IDs of the actual paragraph breaks in added (a soft return has no ID). */
  breaks: string[];
  start: number[];
  end: number[];
  left?: number[];
  right?: number[];
  /** Orders deletions with no text between them once a scene move has left what they deleted elsewhere. */
  rank?: number;
  /** What it deleted is still in the script, as someone else was moving it then. */
  kept?: true;
  /** In a restored draft: the change that deleted this one too, and where in the text of that one its ends are. */
  within?: { id: string; ends: [number, number] };
  paragraphId: string;
  swapId?: string;
}

/** Where Undo put a change's text. Undo can return to an earlier revision, so those keep their places too. */
type Anchors = Partial<Edit> & { of?: string; older?: Anchors[] };

interface Range { from: number; to: number }
export interface Change extends Edit {
  range?: Range;
  /** The later change to decide first: a deletion that took this one along, or a copy of the lines in it. */
  inside?: string;
  /** A move has no text of its own: the headings that moved, and the one they came after. */
  move?: { headings: string[]; after?: string };
}
export type Located = Change & { range: Range };

/** Delete a change or a move, with what others made of it. */
export const forget = (doc: ScreenplayDoc, id: string) => { for (const key of [CHANGE, MOVED, PLACED, MOVE, ORDER]) doc.meta.delete(key + id); };

export const isPending = (doc: ScreenplayDoc) => [...doc.meta.keys()].some(key => key.startsWith(CHANGE) || key.startsWith(MOVE));

/** A move is over when its scene is gone for good. With nothing left to review, no record stays of how the script got here. */
export function finish(doc: ScreenplayDoc): void {
  const over = moves(doc).filter(move => !move.ids.some(id => doc.has(id))), shown = over.length ? movedScenes(doc, edits(doc)) : [];
  for (const { id } of over) if (!shown.some(c => c.id === id)) decideMove(doc, id, "reject");
  const keys = [...doc.meta.keys()];
  if (keys.some(key => key.startsWith(CHANGE)) || movedScenes(doc, []).length) return;
  for (const key of keys) if ([PLACED, MOVE, ORDER, TRACE].some(name => key.startsWith(name))) doc.meta.delete(key);
}

export const tracking = (doc: ScreenplayDoc) => doc.meta.get(TRACKING) === true;

export function setTracking(session: DocumentSession, enabled: boolean): void {
  session.undo.stopCapturing();
  session.edit(() => {
    if (enabled) session.doc.meta.set(TRACKING, true);
    else session.doc.meta.delete(TRACKING);
  });
  session.undo.stopCapturing();
}

export function fragmentText(fragment: BodyFragment): string {
  return plainText(fragment.runs) + fragment.paragraphs.map(p => "\n" + plainText(p.runs)).join("");
}

/** Two changes for one: its first `paragraphs` deleted paragraphs and `length` added characters, and the rest. */
export function split(doc: ScreenplayDoc, edit: Located, paragraphs: number, length: number): [Located, Located] {
  const { range: { from, to }, removed, sources = [] } = edit;
  const first = { runs: removed.runs, paragraphs: removed.paragraphs.slice(0, paragraphs) }, middle = from + length;
  const breaks = edit.breaks.filter(id => doc.range(id).start <= middle).length;
  let left = fragmentText(first).length;
  const before: Source[] = [], after: Source[] = [];
  for (const [client, clock, count] of sources) {
    const size = Math.min(left, count);
    if (size) before.push([client, clock, size]);
    if (size < count) after.push([client, clock + size, count - size]);
    left -= size;
  }
  const parts: [Located, Located] = [
    { ...edit, removed: first, sources: before, added: edit.added.slice(0, length), breaks: edit.breaks.slice(0, breaks), range: { from, to: middle } },
    { ...edit, id: `${edit.id}.${newId()}`, removed: { runs: [], paragraphs: removed.paragraphs.slice(paragraphs) }, sources: after,
      added: edit.added.slice(length), breaks: edit.breaks.slice(breaks), range: { from: middle, to } },
  ];
  for (const part of parts) {
    part.revision = newId();
    const { range, ...stored } = part;
    if (part.written) stored.written = textAt(doc, range.from, range.to - range.from);
    doc.meta.set(CHANGE + part.id, stored);
  }
  return parts;
}

/** Body offsets count the break at the start of each paragraph. Keep the original IDs and rich runs. */
function fragment(paragraphs: readonly Paragraph[], from: number, to: number): BodyFragment {
  const result: BodyFragment = { runs: [], paragraphs: [] };
  if (from === to) return result;
  let at = 0;
  for (const p of paragraphs) {
    if (at >= to) break;
    const end = at + 1 + plainText(p.runs).length;
    if (from < end) {
      const runs = cutRuns(p.runs, Math.max(0, from - at - 1), to - at - 1);
      if (at >= from) result.paragraphs.push({ ...p, runs });
      else result.runs = runs;
    }
    at = end;
  }
  return result;
}

function append(target: BodyFragment, part: BodyFragment): void {
  const runs = target.paragraphs.at(-1)?.runs ?? target.runs;
  for (const run of part.runs) runs.push(run);
  for (const p of part.paragraphs) target.paragraphs.push({ ...p, runs: [...p.runs] });
}

const bytes = (value: unknown): value is number[] => Array.isArray(value) && value.length <= 1000 &&
  value.every(n => Number.isInteger(n) && n >= 0 && n < 256);

export const isSources = (value: unknown): value is Source[] => Array.isArray(value) &&
  value.every(s => Array.isArray(s) && s.length === 3 && s.every(Number.isSafeInteger));

// Metadata also arrives from co-writers. Never replay arbitrary Yjs operations from a shared value.
function readEdit(key: string, value: unknown): Edit | undefined {
  const e = value as Edit | null;
  if (!e || typeof e !== "object" || typeof e.id !== "string" || key !== CHANGE + e.id || typeof e.revision !== "string" ||
    typeof e.author !== "string" || typeof e.sessionId !== "string" || typeof e.paragraphId !== "string" ||
    typeof e.added !== "string" || (e.swapId !== undefined && typeof e.swapId !== "string") ||
    !isSources(e.sources ?? []) || !isSources(e.written ?? []) ||
    (e.within !== undefined && !(typeof e.within?.id === "string" && Array.isArray(e.within.ends) && e.within.ends.length === 2 && e.within.ends.every(Number.isSafeInteger))) ||
    !Number.isFinite(e.time) || !bytes(e.start) || !bytes(e.end) ||
    !Array.isArray(e.breaks) || !e.breaks.every(id => typeof id === "string") ||
    !Array.isArray(e.removed?.runs) || !Array.isArray(e.removed.paragraphs)) return;
  const runs = e.removed.runs.map(asRun).filter(r => !!r);
  const paragraphs = e.removed.paragraphs.map(asParagraph).filter(p => !!p);
  if (runs.length !== e.removed.runs.length || paragraphs.length !== e.removed.paragraphs.length) return;
  return { ...e, removed: { runs, paragraphs } };
}

/** The items of the text in reading order: the ones still in the script with where each starts, and where any item is. */
interface Layout { state: Map<number, number>; length: number; items: Y.Item[]; starts: number[]; of: Map<Y.Item, number> }
const layouts = new WeakMap<ScreenplayDoc, Layout>();

/** Whether the text is as it was. A deletion shortens it and anything else adds items to it; records of changes add theirs elsewhere. */
function isCurrent(doc: ScreenplayDoc, { state, length }: Layout): boolean {
  if (length !== doc.body.length) return false;
  for (const [client, structs] of doc.ydoc.store.clients) {
    const known = state.get(client) ?? 0, now = Y.getState(doc.ydoc.store, client);
    if (now === known) continue;
    for (let i = Y.findIndexSS(structs, known); i < structs.length; i++) {
      const item = structs[i];
      if (item instanceof Y.Item && item.parent === doc.body) return false;
    }
    state.set(client, now);
  }
  return true;
}

/**
 * One walk through the script serves every anchor until the text changes. Yjs can also join or split items, which
 * leaves each character's ID and the start of what was there: only the second part of a split item is missing, and
 * position() walks again for that.
 */
function layout(doc: ScreenplayDoc, again = false): Layout {
  const kept = layouts.get(doc);
  if (kept && !again && isCurrent(doc, kept)) return kept;
  const { store } = doc.ydoc, state = new Map([...store.clients.keys()].map(client => [client, Y.getState(store, client)]));
  const next: Layout = { state, length: doc.body.length, items: [], starts: [], of: new Map() };
  for (let item = doc.body._start, at = 0; item; item = item.right) {
    next.of.set(item, at);
    if (item.deleted || !item.countable) continue;
    next.items.push(item);
    next.starts.push(at);
    at += item.length;
  }
  layouts.set(doc, next);
  return next;
}

export function anchor(doc: ScreenplayDoc, index: number, assoc: number): number[] {
  // What Y.createRelativePositionFromTypeIndex finds, which walks from the start of the script for every anchor.
  const at = assoc < 0 ? index - 1 : index, { items, starts, length } = layout(doc);
  if (at < 0 || at >= length) return Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(doc.body, index, assoc)));
  let low = 0, high = items.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= at) low = middle;
    else high = middle - 1;
  }
  const { client, clock } = items[low]!.id;
  return Array.from(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ item: { client, clock: clock + at - starts[low]! }, assoc })));
}

/** `many` finds it in the layout of the script, so that many anchors take one walk through it. */
export function position(doc: ScreenplayDoc, key: number[], many = false): number | undefined {
  try {
    // If the moved copy was itself deleted, a writer receiving both updates at once has no local
    // link to it. Use the same recorded move as a writer who saw the copy, including after a reopen.
    let anchor = Y.decodeRelativePosition(Uint8Array.from(key));
    if (anchor.item && !follow(doc, [[anchor.item.client, anchor.item.clock, 1]])[0]?.live) anchor = currentAnchor(doc, anchor);
    if (many && anchor.item) {
      const [client, clock] = follow(doc, [[anchor.item.client, anchor.item.clock, 1]])[0]!.to;
      const item = Y.getItem(doc.ydoc.store, Y.createID(client, clock)), inBody = item instanceof Y.Item && item.parent === doc.body;
      const start = layout(doc).of.get(item) ?? (inBody ? layout(doc, true).of.get(item) : undefined);
      return start === undefined ? undefined : start + (item.deleted || !item.countable ? 0 : clock - item.id.clock + (anchor.assoc < 0 ? 1 : 0));
    }
    const at = Y.createAbsolutePositionFromRelativePosition(anchor, doc.ydoc);
    if (at?.type === doc.body) return at.index;
  } catch { /* A damaged anchor is never a reason to replace other text. */ }
}

/** The character an anchor is on. */
export function character(key: number[]): Y.ID | undefined {
  try { return Y.decodeRelativePosition(Uint8Array.from(key)).item ?? undefined; } catch { /* A damaged anchor is on none. */ }
}

const known = (doc: ScreenplayDoc, id?: Y.ID): id is Y.ID => !!id && id.clock < Y.getState(doc.ydoc.store, id.client);

/** Whether the character an anchor is on is in the script, even when Undo gave it a new ID. */
function attached(doc: ScreenplayDoc, key: number[]): boolean {
  const id = character(key);
  return !!id && !!follow(doc, [[id.client, id.clock, 1]])[0]?.live;
}

function locate(doc: ScreenplayDoc, e: Edit, body: string): Range | undefined {
  if (e.conflict) return;
  let from = position(doc, e.start, true), to = position(doc, e.end, true);
  // Rejecting a co-writer's replacement puts the earlier proposal back with new character IDs.
  // The original neighbours must still enclose exactly that proposal. Never search for a similar line.
  if (e.added && (from === undefined || to === undefined || to - from !== e.added.length) &&
    bytes(e.left) && bytes(e.right) && (attached(doc, e.left) || attached(doc, e.right))) {
    from = position(doc, e.left, true);
    to = position(doc, e.right, true);
  }
  if (from === undefined || to === undefined || to < from) return;
  if (!e.added && from < to) {
    // A locked scene leaves its own placeholder between the gap's anchors. Reject replaces just
    // those placeholders. Any other writing in the gap still prevents a destructive rejection.
    const gap = fragment(doc.paragraphs(), from, to);
    if (gap.runs.length || !gap.paragraphs.length || !gap.paragraphs.every(p =>
      isOmitted(p) && plainText(p.runs) === OMITTED && e.removed.paragraphs.some(old =>
        old.type === "sceneHeading" && old.sceneNumber === p.sceneNumber && (old.sceneId ?? old.id) === p.sceneId))) return;
  } else if (to - from !== e.added.length || body.slice(from, to) !== e.added) return;
  // A split or a join can take the gap into another paragraph, still between the very same letters. When only what
  // follows is still there and the line is elsewhere, it was moved away with these words in it, or else deleted later.
  if ((doc.positionAt(from)?.paragraphId ?? "") !== e.paragraphId && character(e.left ?? e.start) && !attached(doc, e.left ?? e.start) &&
    (!e.added && character(e.end) && !attached(doc, e.end) || e.removed.runs.length && (doc.has(e.paragraphId) || !e.added && (body[to] ?? "\n") === "\n"))) return;
  const actual = e.added.includes("\n") ? fragment(doc.paragraphs(), from, to).paragraphs : [];
  if (actual.length !== e.breaks.length || actual.some((p, i) => p.id !== e.breaks[i])) return;
  // Restoring a paragraph another writer has already put back would duplicate it.
  if (e.removed.paragraphs.some(p => doc.has(p.id) && !e.breaks.includes(p.id))) return;
  return { from, to };
}

/** Where characters are among all that were ever in the script. Deleted ones keep their place, which tells their order. */
type Spots = (id?: Y.ID) => number | undefined;
export function spots(doc: ScreenplayDoc): Spots {
  const found = new Map<unknown, number>();
  return id => {
    if (!known(doc, id)) return;
    if (!found.size) for (let item = doc.body._start, at = 0; item; at += item.length, item = item.right) found.set(item, at);
    const item = Y.getItem(doc.ydoc.store, id), at = found.get(item);
    return at === undefined ? undefined : at + id.clock - item.id.clock;
  };
}

/** Sources, cut where something else may stand between their characters. */
function pieces(doc: ScreenplayDoc, sources: readonly Source[] = []): Source[] {
  const list: Source[] = [];
  for (const [client, clock, length] of sources) for (let at = clock, end = clock + length; at < end; at += list.at(-1)![2]) {
    const id = Y.createID(client, at), item = known(doc, id) ? Y.getItem(doc.ydoc.store, id) : undefined;
    list.push([client, at, Math.min(end, item ? item.id.clock + item.length : end) - at]);
  }
  return list;
}

/** Where the text a change deleted was, or where its anchors are if a scene move left that text behind. */
function home(edit: Edit, spot: Spots): number {
  const before = spot(character(edit.left ?? edit.start)) ?? -1, after = spot(character(edit.right ?? edit.end)) ?? Infinity;
  const [source] = edit.sources ?? [], own = spot(source ? Y.createID(source[0], source[1]) : edit.added ? character(edit.start) : undefined);
  return own !== undefined && before <= own && own <= after ? own : before + 0.5;
}

/** Orders changes with no text between them, by rank if both have one. Zero when nothing tells. */
const textOrder = (a: Edit, b: Edit, spot: Spots) => String(a.start) === String(b.start) && a.rank! - b.rank! || home(a, spot) - home(b, spot);

/** How much of the text a change deleted comes before one of its characters, or before a spot `between` them. */
function deletedAt(doc: ScreenplayDoc, { sources, removed }: Edit, at: number | undefined, spot: Spots, between = false): number | undefined {
  let length = 0, last = Infinity, found: number | undefined;
  if (at !== undefined) for (const [client, clock, size] of pieces(doc, sources)) {
    const start = spot(Y.createID(client, clock)) ?? Infinity;
    if (start <= at && at < start + size) found = length + Math.ceil(at - start);
    else if (between && last < at && at < start) found = length;
    last = start + size - 1;
    length += size;
  }
  return length === fragmentText(removed).length ? found : undefined;
}

/** Where in the text another change deleted the start and the end of this one are, if they are. */
function within(doc: ScreenplayDoc, other: Edit, edit: Edit, spot: Spots): [from?: number, to?: number] {
  if (edit.within?.id === other.id) return edit.within.ends;
  const first = deletedAt(doc, other, spot(character(edit.start)), spot), last = deletedAt(doc, other, spot(character(edit.end)), spot);
  if (edit.added) return [first, last === undefined ? undefined : last + 1];
  const text = fragmentText(other.removed), at = deletedAt(doc, other, home(edit, spot), spot, true), next = last ?? text.length;
  // Whole lines go below what was written since at the end of the line above them.
  if (at && at < text.length) return !edit.removed.runs.length && (text + "\n").indexOf("\n", at) === next ? [next, next] : [at, at];
  return [first === undefined ? undefined : first + 1, last];
}

/** Where deleted text goes back when others have written in its gap since. */
function gap(doc: ScreenplayDoc, edit: Edit, list: readonly Change[], body: string, spot: Spots): Range | undefined {
  const from = position(doc, edit.start), end = position(doc, edit.end), { runs, paragraphs } = edit.removed;
  if (from === undefined || end === undefined || paragraphs.some(p => doc.has(p.id))) return;
  if (!runs.length && from < end && (body + "\n").indexOf("\n", from) === end) return { from: end, to: end };
  const others = list.filter(c => c.added && c.range && from <= c.range.from && c.range.to <= end);
  if (from >= end || others.reduce((length, c) => length + c.added.length, 0) !== end - from) return;
  let at = from;
  for (const other of others) if (home(other, spot) <= home(edit, spot)) at = other.range!.to; else break;
  // Both ends of what goes back would join other lines than they came from.
  if (paragraphs.length && (runs.length && body.slice(from, at).includes("\n") || end < body.length && body[end] !== "\n" && body.slice(at, end).includes("\n"))) return;
  return { from: at, to: at };
}

/** Pending edits of the text, in the order of the script. */
export function edits(doc: ScreenplayDoc, writer?: { sessionId: string; author: string }): Change[] {
  const list: Change[] = [], spot = spots(doc);
  let body: string | undefined, untold: Source[] | undefined;
  /** How much of what was deleted is in the script: Undo brought it back, or a move took it along. Beta 42 didn't tell where to, and old records go. */
  const back = (source: Source) => {
    const [client, from, length] = source;
    untold ??= [...recordedMoves(doc).flatMap(({ chars, copy }) => copy ? [] : chars), ...traces(doc).flatMap(([, { from, to, why }]) => why === HOME ? pair(from, to) : [])
      .flatMap(([old, now]) => follow(doc, [now]).flatMap(({ from, live }) => live ? [partOf(old, now, from)] : []))];
    // Only what bears on this text: after many moves the whole list, once for each deletion, would slow every key.
    const near = untold.filter(([c, at, n]) => c === client && at < from + length && from < at + n);
    return joinSpans([...near, ...follow(doc, [source]).flatMap(({ from, live }) => live ? [from] : [])]).reduce((sum, [, at, n]) =>
      sum + Math.min(from + length, at + n) - Math.max(from, at), 0) / length;
  };
  for (const [key, value] of doc.meta) {
    if (!key.startsWith(CHANGE)) continue;
    if (writer) {
      const entry = value as Partial<Edit> | null;
      if (entry?.sessionId !== writer.sessionId || entry.author !== writer.author || entry.swapId) continue;
    }
    const edit = readEdit(key, value);
    if (!edit) continue;
    if (edit.sources && !edit.ordered) edit.sources = pieces(doc, edit.sources).sort((a, b) => (spot(Y.createID(a[0], a[1])) ?? 0) - (spot(Y.createID(b[0], b[1])) ?? 0));
    const latest = doc.meta.get(MOVED + edit.id) as Anchors | undefined, placed = doc.meta.get(PLACED + edit.id) as Anchors | undefined;
    if (placed?.of === edit.revision && typeof placed.revision === "string") edit.revision = placed.revision;
    for (const moved of [placed, latest, ...(Array.isArray(latest?.older) ? latest.older : [])]) if (moved?.revision === edit.revision && bytes(moved.start) && bytes(moved.end)) {
      edit.start = moved.start;
      edit.end = moved.end;
      if (bytes(moved.left) && bytes(moved.right)) [edit.left, edit.right] = [moved.left, moved.right];
      if (Number.isFinite(moved.rank)) edit.rank = moved.rank;
    }
    list.push(edit);
  }
  for (const edit of list) {
    // The released version stores a move as this deletion and a copy of the lines, which goes first: all that was deleted there finds one gap.
    const lines = edit.removed.paragraphs.map(p => p.id), copies = !lines.length ? [] : list.filter(c =>
      c !== edit && c.sessionId === edit.sessionId && c.time >= edit.time && c.breaks.some(id => lines.includes(id)));
    edit.inside = copies.sort((a, b) => a.time - b.time)[0]?.id;
    const parts = edit.inside || lines.length && !lines.some(id => doc.has(id)) ? [] : (edit.sources ?? []).map(back);
    // Only some of what was deleted is back.
    if (parts.some(part => part) && parts.some(part => part < 1)) edit.conflict = true;
    else if (parts.some(part => part)) {
      delete edit.sources;
      if (edit.added) edit.removed = { runs: [], paragraphs: [] };
      else edit.kept = true;
    }
    edit.range = edit.kept ? undefined : locate(doc, edit, body ??= doc.body.toString());
  }
  // A deletion at the start of another edit precedes it. Rejecting the edits walks this order backwards.
  const sort = () => list.sort((a, b) => (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity) || (a.range?.to ?? Infinity) - (b.range?.to ?? Infinity) ||
    textOrder(a, b, spot) || a.time - b.time || (a.id < b.id ? -1 : 1));
  sort();
  if (writer) return list;
  for (const edit of list) if (!edit.kept && !edit.inside) {
    if (!edit.range && !edit.added && !edit.conflict) edit.range = gap(doc, edit, list, body!, spot);
    const { range } = edit, dead = !attached(doc, edit.start);
    if (edit.added && !dead) continue;
    edit.inside = list.find(other => {
      if (other === edit || !other.sources?.length || !dead && !(range && other.range && other.range.from <= range.from && range.from <= other.range.to)) return false;
      const [from, to] = within(doc, other, edit, spot);
      return from !== undefined && (to !== undefined || (edit.added ? !attached(doc, edit.end) : !range && !!edit.removed.runs.length && fragmentText(other.removed) !== "\n"));
    })?.id;
  }
  for (const edit of list) if (edit.inside) delete edit.range;
  return sort();
}

/** Everything to review, in the order of the script. */
export function changes(doc: ScreenplayDoc): Change[] {
  const top = (id: string) => doc.has(id) ? doc.range(id).start : 0;
  const list = edits(doc).map(c => c.kept ? { ...c, range: { from: top(c.paragraphId), to: top(c.paragraphId) } } : c);
  return [...list, ...movedScenes(doc, list)].sort((a, b) => (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity));
}

/** The place of a change, also when the text after a deletion has moved away: the gap is still behind the text before it. */
function placeOf(doc: ScreenplayDoc, edit: Change): Range | undefined {
  if (edit.range || edit.added || edit.inside || edit.kept || edit.conflict) return edit.range;
  const at = position(doc, edit.start);
  if (at !== undefined && (!character(edit.start) || attached(doc, edit.start) && doc.positionAt(at)?.paragraphId === edit.paragraphId)) return { from: at, to: at };
}

const isTied = (edit: Edit, ends: Partial<Edit>) => Object.entries(ends).every(([name, key]) => String(key) === String(edit[name as keyof Edit]));

/** Give a change other anchors. */
export function retie(doc: ScreenplayDoc, edit: Change, ends: Partial<Edit>): void {
  const { start, end, left, right, rank } = { ...edit, ...ends }, of = (doc.meta.get(CHANGE + edit.id) as Edit).revision;
  if (!isTied(edit, ends)) doc.meta.set(PLACED + edit.id, { of, revision: newId(), start, end, left, right, rank });
}

const endsAt = (doc: ScreenplayDoc, edit: Edit, from: number, to: number): Partial<Edit> => ({
  start: anchor(doc, from, edit.added ? 1 : -1), end: anchor(doc, to, edit.added ? -1 : 1),
  ...(edit.left && edit.right ? { left: anchor(doc, from, -1), right: anchor(doc, to, 1) } : {}),
});

/** The anchors of changes, listed in the order of the script, on the text now around them. */
function ties(doc: ScreenplayDoc, placed: readonly (Range & { edit: Change })[]): [Change, Partial<Edit>][] {
  return placed.map(({ edit, from, to }, i) => {
    const alone = ![placed[i - 1], placed[i + 1]].some(other => other?.from === from && other.to === to);
    return [edit, { ...endsAt(doc, edit, from, to), ...(alone ? {} : { rank: i }) }];
  });
}
export function tie(doc: ScreenplayDoc, placed: readonly (Range & { edit: Change })[]): void {
  for (const [edit, ends] of ties(doc, placed)) retie(doc, edit, ends);
}

/** Put the text before the first line break after it, as the engine does before a move, and the changes in it with it. */
export function absorbLead(doc: ScreenplayDoc): void {
  const lead = doc.lead(), text = textAt(doc, 0, lead), after = (index: number) => index <= lead ? index + 1 : index;
  const placed = lead ? edits(doc).flatMap(edit => edit.range && edit.range.from <= lead && (edit.range.from || edit.added || edit.removed.runs.length)
    ? [{ edit, from: after(edit.range.from), to: after(edit.range.to) }] : []) : [];
  doc.absorbLead();
  trace(doc, text, 1, SAME);
  tie(doc, placed);
}

/** The anchors of a change on other characters: `follow` says where the one at an index is once the text has moved. */
export function tiedTo(doc: ScreenplayDoc, edit: Edit, follow: (index: number) => () => number): () => Partial<Edit> {
  const ends = (["start", "end", "left", "right"] as const).map(name => {
    const key = edit[name];
    if (!key || !attached(doc, key)) return () => [name, key];
    const { assoc } = Y.decodeRelativePosition(Uint8Array.from(key)), side = assoc < 0 ? 1 : 0, at = follow(position(doc, key)! - side);
    return () => [name, anchor(doc, at() + side, assoc)];
  });
  return () => Object.fromEntries(ends.map(end => end()));
}

// Yjs restores words with new character IDs. Only the replica doing Undo knows their old IDs. Publish
// those positions separately so a save or sync keeps them, without overwriting the entry Redo depends on.
function reanchor(doc: ScreenplayDoc, tx: Y.Transaction): void {
  const list = edits(doc), updates = ties(doc, list.flatMap(edit => { const range = placeOf(doc, edit); return range ? [{ edit, ...range }] : []; })).filter(([edit, ends]) => !isTied(edit, ends));
  if (updates.length) doc.ydoc.transact(() => {
    for (const [{ id, revision }, ends] of updates) {
      const { older = [], ...last } = (doc.meta.get(MOVED + id) ?? {}) as Anchors;
      doc.meta.set(MOVED + id, { revision, ...ends, older: [last, ...older].filter(m => m.revision && m.revision !== revision).slice(0, 50) });
    }
  }, REANCHOR);
  doc.ydoc.transact(() => { traceUndo(doc, tx, list); finish(doc); }, REANCHOR);
}

/**
 * After `doc` was loaded with the text of `source`, which gave every character a new ID: tie the tracked changes copied
 * from `source` to the same places in `doc`. One that has no place in `source` gets none in `doc` either: its old
 * position would now resolve to the start of the script, and Reject would put the deleted words there.
 */
export function reanchorChanges(source: ScreenplayDoc, doc: ScreenplayDoc): void {
  const spot = spots(source), list = edits(source).sort((a, b) => textOrder(a, b, spot));
  const text = (index: number, length: number) => textAt(source, index, length), lead = source.lead();
  if (isPending(doc)) trace(doc, [...text(lead, 1), ...text(0, lead), ...text(lead + 1, Infinity)], 0, HOME);
  for (const [rank, { range, inside, ...edit }] of list.entries()) {
    const other = list.find(c => c.id === inside && c.sources);
    // Its position is in the change itself from here on.
    forget(doc, edit.id);
    if (other) {
      // Its place is in the text the other change deleted, and nowhere in the script.
      const [from, to = from] = within(source, other, edit, spot);
      doc.meta.set(CHANGE + edit.id, { ...edit, start: [], end: [], rank, within: { id: other.id, ends: [from, to] } });
      continue;
    }
    const place = (at: number | undefined, assoc: number) => at === undefined ? [] : anchor(doc, source.loadedIndex(at), assoc);
    for (const [a, b] of [["start", "end"], ["left", "right"]] as const) if (edit[a] && edit[b]) {
      const inward = a === "start" && edit.added ? 1 : -1, ends = [edit[a], edit[b]];
      const [from, to] = a === "start" && range ? [range.from, range.to] : ends.some(key => attached(source, key)) ? ends.map(key => position(source, key)) : [];
      [edit[a], edit[b]] = [place(from, inward), place(to, -inward)];
    }
    doc.meta.set(CHANGE + edit.id, { ...edit, rank });
  }
}

interface Splice extends Range { added: string; at: number; sources: Source[] }

/** A replacement may arrive in either order and as several styled inserts. Retains separate independent edits. */
function splices(event: Y.YTextEvent): Splice[] {
  let from = 0, at = 0;
  const list: Splice[] = [];
  let edit: Splice | undefined;
  for (const op of event.delta) {
    if (op.retain) {
      from += op.retain;
      at += op.retain;
      edit = undefined;
      continue;
    }
    if (!edit) list.push(edit = { from, to: from, at, added: "", sources: [] });
    if (op.delete) edit.to = from += op.delete;
    if (typeof op.insert === "string") {
      edit.added += op.insert;
      at += op.insert.length;
    }
  }
  // Yjs still has the deleted items in reading order until observers finish. Match them to
  // the deletions in this event, excluding text both created and deleted during the edit.
  const cuts = list.filter(e => e.to > e.from);
  let index = 0, count = 0;
  for (let item = event.target._start; item && index < cuts.length; item = item.right) {
    if (!item.deleted || !item.countable || !event.deletes(item) || event.adds(item)) continue;
    const cut = cuts[index]!;
    cut.sources.push([item.id.client, item.id.clock, item.length]);
    count += item.length;
    if (count === cut.to - cut.from) { index++; count = 0; }
  }
  return list;
}

interface Before { paragraphs: readonly Paragraph[]; author: string; own: Located[] }

/** Selection, Backspace and Delete can remove the same letters in different orders and sizes.
 * Count only original letters, excluding corrections to the writer's own proposed text. */
function originalSources(edits: readonly Splice[], previous: Located[] = []): Source[] {
  const spans = previous.flatMap(c => (c.sources ?? []).map(source => ({ at: c.range.from, source })));
  for (const edit of edits) {
    let at = edit.from;
    for (const [client, clock, length] of edit.sources) {
      const end = at + length;
      let start = at;
      for (const { range } of previous) {
        if (range.from >= end) break;
        if (range.to <= start) continue;
        if (start < range.from) spans.push({ at: start, source: [client, clock + start - at, range.from - start] });
        start = range.to;
      }
      if (start < end) spans.push({ at: start, source: [client, clock + start - at, end - start] });
      at = end;
    }
  }
  const result: Source[] = [];
  for (const { source: [client, clock, length] } of spans.sort((a, b) => a.at - b.at)) {
    const last = result.at(-1);
    if (last && last[0] === client && last[1] + last[2] === clock) last[2] += length;
    else result.push([client, clock, length]);
  }
  return result;
}

/** This writer's earlier changes that an edit continues or corrects. */
function continued(before: Before, edit: Splice, time: number): Located[] {
  return before.own.filter(c => {
    const { from, to } = c.range;
    // Typing or replacing a selection at an earlier deletion's gap completes that replacement.
    if (from === to && edit.from <= from && from <= edit.to) return true;
    if (edit.from < to && edit.to > from) return true;
    const adjacent = edit.from === to || edit.to === from;
    // Don't copy an entire pasted scene into Undo and sync again for every subsequent keystroke.
    return adjacent && c.added.length < 512 && time - c.time < 2500 && !edit.added.includes("\n") &&
      (edit.from === edit.to || !c.added && !edit.added);
  });
}

/** Keep a typing run together. Correcting an earlier insertion by this writer updates its proposal too. */
function combine(before: Before, edit: Splice, time: number) {
  const previous = continued(before, edit, time);
  if (!previous.length) return;
  const from = Math.min(edit.from, previous[0]!.range.from), to = Math.max(edit.to, previous.at(-1)!.range.to);
  const removed: BodyFragment = { runs: [], paragraphs: [] };
  let cursor = from;
  for (const c of previous) {
    if (c.range.from < cursor) return;
    append(removed, fragment(before.paragraphs, cursor, c.range.from));
    append(removed, c.removed);
    cursor = c.range.to;
  }
  append(removed, fragment(before.paragraphs, cursor, to));
  // Other edits in the same step moved this one by as much as its own position changed.
  const shift = edit.at - edit.from;
  return { previous, removed, start: from + shift, end: to + shift + edit.added.length - (edit.to - edit.from) };
}

interface Step { edit: Splice; parts: Splice[]; merged?: ReturnType<typeof combine> }

/**
 * The review records an edit makes or updates. Correcting one earlier insertion in several places at once (a rewritten
 * line, Replace All) updates that proposal, so those places are taken together. Whole paragraphs that move or go
 * along with other edits stay records of their own.
 */
function steps(before: Before, edits: readonly Splice[], time: number, body: string): Step[] {
  const groups: { edit: Splice; parts: Splice[]; previous: Located[] }[] = [];
  for (const edit of edits) {
    const alone = edits.length > 1 && (edit.added.includes("\n") || fragment(before.paragraphs, edit.from, edit.to).paragraphs.length > 0);
    const previous = alone ? [] : continued(before, edit, time), last = groups.at(-1);
    if (last && previous.some(c => last.previous.includes(c))) {
      last.edit = { ...last.edit, to: edit.to, added: body.slice(last.edit.at, edit.at + edit.added.length) };
      last.parts.push(edit);
      last.previous.push(...previous);
    } else groups.push({ edit, parts: [edit], previous });
  }
  return groups.flatMap(({ edit, parts, previous }): Step[] => {
    const merged = previous.length ? combine(before, edit, time) : undefined;
    return merged ? [{ edit, parts, merged }] : parts.map(part => ({ edit: part, parts: [part] }));
  });
}

const reviewing = new WeakSet<DocumentSession>();

/** Follow only this window's writing. Remote edits, production bookkeeping, review decisions and Undo
 * already carry their own metadata. The paragraphs in a snapshot stay immutable through the edit. */
export function watchChanges(session: DocumentSession, name: () => string): () => void {
  const doc = session.doc;
  const snapshots = new WeakMap<Y.Transaction, Before>();
  let recording = false;
  const beforeEdit = (tx: Y.Transaction) => {
    if (tx.origin !== LOCAL_ORIGIN || recording || !tracking(doc) || reviewing.has(session)) return;
    const author = name().trim() || "Writer";
    const own = edits(doc, { sessionId: session.id, author }).filter((c): c is Located => !!c.range);
    snapshots.set(tx, { author, paragraphs: doc.paragraphs(), own });
  };
  const observe = (event: Y.YTextEvent, tx: Y.Transaction) => {
    const before = snapshots.get(tx);
    if (tx.origin === session.undo || recording || !tx.local || reviewing.has(session) || session.isWholeDraft(tx) || session.isFollowingMoves) return;
    if (!before || session.isFollowUp(tx)) {
      if (isPending(doc)) session.followEdit(() => { for (const { at, added } of splices(event)) traceNew(doc, textAt(doc, at, added.length), session.id); finish(doc); });
      return;
    }
    const edits = splices(event);
    if (!edits.length) return;
    const swapId = tx.meta.get(SWAPPED_ALTERNATIVE);
    const time = Date.now(), body = doc.body.toString();
    recording = true;
    try { session.followEdit(() => {
      const list = swapId ? edits.map((edit): Step => ({ edit, parts: [edit] })) : steps(before, edits, time, body);
      for (const { edit, parts, merged } of list) {
        const start = merged?.start ?? edit.at, end = merged?.end ?? edit.at + edit.added.length;
        const added = body.slice(start, end);
        const removed = merged?.removed ?? fragment(before.paragraphs, edit.from, edit.to);
        const removedText = fragmentText(removed);
        const sources = originalSources(parts, merged?.previous);
        const written = joinTyped(doc, [...merged?.previous.flatMap(c => c.written ?? []) ?? [], ...textAt(doc, start, added.length)]);
        const breaks = added.includes("\n") ? fragment(doc.paragraphs(), start, end).paragraphs.map(p => p.id) : [];
        const id = merged?.previous[0]?.id ?? newId(), deleted = fragment(before.paragraphs, edit.from, edit.to);
        for (const old of merged?.previous ?? []) if (old.id !== id) forget(doc, old.id);
        if (removedText === added && !breaks.length && !removed.paragraphs.length) {
          if (!added) traceNew(doc, written, session.id, GONE);
          doc.meta.delete(CHANGE + id);
          continue;
        }
        const proposed: Edit = {
          id, revision: newId(), sessionId: session.id, author: before.author, time, added, removed, breaks,
          ...(sources.length ? { sources, ordered: true } : {}), ...(written.length ? { written } : {}),
          // For insertions both ends point inward. A deletion needs an intact gap between its neighbours.
          start: anchor(doc, start, added ? 1 : -1), end: anchor(doc, end, added ? -1 : 1),
          ...(added ? { left: anchor(doc, start, -1), right: anchor(doc, end, 1) } : {}),
          // Words from a new line belong to that one, also when it is deleted with them.
          paragraphId: (removed.runs.length && !deleted.runs.length && deleted.paragraphs[0]?.id) || (doc.positionAt(start)?.paragraphId ?? ""),
          ...(swapId ? { swapId } : {}),
        };
        doc.meta.set(CHANGE + id, proposed);
      }
      finish(doc);
    }); } finally { recording = false; }
  };
  const beforeMove: Parameters<typeof doc.moveListeners.add>[0] = (ranges, anchor) => {
    const tx = doc.ydoc._transaction!;
    if (tx.origin !== LOCAL_ORIGIN || reviewing.has(session)) return;
    // The move is the change, not the text it takes out and puts in.
    snapshots.delete(tx);
    return followMove(doc, ranges, anchor, tracking(doc) ? { author: name().trim() || "Writer", sessionId: session.id } : undefined);
  };
  doc.ydoc.on("beforeTransaction", beforeEdit);
  doc.body.observe(observe);
  doc.moveListeners.add(beforeMove);
  const afterMove = (typing: readonly MoveKnowledge[], unwanted: readonly Unwanted[], withdrawn: WithdrawnMove[]) => {
    if (withdrawn.length) {
      // Both writers have a review entry for the same heading. Keep the surviving move. A reopened
      // window has a different session ID, but the Yjs client that wrote each entry stays the same.
      for (const move of moves(doc)) {
        const writer = doc.meta._map.get(MOVE + move.id)?.id.client;
        if (withdrawn.some(({ headingId, mover }) => move.ids[0] === headingId && writer === mover)) forget(doc, move.id);
      }
      finish(doc);
    }
    if (isPending(doc)) for (const { chars, copy } of typing) trace(doc, chars, copy!, SAME);
    // Tie this window's changes to the characters their text has now: only this window can tell once co-writers have moved it.
    const isGone = (id?: Y.ID) => known(doc, id) && Y.getItem(doc.ydoc.store, id).deleted;
    tie(doc, edits(doc).flatMap(edit => {
      if (edit.sessionId !== session.id) return [];
      // A deletion that was repeated in the copy belongs there.
      const parts = edit.added ? [] : follow(doc, edit.sources ?? []), repeated = parts.filter(({ to: [client, clock] }) =>
        unwanted.some(([[owner, at, length]]) => owner === client && at <= clock && clock < at + length));
      const at = repeated.length && (!edit.range || repeated.length === parts.length) ? indexAfter(doc, repeated[0]!.to) : undefined;
      if (at !== undefined) return [{ edit, from: at, to: at }];
      const range = placeOf(doc, edit);
      return range && (!edit.range || [edit.start, edit.end].some(key => isGone(character(key)))) ? [{ edit, ...range }] : [];
    }));
  };
  session.moveFollowers.add(afterMove);
  // Also when only the review changed: Undo of a decision can bring back a change in a scene that has moved meanwhile.
  const afterUndo = (tx: Y.Transaction) => { if (tx.origin === session.undo) reanchor(doc, tx); };
  doc.ydoc.on("afterTransaction", afterUndo);
  return () => {
    session.moveFollowers.delete(afterMove);
    doc.ydoc.off("afterTransaction", afterUndo);
    doc.moveListeners.delete(beforeMove);
    doc.ydoc.off("beforeTransaction", beforeEdit);
    doc.body.unobserve(observe);
  };
}

// Two writers can replace the same source while apart. After sync their insertions sit side by side.
// Only the last rejection should restore those words. Accepting either keeps the original removed.
function resolveSharedDeletions(doc: ScreenplayDoc, chosen: Change[], current: Map<string, Change>, decision: "accept" | "reject") {
  const updates = new Map<string, Edit | null>(chosen.map(item => [item.id, null]));
  const letters = (list?: Source[]) => String(pieces(doc, list).sort(([a, i], [b, j]) => a - b || i - j));
  if (decision === "accept") for (const item of chosen) current.delete(item.id);
  for (const item of chosen) {
    current.delete(item.id);
    const sources = item.sources;
    if (!sources?.length) continue;
    let restoreElsewhere = false;
    for (const other of current.values()) {
      if (!other.sources?.some(([client, at, n]) => sources.some(([id, start, len]) =>
        id === client && start < at + n && at < start + len))) continue;
      const same = !item.swapId && !other.swapId && letters(sources) === letters(other.sources) &&
        fragmentText(item.removed) === fragmentText(other.removed);
      if (decision === "reject") {
        // A deletion with no replacement can still be reviewed if this edit alone fills its gap.
        const opensGap = !other.added && !other.conflict && !other.removed.paragraphs.length && item.range &&
          position(doc, other.start) === item.range.from && position(doc, other.end) === item.range.to;
        if (!same || !other.range && !opensGap) {
          throw new Error("The passage changed in overlapping edits. Edit the wording you want, then accept the changes.");
        }
        restoreElsewhere = true;
      } else if (same && !other.added) {
        // Accepting this replacement also settles a proposal to delete those exact letters.
        current.delete(other.id);
        updates.set(other.id, null);
      } else {
        if (same) {
          other.removed = { runs: [], paragraphs: [] };
          delete other.sources;
        } else other.conflict = true;
        const { range, inside, ...remaining } = other;
        updates.set(other.id, remaining);
      }
    }
    if (restoreElsewhere) item.removed = { runs: [], paragraphs: [] };
  }
  return updates;
}

/**
 * Put the original text of these edits back. What was changed inside a deletion can only follow once that is back.
 * Returns which characters came back as which.
 */
function restore(doc: ScreenplayDoc, chosen: readonly Change[]): ReturnType<typeof pair> {
  const left = new Map(chosen.map(c => [c.id, c.removed])), restored: ReturnType<typeof pair> = [];
  if (chosen.some(c => !c.range && !c.inside)) throw new Error(CHANGED);
  while (left.size) {
    const list = edits(doc), spot = spots(doc), ready = list.filter((c): c is Located => !!c.range && left.has(c.id));
    const copies = ready.filter(c => !c.sources?.length && list.some(other => other.inside === c.id)), now = copies.length ? copies : ready;
    if (!now.length) throw new Error(CHANGED);
    const placed: (Range & { edit: Change })[] = [], starts = new Map<string, number>();
    let shift = 0;
    for (const edit of list) if (edit.range) {
      const from = edit.range.from + shift, removed = left.get(edit.id);
      if (removed && now.includes(edit as Located)) {
        starts.set(edit.id, from);
        shift += fragmentText(removed).length - (edit.range.to - edit.range.from);
      } else placed.push({ edit, from, to: edit.range.to + shift });
    }
    // What ends in text that goes back now goes on its new characters.
    const hidden = list.filter(c => !c.range).sort((a, b) => textOrder(a, b, spot)).flatMap((edit, rank) => now.flatMap(cut => {
      const [from, to] = within(doc, cut, edit, spot), end = edit.added || from !== fragmentText(cut.removed).length ? undefined : from;
      return from === undefined && to === undefined ? [] : [{ edit, rank, start: starts.get(cut.id)!, from, to: to ?? end }];
    }));
    for (const item of now.reverse()) {
      const removed = left.get(item.id)!;
      left.delete(item.id);
      // A swap exchanged two lines. Replacing just the active text would discard the other take.
      if (item.swapId) {
        const take = records(doc, "alternative", true).find(r => r.id === item.swapId);
        const at = doc.positionAt(item.range.from);
        if (!take || take.text !== fragmentText(removed) || !at || at.offset !== 0 ||
          resolveAnchor(doc, take.anchor)?.paragraphId !== at.paragraphId ||
          plainText(doc.paragraph(at.paragraphId).runs) !== item.added) {
          throw new Error("The alternate line or the line it belongs to changed. Review both versions before swapping them back.");
        }
        swapAlternative(doc, take);
      } else doc.replaceFragment(item.range.from, item.range.to, removed);
      if (fragmentText(removed)) {
        trace(doc, item.sources ?? [], item.range.from, HOME);
        restored.push(...pair(item.sources ?? [], textAt(doc, item.range.from, fragmentText(removed).length)));
      }
      forget(doc, item.id);
    }
    tie(doc, placed);
    for (const { edit, rank, start, from, to } of hidden) {
      // The words written for the letters before a deleted one can stand on either side of it. They come first.
      const at = from === to ? hidden.reduce((at, h) => h.start === start && h.rank < rank && h.from === at ? h.to : at, from) : undefined;
      const ends = endsAt(doc, edit, start + (at ?? from ?? 0), start + (at ?? to ?? 0));
      if (from === undefined) delete ends.start, delete ends.left;
      if (to === undefined) delete ends.end, delete ends.right;
      retie(doc, edit, { ...ends, rank });
    }
  }
  return restored;
}

function review(doc: ScreenplayDoc, selected: readonly Change[], decision: "accept" | "reject"): void {
  const current = new Map(edits(doc).map(c => [c.id, c])), pending = moves(doc);
  for (const { id, revision, move } of selected) {
    if ((move ? pending.find(m => m.id === id) : current.get(id))?.revision !== revision) throw new Error("The change was updated. Review it again.");
  }
  const chosen = selected.flatMap(c => c.move ? [] : [current.get(c.id)!]), earlier = new Set(current.keys());
  if (decision === "accept") {
    // What was changed in text that is now gone for good went with it. A line that the released version moved is still
    // in the script, or in a later cut.
    const all = [...current.values()], takes = (cut: Change, line: string) => cut.removed.paragraphs.some(p => p.id === line);
    for (const item of chosen) chosen.push(...all.filter(c => c.inside === item.id && !chosen.includes(c) && (c.added && !takes(item, c.paragraphId) ||
      !doc.has(c.paragraphId) && !all.some(cut => cut !== c && takes(cut, c.paragraphId) && !chosen.includes(cut)))));
    // A heading that goes for good may be all that says where a scene was.
    learn(doc);
    // Accepted text can stand on either side of what a rejection puts back beside it.
    traceNew(doc, chosen.flatMap(c => c.written ?? []), "", OVER);
  }
  if (new Set([...current.values()].map(c => c.sessionId)).size > 1) doc.meta.set(SHARED, true);
  const updates = resolveSharedDeletions(doc, chosen, current, decision);
  for (const [id, edit] of updates) if (edit) doc.meta.set(CHANGE + id, { ...edit, revision: newId() });
  // Two identical deletions clear two review entries but only one restores text.
  const back = decision === "reject" ? chosen.filter(c => !c.kept && (c.added || c.removed.runs.length || c.removed.paragraphs.length)) : [];
  // Moves newest first, each on the script as that move left it: with the deleted scenes, and before added headings go.
  const isNew = (c: Change) => !c.removed.runs.length && !c.removed.paragraphs.length && !back.some(b => b.inside === c.id);
  const restored = restore(doc, back.filter(c => !isNew(c)));
  const added = back.filter(isNew).map(c => c.id);
  for (const [id, edit] of updates) if (!edit && !added.includes(id)) forget(doc, id);
  for (const { id } of pending.reverse()) if (selected.some(c => c.id === id)) decideMove(doc, id, decision);
  // Not what a move has taken elsewhere since: Undo of this decision would leave the changes tied to it there.
  recordRestored(doc, restored.flatMap(([from, to]) => follow(doc, [to]).flatMap(part => part.live ? pair([partOf(from, to, part.from)], [part.to]) : [])));
  // A move splits an addition it takes a part of.
  if (added.length) restore(doc, edits(doc).flatMap(c =>
    added.some(id => c.id === id || !earlier.has(c.id) && c.id.startsWith(id + ".")) ? { ...c, removed: { runs: [], paragraphs: [] } } : []));
}

/** Decide exactly the changes shown to the writer. */
export function decide(session: DocumentSession, selected: Change[], decision: "accept" | "reject"): void {
  // On a copy first: a decision that can't be carried out to the end changes nothing here.
  if (decision === "reject") {
    const state = session.doc.encodeState(), copy = ScreenplayDoc.fromUpdate(state);
    review(copy, selected, decision);
    // The end of a split line would join another one when the start of it is gone.
    const body = copy.body.toString();
    for (const { id, breaks, paragraphId, right } of selected) if (breaks?.length && right && ![session.doc, copy].some(doc => doc.has(paragraphId))) {
      const at = position(copy, right) ?? 0, { left } = session.doc.meta.get(CHANGE + id) as Edit;
      if (!attached(copy, left ?? []) && (body[at] ?? "\n") !== "\n" && body[at - 1] !== "\n") throw new Error(CHANGED);
    }
    // Without a scene that moved, a second writer or a line added beside accepted text, what goes back has never been in doubt.
    const unsure = selected.some(c => c.breaks?.length || c.sources && !c.ordered) && (traces(session.doc).length || recordedMoves(session.doc).length) || moves(session.doc).length || [SHARED, SETTLED].some(key => copy.meta.has(key));
    const before = unsure ? original(ScreenplayDoc.fromUpdate(state)) : undefined, after = before && original(copy);
    if (copy.lead() > session.doc.lead() || before && (after?.script !== before.script || after.misplaced > before.misplaced)) throw new Error(CHANGED);
  }
  session.undo.stopCapturing();
  reviewing.add(session);
  try {
    session.edit(() => { review(session.doc, selected, decision); finish(session.doc); });
  } finally {
    reviewing.delete(session);
    session.undo.stopCapturing();
  }
}
