// One record per proposed edit. The draft always contains the new wording. Only the review record holds
// deleted text, including formatting and any paragraph breaks needed to put it back.
import {
  addsBodyItem, asParagraph, asRun, currentAnchor, cutParts, cutRuns, deleteSetOf, follow, indexAfter, isOmitted, joinSpans, MOVE_KNOWLEDGE_PREFIX, newId, NON_PRINTING, OMITTED, onlyFormatsBody, pair, partOf, plainText, recordedMoves, recordRestored, sceneNumbersLocked, ScreenplayDoc, type BodyFragment, type MoveKnowledge, type Paragraph, type Unwanted,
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
  /** Partial deletions lack a paragraph header. Record whether the line printed
   * when the writer deleted these runs, before a later change of element. */
  removedFromPrint?: true;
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
  /** Each line it went on that became another element, as it was and as the edit left it: a paste takes over an empty or emptied line. */
  lines?: TakenLine[];
  swapId?: string;
}

type TakenLine = [was: Paragraph, now: Paragraph];

/** Where Undo put a change's text. Undo can return to an earlier revision, so those keep their places too. */
type Anchors = Partial<Edit> & { of?: string; older?: Anchors[] };

interface Range { from: number; to: number }
export interface Change extends Edit {
  range?: Range;
  /** The later change to decide first: a deletion that took this one along, or a copy of the lines in it. */
  inside?: string;
  /** A move has no text of its own: the headings that moved, and the one they came after. */
  move?: { headings: string[]; after?: string; proposedBy?: "ai-apps" };
}
export type Located = Change & { range: Range };

/** Delete a change or a move, with what others made of it. */
export const forget = (doc: ScreenplayDoc, id: string) => { for (const key of [CHANGE, MOVED, PLACED, MOVE, ORDER]) doc.meta.delete(key + id); };

export function isPending(doc: ScreenplayDoc): boolean {
  for (const key of doc.meta.keys()) if (key.startsWith(CHANGE) || key.startsWith(MOVE)) return true;
  return false;
}

/** A move is over when its scene is gone for good. With nothing left to review, no record stays of how the script got here. */
export function finish(doc: ScreenplayDoc): void {
  const over = moves(doc).filter(move => !move.ids.some(id => doc.has(id))), shown = over.length ? movedScenes(doc, edits(doc)) : [];
  for (const { id } of over) if (!shown.some(c => c.id === id)) decideMove(doc, id, "reject");
  for (const key of doc.meta.keys()) if (key.startsWith(CHANGE)) return;
  if (movedScenes(doc, []).length) return;
  for (const key of [...doc.meta.keys()]) if ([PLACED, MOVE, ORDER, TRACE].some(name => key.startsWith(name))) doc.meta.delete(key);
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
    { ...edit, id: `${edit.id}.${newId()}`, removed: { runs: [], paragraphs: removed.paragraphs.slice(paragraphs) }, sources: after, lines: undefined,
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
export function fragment(paragraphs: readonly Paragraph[], from: number, to: number): BodyFragment {
  const result: BodyFragment = { runs: [], paragraphs: [] };
  if (from === to) return result;
  let at = 0;
  for (const p of paragraphs) {
    if (at >= to) break;
    const end = p.runs.reduce((n, run) => n + run.text.length, at + 1);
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

function bytes(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length > 1000) return false;
  for (let i = 0; i < value.length; i++) {
    const n = value[i];
    if (!Number.isInteger(n) || n < 0 || n >= 256) return false;
  }
  return true;
}

// A sparse array can pass Array.every and still throw when Undo reads a span.
export function isSources(value: unknown): value is Source[] {
  if (!Array.isArray(value)) return false;
  for (const s of value) {
    if (!Array.isArray(s) || s.length !== 3 ||
      !Number.isSafeInteger(s[0]) || !Number.isSafeInteger(s[1]) || !Number.isSafeInteger(s[2])) return false;
  }
  return true;
}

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
  if (!e.lines) return { ...e, removed: { runs, paragraphs } };
  const lines = (Array.isArray(e.lines) ? e.lines : []).flatMap((line): TakenLine[] => {
    const [was, now] = Array.isArray(line) ? line.map(asParagraph) : [];
    return was && now ? [[was, now]] : [];
  });
  return { ...e, removed: { runs, paragraphs }, lines };
}

// Cache the character ID and a slot in the writer's history. Neither keeps
// an old document alive. The character's position can change on every key.
interface Anchor {
  bytes: Uint8Array;
  at: Y.RelativePosition;
  slot?: number;
  canonical?: boolean;
}
const decoded = new WeakMap<number[], Anchor>();

function sameBytes(key: number[], other: ArrayLike<number>): boolean {
  if (key.length !== other.length) return false;
  for (let i = 0; i < key.length; i++) if (key[i] !== other[i]) return false;
  return true;
}

function readAnchor(key: number[]): Anchor | undefined {
  const saved = decoded.get(key);
  if (saved && sameBytes(key, saved.bytes)) return saved;
  try {
    const bytes = Uint8Array.from(key), value = { bytes, at: Y.decodeRelativePosition(bytes) };
    decoded.set(key, value);
    return value;
  } catch { /* Invalid review record. */ }
}

// Splits and merges can move the character to a different slot. Always check
// its clock against the live store, even when the same file is open twice.
function liveItem(doc: ScreenplayDoc, ref: Anchor) {
  const id = ref.at.item;
  if (!id) return;
  const items = doc.ydoc.store.clients.get(id.client);
  if (!items) return;
  let item = ref.slot === undefined ? undefined : items[ref.slot];
  if (!item || id.clock < item.id.clock || id.clock >= item.id.clock + item.length) {
    if (!known(doc, id)) return;
    ref.slot = Y.findIndexSS(items, id.clock);
    item = items[ref.slot];
  }
  if (item instanceof Y.Item && !item.deleted && !item.redone && item.parent === doc.body) return item;
}

function liveIndex(doc: ScreenplayDoc, ref: Anchor): number | undefined {
  const item = liveItem(doc, ref);
  if (item?.countable) return doc.itemStart(item)! + (ref.at.item!.clock - item.id.clock) + (ref.at.assoc < 0 ? 1 : 0);
}

export function anchor(doc: ScreenplayDoc, index: number, assoc: number, prior?: number[]): number[] {
  const saved = prior && decoded.get(prior);
  // A live character at the requested offset identifies this position.
  // Check its encoding once before reusing the bytes from another session.
  if (prior && saved?.at.assoc === assoc && sameBytes(prior, saved.bytes) && liveIndex(doc, saved) === index &&
    (saved.canonical || sameBytes(prior, Y.encodeRelativePosition(saved.at)))) {
    saved.canonical = true;
    return prior;
  }
  const at = doc.relativePosition(index, assoc), bytes = Y.encodeRelativePosition(at);
  if (prior && sameBytes(prior, bytes)) {
    decoded.set(prior, { bytes, at, canonical: true });
    return prior;
  }
  return Array.from(bytes);
}

/** When resolving several anchors, start from the nearest indexed line. */
export function position(doc: ScreenplayDoc, key: number[], many = false): number | undefined {
  try {
    const ref = readAnchor(key);
    if (!ref) return;
    const live = many ? liveIndex(doc, ref) : undefined;
    if (live !== undefined) return live;
    // If the moved copy was itself deleted, a writer receiving both updates at once has no local
    // link to it. Use the same recorded move as a writer who saw the copy, including after a reopen.
    let anchor = ref.at;
    const target = anchor.item && follow(doc, [[anchor.item.client, anchor.item.clock, 1]])[0];
    if (anchor.item && !target?.live) anchor = currentAnchor(doc, anchor);
    if (many && anchor.item) {
      const [client, clock] = target?.live ? target.to : follow(doc, [[anchor.item.client, anchor.item.clock, 1]])[0]!.to;
      return doc.characterIndex(Y.createID(client, clock), anchor.assoc);
    }
    const at = Y.createAbsolutePositionFromRelativePosition(anchor, doc.ydoc);
    if (at?.type === doc.body) return at.index;
  } catch { /* A damaged anchor is never a reason to replace other text. */ }
}

/** The character an anchor is on. */
export function character(key: number[]): Y.ID | undefined {
  return readAnchor(key)?.at.item ?? undefined;
}

const known = (doc: ScreenplayDoc, id?: Y.ID): id is Y.ID => !!id && id.clock < Y.getState(doc.ydoc.store, id.client);

/** Whether the character an anchor is on is in the script, even when Undo gave it a new ID. */
function attached(doc: ScreenplayDoc, key: number[]): boolean {
  const ref = readAnchor(key), id = ref?.at.item;
  return !!ref && !!id && (!!liveItem(doc, ref) || !!follow(doc, [[id.client, id.clock, 1]])[0]?.live);
}

/** The character after a hard break is in the new paragraph. A soft break
 * stays in the current one. Only the paragraphs between the endpoints count. */
function breakIds(doc: ScreenplayDoc, from: number, to: number): string[] {
  const first = doc.positionAt(from + 1), last = doc.positionAt(to);
  const line = first && doc.linePosition(first.paragraphId);
  if (!first || !last || !line) return fragment(doc.paragraphs(), from, to).paragraphs.map(p => p.id);
  const start = doc.indexOf(first.paragraphId) + (line.start <= from ? 1 : 0);
  return doc.paragraphs().slice(start, doc.indexOf(last.paragraphId) + 1).map(p => p.id);
}

function locate(doc: ScreenplayDoc, e: Edit): Range | undefined {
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
    if (!placeholders(e, fragment(doc.paragraphs(), from, to))) return;
  } else if (to - from !== e.added.length || doc.bodySlice(from, to) !== e.added) return;
  // A split or a join can take the gap into another paragraph, still between the very same letters. When only what
  // follows is still there and the line is elsewhere, it was moved away with these words in it, or else deleted later.
  if ((doc.positionAt(from)?.paragraphId ?? "") !== e.paragraphId && character(e.left ?? e.start) && !attached(doc, e.left ?? e.start) &&
    (!e.added && character(e.end) && !attached(doc, e.end) || e.removed.runs.length && (doc.has(e.paragraphId) || !e.added && (doc.bodySlice(to, to + 1) || "\n") === "\n"))) return;
  const actual = e.added.includes("\n") ? breakIds(doc, from, to) : [];
  if (actual.length !== e.breaks.length || actual.some((id, i) => id !== e.breaks[i])) return;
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

// Comparing by rank only when both changes share an anchor can put three
// changes in a cycle. Determine the text order first, then apply ranks to
// the places that belong to the same gap. Other writers can arrive in between.
function sortEdits(list: Change[], spot: Spots, byRange = false): Change[] {
  list.sort((a, b) => {
    if (byRange) {
      const range = (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity) || (a.range?.to ?? Infinity) - (b.range?.to ?? Infinity);
      if (range) return range;
    }
    const order = home(a, spot) - home(b, spot);
    if (order || !byRange) return order;
    return a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  if (!list.some(edit => Number.isFinite(edit.rank))) return list;
  const groups = new Map<string, number[]>();
  for (const [i, edit] of list.entries()) {
    if (!Number.isFinite(edit.rank)) continue;
    const key = byRange ? `${edit.range?.from}:${edit.range?.to}:${edit.start}` : String(edit.start);
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  for (const group of groups.values()) {
    if (group.length === 1) continue;
    const ranked = group.map(i => list[i]!).sort((a, b) => a.rank! - b.rank!);
    group.forEach((i, j) => { list[i] = ranked[j]!; });
  }
  return list;
}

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

const LEFT = "\n" + OMITTED;
/** Whether a locked scene that a change deleted left these paragraphs in its place. */
const placeholders = (edit: Edit, { runs, paragraphs }: BodyFragment) => !runs.length && paragraphs.length > 0 && paragraphs.every(p =>
  isOmitted(p) && plainText(p.runs) === OMITTED && edit.removed.paragraphs.some(old =>
    old.type === "sceneHeading" && old.sceneNumber === p.sceneNumber && (old.sceneId ?? old.id) === p.sceneId));

/** Where deleted text goes back when others have written in its gap since. */
function gap(doc: ScreenplayDoc, edit: Edit, list: readonly Change[], body: string, spot: Spots): Range | undefined {
  const from = position(doc, edit.start), end = position(doc, edit.end), { runs, paragraphs } = edit.removed;
  if (from === undefined || end === undefined || paragraphs.some(p => doc.has(p.id))) return;
  if (!runs.length && from < end && (body + "\n").indexOf("\n", from) === end) return { from: end, to: end };
  const others = list.filter(c => c.added && c.range && from <= c.range.from && c.range.to <= end);
  if (from >= end) return;
  // A locked scene left its placeholder there too. It shows where the scene was, and goes again with the rejection.
  const isPlaceholder = (at: number) => body.startsWith(LEFT, at) && placeholders(edit, fragment(doc.paragraphs(), at, at + LEFT.length));
  const left = [from, ...others.map(c => c.range!.to)].find(isPlaceholder);
  let at = left ?? from;
  if (left === undefined) for (const other of others) if (home(other, spot) <= home(edit, spot)) at = other.range!.to; else break;
  let to = at;
  while (isPlaceholder(to)) to += LEFT.length;
  if (others.reduce((length, c) => length + c.added.length, to - at) !== end - from) return;
  // Both ends of what goes back would join other lines than they came from.
  if (paragraphs.length && (runs.length && body.slice(from, at).includes("\n") || end < body.length && body[end] !== "\n" && body.slice(to, end).includes("\n"))) return;
  return { from: at, to };
}

// A gap needs both neighbours in the line. Insertions point inward, so a
// new paragraph can include its own break and the last letter of its text.
const offsets = new WeakMap<Edit, { key: object; offset: number }>();
function localRange(doc: ScreenplayDoc, edit: Edit): Range | undefined {
  const [addedLine] = edit.breaks;
  if (addedLine && (edit.breaks.length !== 1 || edit.removed.runs.length)) return;
  const line = doc.linePosition(addedLine ?? edit.paragraphId);
  if (!line) return;
  const saved = offsets.get(edit);
  if (saved?.key === line.key) {
    const from = line.start + saved.offset;
    return { from, to: from + edit.added.length };
  }
  const start = readAnchor(edit.start), end = readAnchor(edit.end);
  if (!start || !end) return;
  const from = liveIndex(doc, start), to = liveIndex(doc, end);
  if (from === undefined || to === undefined || to > line.end || to - from !== edit.added.length) return;
  if (addedLine ? from !== line.start - 1 : from < line.start) return;
  if (!edit.added && (from === line.start || to === line.end)) return;
  if (doc.bodySlice(from, to) !== edit.added) return;
  offsets.set(edit, { key: line.key, offset: from - line.start });
  return { from, to };
}

/** Undo and moves can restore a cut. While ordinary typing continues,
 * none of the old move or restoration records can gain live text.
 * A new record or a change from another writer discards this lookup. */
function restoredFraction(doc: ScreenplayDoc, checkMoves = true) {
  let restored: ReturnType<typeof deleteSetOf> | undefined, moved: typeof restored;
  /** What a move took along and has in its copy. Yjs's own links lead there only for writers who got the changes in one order. */
  const inCopies = (source: Source) => cutParts(moved, source).flatMap(([client, clock, length]) =>
    Array.from({ length }, (_, i): Source => [client, clock + i, 1])).filter(([client, clock]) => {
      const { item } = currentAnchor(doc, new Y.RelativePosition(null, "body", Y.createID(client, clock), -1));
      return !!item && !!follow(doc, [[item.client, item.clock, 1]])[0]?.live;
    });
  return (source: Source) => {
    const [client, from, length] = source;
    // After a partial rejection, thousands of restored passages can sit
    // beside thousands of pending cuts. Locate overlaps by client and clock.
    if (checkMoves && !restored) {
      const earlier = recordedMoves(doc).flatMap(({ chars, copy }) => copy ? [] : chars);
      const returned = traces(doc).flatMap(([, { from, to, why }]) => why === HOME ? pair(from, to) : []);
      restored = deleteSetOf([...earlier, ...returned.flatMap(([old, now]) =>
        follow(doc, [now]).flatMap(({ from, live }) => live ? [partOf(old, now, from)] : []))]);
      moved = deleteSetOf(recordedMoves(doc, true).flatMap(({ chars, copy }) => copy ? chars : []));
    }
    const near = [...cutParts(restored, source), ...inCopies(source)];
    // Most cuts still point into a single deleted string in its original location.
    if (!near.length && from >= 0 && length > 0 && from + length <= Y.getState(doc.ydoc.store, client)) {
      const item = Y.getItem(doc.ydoc.store, Y.createID(client, from));
      if (item.deleted && !item.redone && from + length <= item.id.clock + item.length) return 0;
    }
    const live = follow(doc, [source]).flatMap(part => part.live ? [part.from] : []);
    return joinSpans([...near, ...live]).reduce((sum, [, , n]) => sum + n, 0) / length;
  };
}

/** Pending edits of the text, in the order of the script. */
export function edits(doc: ScreenplayDoc, writer?: { sessionId: string; author: string }): Change[] {
  return collectEdits(doc, { writer }).list;
}

function collectEdits(doc: ScreenplayDoc, { writer, displayFor, tied }: {
  writer?: { sessionId: string; author: string };
  displayFor?: string;
  tied?: Set<Change>;
} = {}) {
  const list: Change[] = [], located: Located[] = [], spot = spots(doc);
  let body: string | undefined;
  const meta = doc.meta;
  // Moved anchors are rare. Collect their IDs once instead of constructing
  // and looking up two metadata keys per proposal on every keystroke.
  const relocated = new Set<string>();
  let hasMoves = false, skipped = false, checkMoves = false;
  meta.forEach((value, key) => {
    if (key.startsWith(MOVE_KNOWLEDGE_PREFIX) ||
      key.startsWith(TRACE) && (value as { why?: number } | null)?.why === HOME) checkMoves = true;
    else if (key.startsWith(MOVE)) hasMoves = true;
    else if (key.startsWith(MOVED)) relocated.add(key.slice(MOVED.length));
    else if (key.startsWith(PLACED)) relocated.add(key.slice(PLACED.length));
  });
  // A one-off read can rule out both kinds of move during the pass above.
  // A writer can keep the lookup for later edits, so check lazily as usual.
  const back = restoredFraction(doc, checkMoves || !!writer);
  meta.forEach((value, key) => {
    if (!key.startsWith(CHANGE)) return;
    const entry = value as Edit | null;
    if (writer && (entry?.sessionId !== writer.sessionId || entry.author !== writer.author || entry.swapId)) {
      skipped = true;
      return;
    }
    // Only records created by this window can take the shortcut. Recheck
    // restored sources and moved anchors, even if the line didn't change.
    if (entry && localProposals.has(entry) && key.slice(CHANGE.length) === entry.id && !entry.swapId &&
      !entry.removed.paragraphs.length &&
      !relocated.has(entry.id) && !entry.sources?.some(back)) {
      const range = localRange(doc, entry);
      if (range) {
        const current = writer ? entry : readEdit(key, value);
        if (current) located.push({ ...current, inside: undefined, range });
        return;
      }
    }
    const edit = readEdit(key, value);
    if (!edit) return;
    if (edit.sources && !edit.ordered) edit.sources = pieces(doc, edit.sources).sort((a, b) => (spot(Y.createID(a[0], a[1])) ?? 0) - (spot(Y.createID(b[0], b[1])) ?? 0));
    if (relocated.has(edit.id)) {
      const latest = doc.meta.get(MOVED + edit.id) as Anchors | undefined, placed = doc.meta.get(PLACED + edit.id) as Anchors | undefined;
      if (placed?.of === edit.revision && typeof placed.revision === "string") edit.revision = placed.revision;
      for (const moved of [placed, latest, ...(Array.isArray(latest?.older) ? latest.older : [])]) if (moved?.revision === edit.revision && bytes(moved.start) && bytes(moved.end)) {
        edit.start = moved.start;
        edit.end = moved.end;
        if (bytes(moved.left) && bytes(moved.right)) [edit.left, edit.right] = [moved.left, moved.right];
        if (Number.isFinite(moved.rank)) edit.rank = moved.rank;
      }
    }
    list.push(edit);
  });
  // An already located insertion can still be the copy made by an older move.
  const unresolved = list.length;
  for (const edit of located) list.push(edit);
  for (let i = 0; i < unresolved; i++) {
    const edit = list[i]!;
    // The released version stores a move as this deletion and a copy of the lines, which goes first: all that was deleted there finds one gap.
    const lines = edit.removed.paragraphs.map(p => p.id), copies = !lines.length ? [] : list.filter(c =>
      c !== edit && c.sessionId === edit.sessionId && c.time >= edit.time && c.breaks.some(id => lines.includes(id)));
    edit.inside = copies.sort((a, b) => a.time - b.time)[0]?.id;
    if (edit.sources && !edit.inside && (!lines.length || lines.some(id => doc.has(id)))) {
      let restored = false, missing = false;
      for (const source of edit.sources) {
        const portion = back(source);
        if (portion) restored = true;
        if (portion < 1) missing = true;
      }
      if (restored && missing) edit.conflict = true;
      else if (restored) {
        delete edit.sources;
        if (edit.added) edit.removed = { runs: [], paragraphs: [] };
        else edit.kept = true;
      }
    }
    if (tied && !edit.kept && !edit.conflict && !edit.breaks.length && !edit.removed.paragraphs.length) {
      const prior = tiedLine(doc, edit, displayFor !== undefined);
      if (prior) {
        edit.range = prior;
        tied.add(edit);
        continue;
      }
    }
    // On opening a review, verify both live endpoints and the text once.
    // Fall back if either anchor moved or the edit spans a break.
    const remember = displayFor !== undefined && edit.sessionId !== displayFor && !edit.kept && !edit.conflict &&
      !edit.breaks.length && !edit.removed.paragraphs.length && !edit.added.includes("\n");
    const range = remember ? localRange(doc, edit) : undefined;
    edit.range = edit.kept ? undefined : range ?? locate(doc, edit);
  }
  // A deletion at the start of another edit precedes it. Rejecting the edits walks this order backwards.
  const sort = () => sortEdits(list, spot, true);
  sort();
  if (writer) {
    // Only verified local ranges can follow the next edit. A moved
    // anchor or restored text can change which words a proposal covers.
    const disjoint = !hasMoves && !unresolved && list.every((edit, i) => !i || list[i - 1]!.range!.to <= edit.range!.from);
    return { list, disjoint, back, complete: disjoint && !skipped };
  }
  let furthest = -1;
  for (const [i, edit] of list.entries()) {
    // A live gap can only belong to a range touching it. The list starts
    // with located edits in order, followed by the ones we still need to place.
    const at = edit.range?.from;
    const separate = at !== undefined && at > furthest && at < (list[i + 1]?.range?.from ?? Infinity);
    if (edit.range) furthest = Math.max(furthest, edit.range.to);
    if (edit.kept || edit.inside) continue;
    if (!edit.range && !edit.added && !edit.conflict) edit.range = gap(doc, edit, list, body ??= doc.body.toString(), spot);
    const { range } = edit, dead = !tied?.has(edit) && !attached(doc, edit.start);
    if (!dead && (edit.added || separate)) continue;
    edit.inside = list.find(other => {
      if (other === edit || !other.sources?.length || !dead && !(range && other.range && other.range.from <= range.from && range.from <= other.range.to)) return false;
      const [from, to] = within(doc, other, edit, spot);
      return from !== undefined && (to !== undefined || (edit.added ? !attached(doc, edit.end) : !range && !!edit.removed.runs.length && fragmentText(other.removed) !== "\n"));
    })?.id;
  }
  for (const edit of list) if (edit.inside) delete edit.range;
  return { list: sort(), disjoint: false, back, complete: false };
}

/** Everything to review, in the order of the script. */
export function changes(doc: ScreenplayDoc, label?: (p: Paragraph) => string): Change[] {
  return withScenes(doc, edits(doc), label);
}

function withScenes(doc: ScreenplayDoc, pending: Change[], label?: (p: Paragraph) => string): Change[] {
  const top = (id: string) => doc.has(id) ? doc.range(id).start : 0;
  const list = pending.map(c => c.kept ? { ...c, range: { from: top(c.paragraphId), to: top(c.paragraphId) } } : c);
  return [...list, ...movedScenes(doc, list, label)].sort((a, b) => (a.range?.from ?? Infinity) - (b.range?.from ?? Infinity));
}

/** The place of a change, also when the text after a deletion has moved away: the gap is still behind the text before it. */
function placeOf(doc: ScreenplayDoc, edit: Change): Range | undefined {
  if (edit.range || edit.added || edit.inside || edit.kept || edit.conflict) return edit.range;
  const at = position(doc, edit.start);
  if (at !== undefined && (!character(edit.start) || attached(doc, edit.start) && doc.positionAt(at)?.paragraphId === edit.paragraphId)) return { from: at, to: at };
}

const isTied = (edit: Edit, ends: Partial<Edit>) => Object.entries(ends).every(([name, key]) => {
  const saved = edit[name as keyof Edit];
  return key === saved || bytes(key) && bytes(saved) && sameBytes(key, saved);
});

/** Give a change other anchors. */
export function retie(doc: ScreenplayDoc, edit: Change, ends: Partial<Edit>): void {
  const { start, end, left, right, rank } = { ...edit, ...ends }, of = (doc.meta.get(CHANGE + edit.id) as Edit).revision;
  if (!isTied(edit, ends)) doc.meta.set(PLACED + edit.id, { of, revision: newId(), start, end, left, right, rank });
}

const endsAt = (doc: ScreenplayDoc, edit: Edit, from: number, to: number): Partial<Edit> => ({
  start: anchor(doc, from, edit.added ? 1 : -1, edit.start), end: anchor(doc, to, edit.added ? -1 : 1, edit.end),
  ...(edit.left && edit.right ? { left: anchor(doc, from, -1, edit.left), right: anchor(doc, to, 1, edit.right) } : {}),
});

// Undo can put a neighbouring word back with new character IDs. Only reuse
// anchors that still have the same bytes and the same characters on both sides.
interface TiedLine {
  key: object;
  offset: number;
  added: string;
  start: Anchor;
  end: Anchor;
  left?: Anchor;
  right?: Anchor;
}
const tiedLines = new WeakMap<number[], TiedLine>();

function tiedLine(doc: ScreenplayDoc, edit: Edit, display: boolean): Range | undefined {
  const prior = tiedLines.get(edit.start);
  if (!prior || prior.added !== edit.added || !sameBytes(edit.start, prior.start.bytes) || !sameBytes(edit.end, prior.end.bytes)) return;
  if (edit.left && edit.right && (!prior.left || !prior.right ||
    !sameBytes(edit.left, prior.left.bytes) || !sameBytes(edit.right, prior.right.bytes))) return;
  const line = doc.linePosition(edit.paragraphId);
  if (line?.key !== prior.key) return;
  if (display) offsets.set(edit, prior);
  const from = line.start + prior.offset;
  return { from, to: from + edit.added.length };
}

function rememberTies(doc: ScreenplayDoc, edit: Change, from: number, to: number): void {
  if (edit.breaks.length || edit.removed.paragraphs.length || to - from !== edit.added.length) return;
  const line = doc.linePosition(edit.paragraphId);
  if (!line || from <= line.start || to >= line.end || doc.bodySlice(from, to) !== edit.added) return;
  const start = decoded.get(edit.start), end = decoded.get(edit.end);
  if (!start || !end) return;
  tiedLines.set(edit.start, {
    key: line.key, offset: from - line.start, added: edit.added, start, end,
    left: edit.left && decoded.get(edit.left), right: edit.right && decoded.get(edit.right),
  });
}

/** Check one previously displayed change ahead of Undo. A co-writer or the
 * local writer may have changed the line since the review was drawn. */
export function prepareReviewAnchor(doc: ScreenplayDoc, edit: Change): void {
  const saved = offsets.get(edit);
  if (!saved || tiedLines.has(edit.start)) return;
  const line = doc.linePosition(edit.paragraphId);
  if (line?.key !== saved.key) return;
  const from = line.start + saved.offset, to = from + edit.added.length;
  if (from > line.start && to < line.end && isTied(edit, endsAt(doc, edit, from, to))) rememberTies(doc, edit, from, to);
}

/** Changes whose current anchors or ranks differ from their stored ones. */
function ties(doc: ScreenplayDoc, placed: readonly (Range & { edit: Change })[], tied?: Set<Change>): [Change, Partial<Edit>][] {
  // A restored fragment can invalidate the line index mid-transaction. Rebuild
  // it once before looking up all the remaining proposals' anchors.
  if (placed.length > 1) doc.paragraphs();
  const pairs: [Change, Partial<Edit>][] = [];
  for (const [i, { edit, from, to }] of placed.entries()) {
    const alone = ![placed[i - 1], placed[i + 1]].some(other => other?.from === from && other.to === to);
    // Gaps that now coincide may need fresh ranks even with identical anchors.
    if (alone && tied?.has(edit)) continue;
    if (alone && !tied) {
      // Restoring a different line can shift this range without moving
      // its anchors. Check the line again after applying the replacement.
      const prior = tiedLine(doc, edit, false);
      if (prior && prior.from === from && prior.to === to) continue;
    }
    const ends = endsAt(doc, edit, from, to);
    if (!alone) ends.rank = i;
    if (!isTied(edit, ends)) pairs.push([edit, ends]);
    else if (tied) rememberTies(doc, edit, from, to);
  }
  return pairs;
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
    const { assoc } = readAnchor(key)!.at, side = assoc < 0 ? 1 : 0, at = follow(position(doc, key)! - side);
    return () => [name, anchor(doc, at() + side, assoc)];
  });
  return () => Object.fromEntries(ends.map(end => end()));
}

// Yjs restores words with new character IDs. Only the replica doing Undo knows their old IDs. Publish
// those positions separately so a save or sync keeps them, without overwriting the entry Redo depends on.
function reanchor(doc: ScreenplayDoc, tx: Y.Transaction): void {
  const tied = new Set<Change>();
  const { list } = collectEdits(doc, { tied });
  const placed = list.flatMap(edit => {
    const range = placeOf(doc, edit);
    return range ? [{ edit, ...range }] : [];
  });
  const updates = ties(doc, placed, tied);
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
  const spot = spots(source), list = sortEdits(edits(source), spot);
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
function splices(doc: ScreenplayDoc, event: Y.YTextEvent): Splice[] {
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
  if (!cuts.length) return list;
  // The last retained character before the first splice still precedes every deletion.
  // Another transaction in the queue may already have moved it.
  const prior = list[0]!.at - 1;
  const start = prior >= 0 && doc.ydoc._transactionCleanups.length === 1 ? doc.bodyCursor(prior).item : event.target._start;
  let index = 0, count = 0;
  for (let item = start; item && index < cuts.length; item = item.right) {
    if (!item.deleted || !item.countable || !event.deletes(item) || event.adds(item)) continue;
    const cut = cuts[index]!;
    cut.sources.push([item.id.client, item.id.clock, item.length]);
    count += item.length;
    if (count === cut.to - cut.from) { index++; count = 0; }
  }
  return list;
}

interface WriterEdits {
  author: string;
  own: Located[];
  back: (source: Source) => number;
  complete: boolean;
}
interface Before extends WriterEdits { paragraphs: readonly Paragraph[]; disjoint: boolean; earlier?: Change[] }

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

// Disjoint proposals are ordered by both ends. Include ones that just
// touch the edit since typing can continue them.
function firstTouching(list: Located[], at: number): number {
  let from = 0, to = list.length;
  while (from < to) {
    const mid = (from + to) >>> 1;
    if (list[mid]!.range.to < at) from = mid + 1;
    else to = mid;
  }
  return from;
}

/** This writer's earlier changes that an edit continues or corrects. */
function continued(before: Before, edit: Splice, time: number): Located[] {
  let candidates = before.own;
  if (before.disjoint) {
    const from = firstTouching(candidates, edit.from);
    let to = from;
    while (to < candidates.length && candidates[to]!.range.from <= edit.to) to++;
    candidates = candidates.slice(from, to);
  }
  return candidates.filter(c => {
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

/** The settings of a line that an edit changed: its type, scene number and so on. */
function settings([was, now]: TakenLine): (keyof Paragraph)[] {
  const fields = new Set([...Object.keys(was), ...Object.keys(now)] as (keyof Paragraph)[]);
  fields.delete("runs");
  return [...fields].filter(field => JSON.stringify(was[field]) !== JSON.stringify(now[field]));
}

/** The line an edit wrote on, without its text, when the edit gave it another type, scene number or other setting. */
function takenLine(doc: ScreenplayDoc, before: Before, edit: Splice): TakenLine[] {
  const id = edit.added ? doc.positionAt(edit.at)?.paragraphId : undefined, was = before.paragraphs.find(p => p.id === id);
  const now = was && doc.paragraphs().find(p => p.id === id);
  if (!was || !now) return [];
  const line: TakenLine = [{ ...was, runs: [] }, { ...now, runs: [] }];
  return settings(line).length ? [line] : [];
}

/** With locked numbers, the app numbers a pasted heading right after the edit. Count that number as the edit's own. */
function noteNumbers({ doc, id }: DocumentSession): void {
  if (!sceneNumbersLocked(doc)) return;
  const noted: Edit[] = [];
  doc.meta.forEach((value, key) => {
    if (!key.startsWith(CHANGE)) return;
    const edit = value as Edit;
    if (!localProposals.has(edit) || edit.sessionId !== id || !edit.lines) return;
    const lines = edit.lines.map((line): TakenLine => {
      const [was, now] = line;
      const sceneNumber = now.type === "sceneHeading" && now.sceneNumber === undefined && doc.has(now.id) ? doc.paragraph(now.id).sceneNumber : undefined;
      return sceneNumber === undefined ? line : [was, { ...now, sceneNumber }];
    });
    if (lines.some((line, i) => line !== edit.lines![i])) noted.push({ ...edit, lines });
  });
  for (const edit of noted) {
    localProposals.add(edit);
    doc.meta.set(CHANGE + edit.id, edit);
  }
}

/** One entry for each line that earlier and later edits took over. What each setting was first goes back on a rejection. */
function joinLines(list: TakenLine[]): TakenLine[] {
  const lines = new Map<string, TakenLine>();
  for (const line of list) {
    const first = lines.get(line[0].id);
    if (!first) lines.set(line[0].id, line);
    else {
      const [was, now] = line, before = settings(first), later = settings(line);
      const pick = (from: Paragraph, fields: (keyof Paragraph)[]) => Object.fromEntries(fields.map(field => [field, from[field]]));
      // A line that was no heading at first got its scene number since.
      if (first[0].type !== "sceneHeading") before.push("sceneNumber");
      lines.set(was.id, [{ ...first[0], ...pick(was, later.filter(field => !before.includes(field))) }, { ...first[1], ...pick(now, later) }]);
    }
  }
  return [...lines.values()];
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
 * line, Replace All) updates that proposal, so those places are taken together. Typing over whole lines is two places:
 * the lines that go, and the new text after the break of the line that stays.
 */
function steps(before: Before, edits: readonly Splice[], time: number, doc: ScreenplayDoc): Step[] {
  const groups: { edit: Splice; parts: Splice[]; previous: Located[] }[] = [];
  for (const edit of edits) {
    const previous = continued(before, edit, time), last = groups.at(-1);
    if (last && previous.some(c => last.previous.includes(c))) {
      last.edit = { ...last.edit, to: edit.to, added: doc.bodySlice(last.edit.at, edit.at + edit.added.length) };
      last.parts.push(edit);
      last.previous.push(...previous);
    } else groups.push({ edit, parts: [edit], previous });
  }
  return groups.flatMap(({ edit, parts, previous }): Step[] => {
    const merged = previous.length ? combine(before, edit, time) : undefined;
    return merged ? [{ edit, parts, merged }] : parts.map(part => ({ edit: part, parts: [part] }));
  });
}

interface Typing extends WriterEdits {
  earlier?: Change[];
  tx: Y.Transaction;
  length: number;
  record?: { id: string; proposal?: Edit; trace?: string };
  previous?: readonly Paragraph[];
}

function shiftProposals(list: Located[], from: number, shift: number): void {
  if (!shift) return;
  for (let i = from; i < list.length; i++) {
    list[i]!.range.from += shift;
    list[i]!.range.to += shift;
  }
}

function addedBreak(edit: Edit): boolean {
  return edit.added === "\n" && edit.breaks.length === 1 && !edit.removed.runs.length &&
    !edit.removed.paragraphs.length && !edit.sources?.length;
}

// Return can put older additions on the new line. Their paragraph IDs
// no longer locate them, but both anchors still point into their own text.
function additionsFollow(doc: ScreenplayDoc, list: Located[], index: number, end: number, shift: number): boolean {
  for (; index < list.length; index++) {
    const item = list[index]!;
    if (item.range.from >= end) break;
    if (!item.added || item.breaks.length || item.removed.runs.length || item.removed.paragraphs.length || item.sources?.length) return false;
    const start = readAnchor(item.start), last = readAnchor(item.end);
    const from = item.range.from + shift, to = item.range.to + shift;
    if (!start || !last || liveIndex(doc, start) !== from || liveIndex(doc, last) !== to || doc.bodySlice(from, to) !== item.added) return false;
  }
  return true;
}

// Only this tracker owns the list. Replace one proposal, remove it if
// the writer took it back, or insert one in order. The other ranges do
// not intersect the edit and only the ones after it change position.
function advanceProposals(doc: ScreenplayDoc, before: Before, step: Step, patch: Range, proposed?: Edit): boolean {
  const { edit, merged } = step, list = before.own, earlier = merged?.previous[0];
  if (merged && merged.previous.length > 1 || proposed?.removed.paragraphs.length) return false;
  const from = merged?.start ?? edit.at, to = merged?.end ?? edit.at + edit.added.length;
  const shift = edit.added.length - (edit.to - edit.from);
  let index: number;
  if (earlier) {
    index = list.indexOf(earlier);
    if (index < 0) return false;
  } else {
    index = list.length;
    while (index && list[index - 1]!.range.from >= from) index--;
  }
  const next = index + (earlier ? 1 : 0);
  const left = list[index - 1], right = list[next];
  if (left && left.range.to > from || right && right.range.from < to - shift) return false;
  const paragraphs = doc.paragraphs(), lines = paragraphs.length - before.paragraphs.length;
  if (lines) {
    const first = paragraphs[patch.from], last = paragraphs[patch.to + lines - 1];
    if (!first || !last) return false;
    if (left && first.id !== before.paragraphs[patch.from]!.id && left.range.to >= doc.range(first.id).start - 1) return false;
    const end = doc.range(last.id).end - shift;
    if (right && right.range.from < end) {
      const split = lines === 1 && shift === 1 && !earlier && proposed && addedBreak(proposed);
      const join = lines === -1 && shift === -1 && !proposed && earlier && addedBreak(earlier);
      if (!(split || join) || !additionsFollow(doc, list, next, end, shift)) return false;
    }
  }
  if (proposed) {
    let range = localRange(doc, proposed);
    if (!range && proposed.added) {
      // Match the normal read of a replacement that spans a line
      // break, including the saved order of formatting fields.
      proposed = readEdit(CHANGE + proposed.id, proposed);
      if (!proposed) return false;
      range = locate(doc, proposed);
    }
    if (!range || range.from !== from || range.to !== to) return false;
    if (edit.to > edit.from && proposed.sources?.some(before.back)) return false;
    list.splice(index, earlier ? 1 : 0, { ...proposed, range });
    index++;
  } else {
    // With no proposals left, finish() also retires old review metadata.
    if (!earlier || from !== to || list.length === 1) return false;
    list.splice(index, 1);
  }
  shiftProposals(list, index, shift);
  return true;
}

// A co-writer with Track Changes on may send their own proposal with
// the text. Overwriting that map entry deletes one Yjs item. Verify its
// key so no deletion of text or of a local proposal slips through.
function onlyPeerTyping(session: DocumentSession, { tx, own }: Typing): boolean {
  const { doc } = session, { clients } = tx.deleteSet;
  const changed = tx.changed as Map<unknown, Set<string | null>>;
  if (!changed.has(doc.body)) return false;
  if (changed.size === 1) return !clients.size;
  const keys = changed.get(doc.meta);
  if (changed.size !== 2 || keys?.size !== 1) return false;
  const [key] = keys;
  if (!key?.startsWith(CHANGE)) return false;
  const next = doc.meta.get(key) as Edit | undefined;
  if (typeof next?.sessionId !== "string" || next.sessionId === session.id || next.id !== key.slice(CHANGE.length)) return false;
  if (own.some(c => c.id === next.id)) return false;
  if (!clients.size) return true;
  if (clients.size !== 1) return false;
  const [client, cuts] = clients.entries().next().value!;
  if (cuts.length !== 1 || cuts[0]!.len !== 1) return false;
  const old = Y.getItem(doc.ydoc.store, Y.createID(client, cuts[0]!.clock));
  return old.parent === doc.meta && old.parentSub === key;
}

// An insertion on an unrelated line moves every later proposal equally.
// Leave both adjacent breaks and the entire line clear. Anything more
// than one changed line or any text deletion requires a new anchor lookup.
function remoteInsertion(session: DocumentSession, typing: Typing, previous: readonly Paragraph[]): boolean {
  const { doc } = session, { own } = typing, shift = doc.body.length - typing.length;
  const { store } = doc.ydoc;
  if (shift <= 0 || store.pendingDs || store.pendingStructs || !onlyPeerTyping(session, typing)) return false;
  const patch = doc.patchedRange(previous, doc.paragraphs());
  if (!patch || patch.to !== patch.from + 1) return false;
  const line = doc.linePosition(previous[patch.from]!.id);
  if (!line) return false;
  const index = firstTouching(own, line.start - 1);
  if (index < own.length && own[index]!.range.from <= line.end - shift + 1) return false;
  shiftProposals(own, index, shift);
  return true;
}

// Inspect deleted items in the body observer, before Yjs can collect or merge them.
const FORMATTING = Symbol("track-changes-formatting");

// Wait for the exact review record and any styling that follows it.
// Other writes, including an observer replacing text with the same
// number of characters, invalidate the positions.
function canReuse(session: DocumentSession, typing: Typing, transactions: Y.Transaction[]): boolean {
  const { doc } = session, [first, ...rest] = transactions;
  if (first !== typing.tx) return false;
  if (typing.previous) {
    // Receiving the same update twice or clearing Undo can run an empty transaction.
    return !rest.length && (!first.changed.size || !first.local && remoteInsertion(session, typing, typing.previous));
  }
  if (doc.body.length !== typing.length) return false;
  if (typing.record) {
    const record = rest.shift();
    if (!record || !session.isFollowUp(record)) return false;
    const changed = record.changed as Map<unknown, Set<string | null>>;
    const { id, proposal, trace } = typing.record, key = CHANGE + id;
    const keys = changed.get(doc.meta);
    if (changed.size !== 1 || !keys?.has(key) || doc.meta.get(key) !== proposal) return false;
    if (trace ? keys.size !== 2 || !keys.has(trace) : keys.size !== 1) return false;
  }
  return rest.every(tx => !tx.changed.size || tx.meta.has(FORMATTING));
}

const reviewing = new WeakSet<DocumentSession>();
const localProposals = new WeakSet<Edit>();
interface Review { writer?: WriterEdits; earlier?: Change[] }
const pendingReview = new WeakMap<DocumentSession, Review>();
const checkedEdits = new WeakMap<Located, Edit>();

// A reopened file has a new session ID. Keep other sessions’ proposals out
// of the writer’s merge list, even when both sessions use the same name.
function readReview(session: DocumentSession, review: Review): Change[] {
  const { doc } = session, { writer } = review;
  review.earlier = undefined;
  if (!tracking(doc)) return changes(doc);
  const items = withScenes(doc, collectEdits(doc, { displayFor: session.id, tied: new Set() }).list);
  if (!items.length) return items;
  if (!writer && items.some(e => e.sessionId === session.id)) return items;
  const earlier: Change[] = [];
  let own = 0;
  for (const edit of items) {
    if (edit.move || edit.inside || edit.swapId || edit.conflict || edit.kept || edit.within ||
      edit.breaks.length || edit.removed.paragraphs.length) return items;
    if (edit.sessionId === session.id) {
      if (!edit.range || !writer || edit.author !== writer.author || writer.own[own++]?.id !== edit.id) return items;
      continue;
    }
    // An older file can need its sources sorted again. An unknown source
    // can become live on a later keystroke.
    if (edit.sources && (!edit.ordered || edit.sources.some(([client, from, n]) =>
      from < 0 || n <= 0 || from + n > Y.getState(doc.ydoc.store, client)))) return items;
    const saved = offsets.get(edit);
    if (!saved && (edit.range || !edit.added || !attached(doc, edit.start))) return items;
    const copy = { ...edit };
    if (saved) offsets.set(copy, saved);
    earlier.push(copy);
  }
  if (!writer || own === writer.own.length) review.earlier = earlier;
  return items;
}

/** Reuse verified positions for display only. Decisions always check the
 * document again. A drawn review must not shift under the next keystroke. */
export function displayChanges(session: DocumentSession): Change[] {
  const review = pendingReview.get(session);
  if (!review) return changes(session.doc);
  const { writer, earlier } = review;
  if (!writer || !writer.complete && !earlier) return readReview(session, review);
  const items: Located[] = [];
  let split = false;
  for (const edit of writer.own) {
    if (edit.breaks.length) {
      // A lone Return ends at the next line’s start. Check more complex breaks in the full review.
      if (!addedBreak(edit) || session.doc.linePosition(edit.breaks[0]!)?.start !== edit.range.to) return changes(session.doc);
      split = true;
    }
    let clean = checkedEdits.get(edit);
    if (!clean) {
      clean = readEdit(CHANGE + edit.id, edit);
      if (!clean) return changes(session.doc);
      checkedEdits.set(edit, clean);
    }
    items.push({ ...clean, inside: undefined, range: { ...edit.range } });
  }
  const unplaced: Change[] = [];
  if (earlier?.length) {
    for (const edit of earlier) {
      // Return can put a saved suggestion on a different line. Its old paragraph ID
      // no longer locates it, but the anchors and the exact text must still agree.
      const range = localRange(session.doc, edit) ?? (split ? locate(session.doc, edit) : undefined);
      if (range) items.push({ ...edit, range });
      else {
        // Another writer's addition can still be attached but have new words
        // inside it. It stays in the panel without an underline until it fits again.
        if (!edit.added || !attached(session.doc, edit.start) || !split && locate(session.doc, edit)) return readReview(session, review);
        unplaced.push({ ...edit, range: undefined });
      }
    }
    items.sort((a, b) => a.range.from - b.range.from);
  }
  // Adjacent additions have a fixed order. A cut at their shared boundary
  // can belong to either change and needs the full anchor check.
  for (let i = 1; i < items.length; i++) {
    const last = items[i - 1]!, edit = items[i]!;
    if (last.range.to > edit.range.from || last.range.to === edit.range.from && (!last.added || !edit.added)) return changes(session.doc);
  }
  return unplaced.length ? [...items, ...sortEdits(unplaced, spots(session.doc), true)] : items;
}

/** Follow only this window's writing. Remote edits, production bookkeeping, review decisions and Undo
 * already carry their own metadata. The paragraphs in a snapshot stay immutable through the edit. */
export function watchChanges(session: DocumentSession, name: () => string): () => void {
  const doc = session.doc;
  const snapshots = new WeakMap<Y.Transaction, Before>();
  let recording = false;
  let pending: Typing | undefined;
  let split: string | undefined;
  pendingReview.set(session, {});
  const settle = (_: Y.Doc, transactions: Y.Transaction[]) => {
    const run = pending, previousSplit = split;
    pending = undefined;
    split = undefined;
    if (run && canReuse(session, run, transactions)) {
      // A remote insertion can also introduce the other writer’s proposal.
      const complete = run.complete && (run.tx.local || run.tx.changed.size <= 1);
      // A deletion can restore an old proposal. The exception is Backspace
      // withdrawing the very break we just inserted, with no intervening edits.
      const inserted = run.tx.local && !run.tx.deleteSet.clients.size ? run.record?.proposal : undefined;
      if (inserted && addedBreak(inserted)) split = inserted.id;
      const joined = run.record && run.record.id === previousSplit && !run.record.proposal;
      const earlier = !run.tx.changed.size || inserted || joined ? run.earlier : undefined;
      const writer = { author: run.author, own: run.own, back: run.tx.local ? run.back : restoredFraction(doc), complete };
      pendingReview.set(session, { writer, earlier });
    } else pendingReview.set(session, {});
  };
  const beforeEdit = (tx: Y.Transaction) => {
    const { writer: last, earlier } = pendingReview.get(session) ?? {};
    pendingReview.delete(session);
    // Another observer can start a new transaction before settle runs.
    const previous = last?.own.length ? doc.paragraphs() : undefined;
    if (doc.ydoc._transactionCleanups.length === 1) {
      pending = last && previous ? { ...last, tx, previous, earlier, length: doc.body.length } : undefined;
    }
    if (tx.origin !== LOCAL_ORIGIN || recording || session.isFollowUp(tx) || !tracking(doc) || reviewing.has(session)) return;
    const author = name().trim() || "Writer";
    const paragraphs = previous ?? doc.paragraphs();
    if (last?.author === author) {
      snapshots.set(tx, { ...last, paragraphs, earlier, disjoint: true });
    } else {
      const { list, disjoint, back, complete } = collectEdits(doc, { writer: { sessionId: session.id, author } });
      snapshots.set(tx, {
        author, paragraphs, back, own: list.filter((c): c is Located => !!c.range), disjoint, complete,
        earlier: last ? undefined : earlier,
      });
    }
  };
  const observe = (event: Y.YTextEvent, tx: Y.Transaction) => {
    const before = snapshots.get(tx);
    if (tx.origin === session.undo || recording || !tx.local || reviewing.has(session) || session.isWholeDraft(tx) || session.isFollowingMoves) return;
    const followUp = session.isFollowUp(tx);
    // A revision mark cannot withdraw a moved scene or add text to review.
    if (followUp && onlyFormatsBody(tx, doc.body)) {
      tx.meta.set(FORMATTING, true);
      noteNumbers(session);
      return;
    }
    if (!before || followUp) {
      if (followUp) noteNumbers(session);
      if (isPending(doc)) session.followEdit(() => {
        if (addsBodyItem(doc, tx, item => item.countable)) {
          for (const { at, added } of splices(doc, event)) if (added) traceNew(doc, textAt(doc, at, added.length), session.id);
        }
        finish(doc);
      });
      return;
    }
    const edits = splices(doc, event);
    const swapId = tx.meta.get(SWAPPED_ALTERNATIVE);
    const patch = before.disjoint && !swapId && edits.length <= 1 && tx.changed.size === 1 &&
      doc.ydoc._transactionCleanups.length === 1 && doc.changedRange(before.paragraphs, doc.paragraphs());
    const remember = (record?: Typing["record"]) => {
      const { back, own, author, complete, earlier } = before;
      pending = { tx, record, back, own, author, length: doc.body.length, complete, earlier };
    };
    if (!edits.length) {
      if (patch && !addsBodyItem(doc, tx, item => item.countable)) remember();
      return;
    }
    const time = Date.now();
    recording = true;
    try { session.followEdit(() => {
      const list = swapId ? edits.map((edit): Step => ({ edit, parts: [edit] })) : steps(before, edits, time, doc);
      for (const step of list) {
        const { edit, parts, merged } = step;
        const start = merged?.start ?? edit.at, end = merged?.end ?? edit.at + edit.added.length;
        const added = doc.bodySlice(start, end);
        const deleted = fragment(before.paragraphs, edit.from, edit.to);
        const removed = merged?.removed ?? deleted;
        const removedText = fragmentText(removed);
        const sources = originalSources(parts, merged?.previous);
        const written = joinTyped(doc, [...merged?.previous.flatMap(c => c.written ?? []) ?? [], ...textAt(doc, start, added.length)]);
        const breaks = added.includes("\n") ? breakIds(doc, start, end) : [];
        const id = merged?.previous[0]?.id ?? newId();
        for (const old of merged?.previous ?? []) if (old.id !== id) forget(doc, old.id);
        if (removedText === added && !breaks.length && !removed.paragraphs.length) {
          const trace = !added ? traceNew(doc, written, session.id, GONE) : undefined;
          doc.meta.delete(CHANGE + id);
          if (patch && advanceProposals(doc, before, step, patch)) return remember({ id, trace });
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
        const lines = joinLines([...(merged?.previous ?? []).toSorted((a, b) => a.time - b.time).flatMap(c => c.lines ?? []), ...parts.flatMap(part => takenLine(doc, before, part))]);
        if (lines.length) proposed.lines = lines;
        if (removed.runs.length) {
          const host = before.paragraphs.find(p => p.id === proposed.paragraphId);
          if (host && !NON_PRINTING.has(host.type) && !host.boneyard && !isOmitted(host) &&
              !merged?.previous.some(old => old.removed.runs.length && !old.removedFromPrint))
            proposed.removedFromPrint = true;
        }
        localProposals.add(proposed);
        doc.meta.set(CHANGE + id, proposed);
        if (patch && advanceProposals(doc, before, step, patch, proposed)) return remember({ id, proposal: proposed });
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
  doc.ydoc.on("afterAllTransactions", settle);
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
    pendingReview.delete(session);
    session.moveFollowers.delete(afterMove);
    doc.ydoc.off("afterTransaction", afterUndo);
    doc.moveListeners.delete(beforeMove);
    doc.ydoc.off("beforeTransaction", beforeEdit);
    doc.ydoc.off("afterAllTransactions", settle);
    doc.body.unobserve(observe);
  };
}

// Compare original character IDs, even when two proposals now occupy
// different lines. Separate cuts need no pairwise checks during Reject All.
function separateSources(current: Map<string, Change>): boolean {
  const spans: Source[] = [];
  for (const edit of current.values()) for (const span of edit.sources ?? []) {
    if (span[2] <= 0 || !Number.isSafeInteger(span[1] + span[2])) return false;
    spans.push(span);
  }
  spans.sort(([a, i], [b, j]) => a - b || i - j);
  for (let i = 1; i < spans.length; i++) {
    const [client, start, length] = spans[i - 1]!, next = spans[i]!;
    if (client === next[0] && start + length > next[1]) return false;
  }
  return true;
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
    if (restoreElsewhere) {
      item.removed = { runs: [], paragraphs: [] };
      delete item.lines;
    }
  }
  return updates;
}

/**
 * Put the original text of these edits back. What was changed inside a deletion can only follow once that is back.
 * Returns which characters came back as which.
 */
function restore(doc: ScreenplayDoc, chosen: readonly Change[], list: Change[], closingReview = false): ReturnType<typeof pair> {
  const left = new Map(chosen.map(c => [c.id, c.removed])), restored: ReturnType<typeof pair> = [];
  if (chosen.some(c => !c.range && !c.inside)) throw new Error(CHANGED);
  while (left.size) {
    const spot = spots(doc), ready = list.filter((c): c is Located => !!c.range && left.has(c.id));
    const outer = new Set(list.map(c => c.inside));
    const copies = ready.filter(c => !c.sources?.length && outer.has(c.id)), now = copies.length ? copies : ready;
    const restoring = new Set(now);
    if (!now.length) throw new Error(CHANGED);
    const placed: (Range & { edit: Change })[] = [], starts = new Map<string, number>();
    let shift = 0;
    for (const edit of list) if (edit.range) {
      const from = edit.range.from + shift, removed = left.get(edit.id);
      if (removed && restoring.has(edit as Located)) {
        starts.set(edit.id, from);
        shift += fragmentText(removed).length - (edit.range.to - edit.range.from);
      } else placed.push({ edit, from, to: edit.range.to + shift });
    }
    // What ends in text that goes back now goes on its new characters.
    const hidden = sortEdits(list.filter(c => !c.range), spot).flatMap((edit, rank) => now.flatMap(cut => {
      const [from, to] = within(doc, cut, edit, spot), end = edit.added || from !== fragmentText(cut.removed).length ? undefined : from;
      return from === undefined && to === undefined ? [] : [{ edit, rank, start: starts.get(cut.id)!, from, to: to ?? end }];
    }));
    // Adjacent additions leave one empty gap, even when the writer pressed
    // Return many times. Never span intervening text or reorder overlaps.
    const additions = now.length > 1 && now.every(({ range, swapId, id }, i) => {
      const removed = left.get(id)!;
      return !swapId && !removed.runs.length && !removed.paragraphs.length && range.from < range.to &&
        (!i || now[i - 1]!.range.to <= range.from);
    });
    const together = additions || now.length > 1 && now.every(({ range, swapId, breaks, id }, i) =>
      !swapId && !breaks.length && !left.get(id)!.paragraphs.length && (!i || now[i - 1]!.range.to < range.from));
    if (together) {
      const parts: (Range & { fragment: BodyFragment })[] = [];
      for (const { id, range } of now) {
        forget(doc, id);
        const last = parts.at(-1);
        if (additions && last?.to === range.from) last.to = range.to;
        else parts.push({ ...range, fragment: left.get(id)! });
      }
      doc.replaceFragments(parts);
    }
    const keepTrace = !closingReview || !together || isPending(doc);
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
        forget(doc, item.id);
      } else if (!together) {
        // Include the old record's deletion in the line patch. The writes
        // that follow it only record where the restored characters went.
        forget(doc, item.id);
        doc.replaceFragment(item.range.from, item.range.to, removed);
      }
      if (fragmentText(removed)) {
        const at = together ? starts.get(item.id)! : item.range.from;
        // When the review ends, finish() would immediately delete this trace.
        if (keepTrace) trace(doc, item.sources ?? [], at, HOME);
        restored.push(...pair(item.sources ?? [], textAt(doc, at, fragmentText(removed).length)));
      }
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
    if (left.size) list = edits(doc);
  }
  return restored;
}

type Choice = Pick<Change, "id" | "revision" | "move">;

function review(doc: ScreenplayDoc, selected: readonly Choice[], decision: "accept" | "reject"): void {
  const { list } = collectEdits(doc, { tied: new Set() });
  const current = new Map(list.map(c => [c.id, c])), pending = moves(doc);
  for (const { id, revision, move } of selected) {
    if ((move ? pending.find(m => m.id === id) : current.get(id))?.revision !== revision) throw new Error("The change was updated. Review it again.");
  }
  // A shared cut may have its replacement cleared for this decision.
  // Keep the original list for locating text until the first change to it.
  const chosen = selected.filter(c => !c.move).map(c => {
    const edit = current.get(c.id)!;
    return decision === "reject" ? { ...edit } : edit;
  });
  const earlier = new Set(current.keys());
  if (decision === "accept") {
    // What was changed in text that is now gone for good went with it. A line that the released version moved is still
    // in the script, or in a later cut.
    const all = [...current.values()], takes = (cut: Change, line: string) => cut.removed.paragraphs.some(p => p.id === line);
    const inside = new Map<string, Change[]>();
    for (const change of all) if (change.inside !== undefined) {
      const children = inside.get(change.inside) ?? [];
      children.push(change);
      inside.set(change.inside, children);
    }
    const accepted = new Set(chosen);
    for (const item of chosen) {
      const children = inside.get(item.id);
      if (!children) continue;
      const included = children.filter(c => !accepted.has(c) && (c.added && !takes(item, c.paragraphId) ||
        !doc.has(c.paragraphId) && !all.some(cut => cut !== c && takes(cut, c.paragraphId) && !accepted.has(cut))));
      for (const child of included) {
        accepted.add(child);
        chosen.push(child);
      }
    }
    // A heading that goes for good may be all that says where a scene was.
    if (pending.length) learn(doc);
    // Accepted text can stand on either side of what a rejection puts back beside it.
    traceNew(doc, chosen.flatMap(c => c.written ?? []), "", OVER);
  }
  if (new Set([...current.values()].map(c => c.sessionId)).size > 1) doc.meta.set(SHARED, true);
  const separate = decision === "reject" && chosen.length > 1 && separateSources(current);
  const updates = separate ? new Map(chosen.map(item => [item.id, null])) : resolveSharedDeletions(doc, chosen, current, decision);
  for (const [id, edit] of updates) if (edit) doc.meta.set(CHANGE + id, { ...edit, revision: newId() });
  // Two identical deletions clear two review entries but only one restores text.
  const back = decision === "reject" ? chosen.filter(c => !c.kept && (c.added || c.removed.runs.length || c.removed.paragraphs.length)) : [];
  // Moves newest first, each on the script as that move left it: with the deleted scenes, and before added headings go.
  // Once every edit is verified, a saved draft with one change per line
  // can also put the words back in one pass. Keep move and shared history
  // on the ordered path, including the traces needed to check the original.
  const independentLines = separate && !pending.length && !doc.meta.has(SHARED) && !doc.meta.has(SETTLED) && !doc.lead() &&
    list.length === back.length && updates.size === list.length && list.every(c => !c.sources || c.ordered) && separateLines(doc, list);
  const parents = new Set(back.map(c => c.inside));
  const isNew = (c: Change) => !independentLines && !c.removed.runs.length && !c.removed.paragraphs.length && !parents.has(c.id);
  const restored = restore(doc, back.filter(c => !isNew(c)), list, independentLines);
  const added = new Set(back.filter(isNew).map(c => c.id));
  for (const [id, edit] of updates) if (!edit && !added.has(id)) forget(doc, id);
  for (const { id } of pending.reverse()) if (selected.some(c => c.id === id)) decideMove(doc, id, decision);
  // Not what a move has taken elsewhere since: Undo of this decision would leave the changes tied to it there.
  recordRestored(doc, restored.flatMap(([from, to]) => follow(doc, [to]).flatMap(part => part.live ? pair([partOf(from, to, part.from)], [part.to]) : [])));
  // A move splits an addition it takes a part of.
  if (added.size) {
    const remaining = !pending.length && added.size === updates.size ? list : edits(doc);
    restore(doc, remaining.flatMap(c =>
      added.has(c.id) || !earlier.has(c.id) && [...added].some(id => c.id.startsWith(id + ".")) ? { ...c, removed: { runs: [], paragraphs: [] } } : []), remaining);
  }
  // The words are back on the line a paste took over. Put back what that paste changed, latest first, and not what has changed since.
  for (const line of back.sort((a, b) => b.time - a.time).flatMap(c => c.lines ?? [])) if (doc.has(line[0].id)) {
    const [was, now] = line, current = doc.paragraph(was.id);
    const fields = settings(line).filter(field => JSON.stringify(current[field]) === JSON.stringify(now[field]));
    const target: Paragraph = { ...current, ...Object.fromEntries(fields.map(field => [field, was[field]])) };
    // The OMITTED line that stood in for the scene has its ID, and goes once the number is back.
    if (target.type === was.type && target.sceneNumber === was.sceneNumber && was.sceneId !== undefined) target.sceneId = was.sceneId;
    doc.matchParagraph(was.id, target);
  }
}

function separateLines(doc: ScreenplayDoc, edits: readonly Change[]): boolean {
  let end = -1;
  for (const edit of edits) {
    if (!edit.range || edit.swapId || edit.breaks.length || edit.removed.paragraphs.length ||
      edit.added.includes("\n") || fragmentText(edit.removed).includes("\n") || !doc.has(edit.paragraphId) ||
      doc.meta.has(MOVED + edit.id) || doc.meta.has(PLACED + edit.id)) return false;
    const line = doc.range(edit.paragraphId);
    if (line.start <= end || edit.range.from < line.start || edit.range.to > line.end) return false;
    end = line.end;
  }
  return true;
}

/** Only this window's own edits on separate lines can skip the trial on a copy. */
function isolatedTextEdits(session: DocumentSession, selected: Change[]): boolean {
  const { doc } = session;
  if (!selected.length || doc.meta.has(SHARED) || doc.meta.has(SETTLED) || moves(doc).length || doc.lead()) return false;
  const revisions = new Map<string, string>();
  for (const { id, revision, move } of selected) {
    if (move || !localProposals.has(doc.meta.get(CHANGE + id) as Edit)) return false;
    revisions.set(id, revision);
  }
  const pending = edits(doc);
  if (pending.some(edit => !edit.range || edit.sessionId !== session.id)) return false;
  const chosen = pending.filter(c => revisions.get(c.id) === c.revision);
  if (chosen.length !== selected.length || !separateLines(doc, chosen)) return false;
  if (selected.length > 1) return pending.length === selected.length;
  const edit = chosen[0]!, line = doc.range(edit.paragraphId);
  return !pending.some(other => other !== edit && other.range && other.range.to >= line.start && other.range.from <= line.end);
}

/** Facts from the live draft needed to try a rejection on a disposable replica. */
export interface Rejection {
  choices: Choice[];
  splits: { paragraphId: string; left: number[]; right: number[] }[];
  lead: number;
  compareOriginal: boolean;
}

function rejection(doc: ScreenplayDoc, selected: Change[]): Rejection {
  const splits = selected.flatMap(({ id, breaks, paragraphId, right }) => {
    if (!breaks?.length || !right || doc.has(paragraphId)) return [];
    const left = (doc.meta.get(CHANGE + id) as Edit | undefined)?.left;
    return [{ paragraphId, left: left ?? [], right }];
  });
  const compareOriginal = selected.some(c => c.breaks?.length || c.sources && !c.ordered) &&
    !!(traces(doc).length || recordedMoves(doc).length) || !!moves(doc).length;
  return { choices: selected.map(({ id, revision, move }) => ({ id, revision, move })), splits, lead: doc.lead(), compareOriginal };
}

export function checkRejection(state: Uint8Array | [Uint8Array, Uint8Array], { choices, splits, lead, compareOriginal }: Rejection): void {
  const copy = ScreenplayDoc.fromUpdate(state);
  // Use the same transaction boundary as the decision in the editor.
  copy.ydoc.transact(() => review(copy, choices, "reject"));
  // The end of a split line would join another one when the start of it is gone.
  const body = splits.length ? copy.body.toString() : "";
  for (const { paragraphId, left, right } of splits) if (!copy.has(paragraphId)) {
    const at = position(copy, right) ?? 0;
    if (!attached(copy, left) && (body[at] ?? "\n") !== "\n" && body[at - 1] !== "\n") throw new Error(CHANGED);
  }
  const unsure = compareOriginal || copy.meta.has(SHARED) || copy.meta.has(SETTLED);
  const before = unsure ? original(ScreenplayDoc.fromUpdate(state)) : undefined, after = before && original(copy);
  if (copy.lead() > lead || before && (after?.script !== before.script || after.misplaced > before.misplaced)) throw new Error(CHANGED);
}

/** A co-writer can edit elsewhere while a check runs. Check the newer draft too, a few times in the background and then here. */
async function rejectWhenChecked(session: DocumentSession, selected: Change[], inBackground: (check: Rejection) => Promise<void>, commit: () => void): Promise<void> {
  const { doc } = session;
  for (let tries = 0; tries < 3; tries++) {
    const { version } = session;
    await inBackground(rejection(doc, selected));
    if (session.version === version) return commit();
  }
  checkRejection(doc.encodeState(), rejection(doc, selected));
  commit();
}

/** Decide exactly the changes shown to the writer. */
export function decide(session: DocumentSession, selected: Change[], decision: "accept" | "reject",
  inBackground?: (check: Rejection) => Promise<void>): void | Promise<void> {
  const { doc } = session;
  const commit = () => {
    session.undo.stopCapturing();
    reviewing.add(session);
    try {
      session.edit(() => { review(doc, selected, decision); finish(doc); });
    } finally {
      reviewing.delete(session);
      session.undo.stopCapturing();
    }
  };
  if (decision === "reject" && !isolatedTextEdits(session, selected)) {
    if (inBackground) return rejectWhenChecked(session, selected, inBackground, commit);
    checkRejection(doc.encodeState(), rejection(doc, selected));
  }
  commit();
}
