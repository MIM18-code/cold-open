import * as Y from "yjs";
import type { ScreenplayDoc } from "./doc.ts";

export const MOVE_KNOWLEDGE_PREFIX = "move.";
// Only this small window is rewritten and read during ordinary editing. Older links are immutable.
export const MOVE_KNOWLEDGE_LIMIT = 8;
export const moveHistory = (doc: ScreenplayDoc) => doc.ydoc.getMap<unknown>("moveHistory");
export type MoveSpan = [client: number, clock: number, length: number];
// chars preserves the countable subset after GC merges text and formatting tombstones. When there is a `copy`, which
// betas up to 42 don't write and an omitted scene doesn't have, chars is in reading order and copy has the characters
// that took their place, one for one.
// `typing` marks a writer's own letters that followed someone else's move (see placeTyping).
export interface MoveKnowledge { sv: string; at: number; spans: MoveSpan[]; chars: MoveSpan[]; copy?: MoveSpan[]; typing?: boolean; restored?: boolean }

// Indexes, not every(), which skips holes. Length must be positive so clock + length - 1 stays inside the span.
const isSpan = (value: unknown) => Array.isArray(value) && value.length === 3
  && [0, 1, 2].every((i) => Number.isSafeInteger(value[i]) && value[i] >= (i === 2 ? 1 : 0));

const sizeOf = (spans: readonly MoveSpan[]) => spans.reduce((sum, [, , length]) => sum + length, 0);

/** A record as moveRanges writes it. Records sync like any meta value, so a co-writer can store any shape. */
export function isMoveKnowledge(value: unknown): value is MoveKnowledge {
  if (typeof value !== "object" || value === null) return false;
  const { sv, at, spans, chars, copy = chars } = value as Record<string, unknown>;
  return typeof sv === "string" && Number.isSafeInteger(at) && [spans, chars, copy].every(list => Array.isArray(list) && Array.from(list).every(isSpan))
    && sizeOf(chars as MoveSpan[]) === sizeOf(copy as MoveSpan[]);
}

export function joinSpans(spans: readonly MoveSpan[]): MoveSpan[] {
  const result: MoveSpan[] = [];
  for (const [client, clock, length] of spans.toSorted(([a, x], [b, y]) => a - b || x - y)) {
    const last = result.at(-1);
    if (last && last[0] === client && last[1] + last[2] >= clock) last[2] = Math.max(last[1] + last[2], clock + length) - last[1];
    else result.push([client, clock, length]);
  }
  return result;
}

/** One restored character can stand for two deleted ones and is then listed twice, so that the two sides of a record still pair up. */
function joinNeighbors(spans: readonly MoveSpan[]): MoveSpan[] {
  const result: MoveSpan[] = [];
  for (const [client, clock, length] of spans) {
    const last = result.at(-1);
    if (last && last[0] === client && last[1] + last[2] === clock) last[2] += length;
    else result.push([client, clock, length]);
  }
  return result;
}

/** The IDs of the text from an index on. */
export function textAt(doc: ScreenplayDoc, index: number, length: number): MoveSpan[] {
  const list: MoveSpan[] = [];
  const cursor = doc.bodyCursor(index);
  for (let item = cursor.item, at = cursor.start - index; item && at < length; item = item.right) if (!item.deleted && item.countable) {
    const from = Math.max(0, -at), to = Math.min(item.length, length - at);
    if (from < to) list.push([item.id.client, item.id.clock + from, to - from]);
    at += item.length;
  }
  return list;
}

export type DeleteSet = ReturnType<typeof Y.createDeleteSet>;
/** Spans in the form in which Yjs finds a character quickly. */
export function deleteSetOf(spans: readonly MoveSpan[]): DeleteSet {
  const set = Y.createDeleteSet();
  for (const [client, clock, len] of joinSpans(spans)) {
    const items = set.clients.get(client);
    if (items) items.push({ clock, len });
    else set.clients.set(client, [{ clock, len }]);
  }
  return set;
}
/** Whether the first character of a span is in a set. */
export const isIn = (set: DeleteSet, [client, clock]: MoveSpan): boolean => Y.isDeleted(set, Y.createID(client, clock));

export type RecordedMove = MoveKnowledge & { mover: number; known: ReadonlyMap<number, number> };
// Every key press asks for the records, and an old script has hundreds. Each list is read once.
const parsed = new WeakMap<unknown[], RecordedMove[]>();
/** The records in a list, without those that don't add up. `known` is what the mover knew before the move. */
function parseMoves(key: string, list: unknown[]): RecordedMove[] {
  if (!parsed.has(list)) parsed.set(list, list.filter(isMoveKnowledge).flatMap(move => {
    if (sizeOf(joinSpans(move.chars)) !== sizeOf(move.chars)) return [];
    try {
      const known = Y.decodeStateVector(Uint8Array.from(atob(move.sv), char => char.charCodeAt(0)));
      return [{ ...move, known, mover: Number(key.slice(MOVE_KNOWLEDGE_PREFIX.length)) }];
    } catch { return []; }
  }));
  return parsed.get(list)!;
}

// A record can come before the text it is about.
function available(doc: ScreenplayDoc, moves: RecordedMove[], state?: ReadonlyMap<number, number>): RecordedMove[] {
  const exists = ([client, clock, length]: MoveSpan) => clock + length <= (state ? state.get(client) ?? 0 : Y.getState(doc.ydoc.store, client));
  return moves.filter(({ chars, copy = [] }) => chars.every(exists) && copy.every(exists));
}

const recentMoves = (doc: ScreenplayDoc) =>
  [...doc.meta].flatMap(([key, value]) => key.startsWith(MOVE_KNOWLEDGE_PREFIX) && Array.isArray(value) ? parseMoves(key, value) : []);
const pastMoves = (doc: ScreenplayDoc, keys: Iterable<string | null>) => [...keys].flatMap(key => {
  const value = key && moveHistory(doc).get(key);
  return key && Array.isArray(value) ? parseMoves(key.split(":")[0]!, value) : [];
});
const archived = (doc: ScreenplayDoc, keys: Iterable<string | null>) => available(doc, pastMoves(doc, keys));

/** Ordinary edits need only recent moves. Reopening also relinks text moved in earlier sessions. */
export function recordedMoves(doc: ScreenplayDoc, all = false): RecordedMove[] {
  const recent = available(doc, recentMoves(doc));
  return all ? recent.concat(archived(doc, moveHistory(doc).keys())) : recent;
}

// A local edit above the first line can put text left by a cut on the other side of its
// line break (absorbLead). Keep the IDs of that copy and its break on this Mac only.
const leads = new WeakMap<ScreenplayDoc, { line: MoveSpan; copy: MoveSpan[] }[]>();
export function recordLead(doc: ScreenplayDoc, offset: number, change: () => void): void {
  const [line] = textAt(doc, offset, 1);
  const moved = recordMove(doc, change);
  if (!line || !moved?.copy) return;
  const list = leads.get(doc) ?? [];
  list.push({ line, copy: moved.copy });
  leads.set(doc, list);
}

const taken = new WeakMap<RecordedMove, DeleteSet>();
function took(move: RecordedMove, char: MoveSpan): boolean {
  if (!taken.has(move)) taken.set(move, deleteSetOf(move.copy ? move.chars : []));
  return isIn(taken.get(move)!, char);
}

/** The line break this Mac put the lead after, if these are the characters it copied there. */
export function leadLine(doc: ScreenplayDoc, [client, clock, length]: MoveSpan): MoveSpan | undefined {
  return leads.get(doc)?.find(({ copy }) => copy.some(([writer, start, n]) =>
    writer === client && start <= clock && clock + length <= start + n))?.line;
}

/** The characters that moves put in the place of this one, in the same order for everyone. */
export function copiesOf(doc: ScreenplayDoc, char: MoveSpan): MoveSpan[] {
  const moves = [...recentMoves(doc), ...pastMoves(doc, moveHistory(doc).keys())].filter(move => took(move, char));
  return available(doc, moves).toSorted((a, b) => a.mover - b.mover || a.at - b.at).flatMap(({ chars, copy }) => pair(chars, copy!)
    .flatMap(([from, to]) => from[0] === char[0] && from[1] <= char[1] && char[1] < from[1] + from[2] ? [partOf(to, from, char)] : []));
}

/** The moves that came with a transaction, or came before and have all of their text now. */
export function newMoves(doc: ScreenplayDoc, transaction: Y.Transaction): RecordedMove[] {
  const came = movesIn(doc, transaction);
  if (!doc.deletedMeanwhile) return came;
  const all = recordedMoves(doc, true), before = new Set(available(doc, all, transaction.beforeState)), isMove = (a: RecordedMove) => (b: RecordedMove) => a.mover === b.mover && a.at === b.at;
  return came.concat(all.filter((move, i) => !before.has(move) && !came.some(isMove(move)) && all.findIndex(isMove(move)) === i));
}
function movesIn(doc: ScreenplayDoc, transaction: Y.Transaction): RecordedMove[] {
  const changed = transaction.changed as Map<unknown, Set<string | null>>, keys = changed.get(doc.meta);
  const past = changed.get(moveHistory(doc));
  // What came back is told there, and a long offline session can deliver a move for the first time in the archive.
  const added = past ? archived(doc, past).filter(m => m.at >= (transaction.beforeState.get(m.mover) ?? 0)) : [];
  if (![...keys ?? []].some(key => key?.startsWith(MOVE_KNOWLEDGE_PREFIX))) return added;
  // An overwritten write may arrive only as a tombstone, so clocks alone do not prove receipt.
  const changes = new Y.YMapEvent(doc.meta, transaction, keys!).keys;
  return added.concat(recordedMoves(doc).filter(({ mover, at }) => {
    const key = MOVE_KNOWLEDGE_PREFIX + mover, old = changes.get(key)?.oldValue;
    return changes.has(key) && !(Array.isArray(old) && old.some(record => record?.at === at));
  }));
}

/** Characters that became others, in pieces without a gap on either side. */
export type Pair = [from: MoveSpan, to: MoveSpan];
/** Text that a move put in the script, but that this writer has elsewhere or deleted. */
export type Unwanted = [copy: MoveSpan, kept?: MoveSpan];

/** The other Mac may already have dropped one of two simultaneous Undos before
 * sending its draft. Only repeat edits to the restored letters. Ordinary typing
 * can also pick an existing copy, but its own move already carries the edits. */
export function retiredCopies(doc: ScreenplayDoc, moves: readonly RecordedMove[], unwanted: readonly Unwanted[]): DeleteSet {
  const removed = moves.flatMap(({ typing, copy, chars, known, mover }) =>
    mover !== doc.ydoc.clientID && typing && copy?.every(([writer, start]) => start < (known.get(writer) ?? 0)) ? chars : []);
  const copies = unwanted.flatMap(([copy, kept]) => kept ? [copy] : []);
  if (removed.length) {
    const undo = deleteSetOf(archived(doc, moveHistory(doc).keys()).flatMap(move => move.restored ? move.copy ?? [] : []));
    for (const span of removed) copies.push(...cutParts(undo, span));
  }
  return deleteSetOf(copies);
}

export function pair(from: readonly MoveSpan[], to: readonly MoveSpan[]): Pair[] {
  const result: Pair[] = [];
  if (sizeOf(from) !== sizeOf(to) || ![...from, ...to].every(isSpan)) return result;
  let next = 0, used = 0;
  for (const [client, clock, length] of from) for (let done = 0; done < length;) {
    const [owner, at, size] = to[next]!, part = Math.min(length - done, size - used);
    result.push([[client, clock + done, part], [owner, at + used, part]]);
    done += part;
    used += part;
    if (used === size) next++, used = 0;
  }
  return result;
}

/** The part of `span` that is as far into it as `part` is into `whole`. */
export const partOf = ([client, clock]: MoveSpan, whole: MoveSpan, part: MoveSpan): MoveSpan => [client, clock + part[1] - whole[1], part[2]];

/** Where characters are now, those that are known here. Yjs leads from deleted ones to those that Undo restored, and linkMoves() to their copies. */
export function follow(doc: ScreenplayDoc, spans: readonly MoveSpan[]): { from: MoveSpan; to: MoveSpan; live: boolean }[] {
  const result: ReturnType<typeof follow> = [];
  for (const [client, clock, length] of spans) if (clock >= 0 && clock + length <= Y.getState(doc.ydoc.store, client)) for (let done = 0, size: number; done < length; done += size) {
    size = length - done;
    let id = Y.createID(client, clock + done), struct;
    do {
      struct = Y.getItem(doc.ydoc.store, id) as Y.Item | Y.GC;
      const offset = id.clock - struct.id.clock, redone = struct instanceof Y.Item && struct.redone;
      size = Math.min(size, struct.length - offset);
      if (!redone) break;
      id = Y.createID(redone.client, redone.clock + offset);
    } while (true);
    result.push({ from: [client, clock + done, size], to: [id.client, id.clock, size], live: struct instanceof Y.Item && !struct.deleted && struct.parent === doc.body });
  }
  return result;
}

const redirected = Symbol("redirected");

/** Yjs restores text from the popped step's deletions. Moves can also redirect other characters. */
export function visitUndoSources(doc: ScreenplayDoc, tx: Y.Transaction, visit: (item: Y.Item) => void): void {
  const step = tx.origin instanceof Y.UndoManager && tx.origin.currStackItem;
  if (step && !tx.meta.has(redirected)) {
    Y.iterateDeletedStructs(tx, step.deletions, item => {
      if (item instanceof Y.Item && item.parent === doc.body) visit(item);
    });
  } else {
    for (let item = doc.body._start; item; item = item.right) visit(item);
  }
}

/** Make Yjs lead from deleted characters to others, as it does itself for those that Undo restores. */
export function lead(transaction: Y.Transaction, from: MoveSpan, to?: MoveSpan): void {
  transaction.meta.set(redirected, true);
  Y.iterateDeletedStructs(transaction, deleteSetOf([from]), item => {
    if (item instanceof Y.Item) item.redone = to ? Y.createID(to[0], to[1] + item.id.clock - from[1]) : null;
  });
}

// Reconnecting can deliver an Undo together with the text it restored, ahead of the original deletion.
// Both copies are live until the deletion arrives. Only then can the old characters lead to the new ones.
const waitingForDelete = new WeakMap<ScreenplayDoc, Pair[]>();
function linkDelayedRestores(doc: ScreenplayDoc, transaction: Y.Transaction): void {
  const waiting = waitingForDelete.get(doc);
  if (!waiting?.length || !transaction.deleteSet.clients.size) return;
  const pending: Pair[] = [];
  for (const [from, to] of waiting) for (const old of follow(doc, [from])) {
    if (String(old.from) !== String(old.to)) continue;
    const target = partOf(to, from, old.from);
    if (old.live) pending.push([old.from, target]);
    else for (const now of follow(doc, [target])) if (now.live) lead(transaction, partOf(old.from, target, now.from), now.to);
  }
  waitingForDelete.set(doc, pending);
}

/** A local cut can cover just part of a span. Yjs can have joined it with adjacent text deleted by a move. */
export function cutParts(cuts: DeleteSet | undefined, [client, start, length]: MoveSpan): MoveSpan[] {
  const ranges = cuts?.clients.get(client);
  if (!ranges) return [];
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1, range = ranges[middle]!;
    if (range.clock + range.len <= start) low = middle + 1;
    else high = middle;
  }
  const parts: MoveSpan[] = [], end = start + length;
  for (let i = low; i < ranges.length && ranges[i]!.clock < end; i++) {
    const { clock, len } = ranges[i]!, at = Math.max(start, clock);
    parts.push([client, at, Math.min(end, clock + len) - at]);
  }
  return parts;
}

/** Parts of a span outside the given ranges, including either end of a partial cut. */
function outside(set: DeleteSet | undefined, span: MoveSpan): MoveSpan[] {
  if (!set?.clients.size) return [span];
  const [client, start, length] = span, parts: MoveSpan[] = [];
  let at = start;
  for (const [, clock, size] of cutParts(set, span)) {
    if (clock > at) parts.push([client, at, clock - at]);
    at = clock + size;
  }
  if (at < start + length) parts.push([client, at, start + length - at]);
  return parts;
}

/** Where the characters of a span were before the moves that brought them there, each with the part of the span it became. */
function earlierPlaces(moves: readonly Pair[], span: MoveSpan): Pair[] {
  const found: Pair[] = [[span, span]], seen = new Set<string>();
  for (const [at, now] of found) for (const [source, copy] of moves) {
    const from = Math.max(at[1], copy[1]), length = Math.min(at[1] + at[2], copy[1] + copy[2]) - from;
    if (at[0] !== copy[0] || length <= 0) continue;
    const part: MoveSpan = [at[0], from, length], earlier: Pair = [partOf(source, copy, part), partOf(now, at, part)];
    // A damaged record could lead in a circle.
    if (!seen.has(String(earlier))) seen.add(String(earlier)), found.push(earlier);
  }
  return found.slice(1);
}

// A writer can cut one of two visible copies just before a third move
// replaces the untouched one. Find the original characters that still had
// a live copy before the update, including any withdrawn in that update.
// `earlier` has every place those copies came from.
function otherVersions(doc: ScreenplayDoc, transaction: Y.Transaction): { originals: DeleteSet; earlier: DeleteSet } {
  const placed: Pair[] = [], made: Pair[] = [], visible: MoveSpan[] = [];
  const before = (writer: number) => transaction.beforeState.get(writer) ?? 0;
  for (const { restored, typing, chars, copy, mover, at, known } of recordedMoves(doc, true)) {
    if (!copy || restored || at >= before(mover)) continue;
    for (const [source, dest] of pair(chars, copy)) {
      // A choice between existing copies doesn't make a new one.
      if (dest[0] !== mover || dest[1] < (known.get(mover) ?? 0)) continue;
      made.push([source, dest]);
      if (typing) placed.push([source, dest]);
      for (const part of follow(doc, [dest])) {
        if ((part.live && part.to[1] < before(part.to[0])) || isIn(transaction.deleteSet, part.from)) {
          visible.push(partOf(source, dest, part.from));
        }
      }
    }
  }
  // Stray typing can be placed twice. A cut in that first placement
  // must not take the letters out of their final position as well.
  const originals = deleteSetOf(visible);
  const typing = placed.flatMap(([source, dest]) => cutParts(originals, source).map(span => partOf(dest, source, span)));
  return {
    originals: typing.length ? Y.mergeDeleteSets([originals, deleteSetOf(typing)]) : originals,
    earlier: deleteSetOf([...visible, ...visible.flatMap(span => earlierPlaces(made, span).map(([at]) => at))]),
  };
}

/**
 * Lead from what moves deleted to its copy, so that carets, anchors and Undo steps go along. Only to characters in
 * the script and from ones that lead to none, so that it never goes in circles. Returns the copies of text that this
 * writer had already put elsewhere (see placeTyping), and where that is, or had already deleted. Of what this writer
 * and another one brought back at the same moment, it is the copy that comes later in the script. `lost` gets the text
 * that a co-writer took out in favor of a copy that this writer, who saw both, had just deleted, and where that was.
 */
export function linkMoves(doc: ScreenplayDoc, transaction: Y.Transaction, moves: readonly RecordedMove[], cuts?: DeleteSet, lost: Pair[] = [], repeated?: DeleteSet): Unwanted[] {
  linkDelayedRestores(doc, transaction);
  const surviving: MoveSpan[] = [];
  const unwanted: Unwanted[] = [], sum = ({ known }: RecordedMove) => [...known.values()].reduce((a, b) => a + b, 0);
  const recorded = moves.length ? recordedMoves(doc) : [], { clientID } = doc.ydoc;
  // A record that chose an existing copy after simultaneous Undos didn't place this writer's typing.
  // Claiming it here can make a third writer delete the copy both of its authors agreed to keep.
  const placed = ({ typing, mover, copy, known }: RecordedMove) =>
    typing && copy?.some(([client, clock]) => client === mover && clock >= (known.get(mover) ?? 0));
  const typed = deleteSetOf(recorded.flatMap(move => move.mover === clientID && placed(move) ? move.chars : []));
  const made = deleteSetOf(recorded.flatMap(({ typing, copy = [] }) => typing ? [] : copy));
  // A competing move can turn up long after our own copy left the recent list. Treating that copy
  // as an Undo would discard the incoming scene before the two versions could be compared.
  let older: { moved: DeleteSet; placed: DeleteSet } | undefined;
  const savedHere = ([writer, start, length]: MoveSpan) => start + length <= (doc.previousWrites.get(writer) ?? 0);
  const movedHere = (live: MoveSpan, source?: MoveSpan) => {
    if (isIn(made, live)) return true;
    if (!older) {
      const past = archived(doc, moveHistory(doc).keys()).filter(({ mover }) => mover === clientID || doc.previousWrites.has(mover));
      older = {
        moved: deleteSetOf(past.flatMap(({ typing, restored, copy = [] }) => !typing && !restored ? copy : [])),
        placed: deleteSetOf(past.flatMap(move => placed(move) ? move.chars : [])),
      };
    }
    if (isIn(older.moved, live)) return true;
    if (!source) return false;
    // A move can leave the words behind the wrong line break. Putting them back gives
    // them new IDs. Follow the same links as follow() to check whether they came from
    // a moved copy before treating a competing move as a duplicate Undo.
    let [client, clock] = source;
    while (client !== live[0] || clock !== live[1]) {
      const item = Y.getItem(doc.ydoc.store, Y.createID(client, clock));
      if (!item.redone) break;
      clock = item.redone.clock + clock - item.id.clock;
      client = item.redone.client;
      const at: MoveSpan = [client, clock, 1];
      if ((isIn(made, at) || isIn(older.moved, at)) && (isIn(typed, at) || isIn(older.placed, at))) return true;
    }
    return false;
  };
  // Undo writes a direct link from each original character to its restoration.
  // Compare the exact pair, even if a later edit has split either run into pieces.
  let returns: Map<number, { link: Pair; move: RecordedMove }[]> | undefined;
  function localReturns(from: MoveSpan, independentOf?: RecordedMove): MoveSpan[] {
    if (!returns) {
      returns = new Map();
      for (const move of archived(doc, moveHistory(doc).keys())) {
        if (!move.restored || !move.copy) continue;
        if (move.mover !== clientID && move.at >= (doc.previousWrites.get(move.mover) ?? 0)) continue;
        for (const link of pair(move.chars, move.copy)) {
          const writer = link[0][0], list = returns.get(writer);
          if (list) list.push({ link, move });
          else returns.set(writer, [{ link, move }]);
        }
      }
    }
    return returns.get(from[0])?.flatMap(({ link: [source, copy], move }) => {
      if (source[1] > from[1] || from[1] + from[2] > source[1] + source[2]) return [];
      // Rejecting an edit can intentionally bring back words cut after an earlier Undo.
      // Only repeat that cut on a restoration made independently on the other Mac.
      if (independentOf && ((move.known.get(independentOf.mover) ?? 0) > independentOf.at
        || (independentOf.known.get(move.mover) ?? 0) > move.at)) return [];
      return [partOf(copy, source, from)];
    }) ?? [];
  }
  const returnedHere = (from: MoveSpan, to: MoveSpan) => localReturns(from).some(at => String(at) === String(to));
  // When a move, Undo and Redo arrive together, the Undo record can reach the
  // final location before the move record does. Remember which originals also
  // moved, so that first link doesn't hide an offline cut from the second one.
  const movedSources = cuts && moves.some(move => move.restored)
    ? deleteSetOf(moves.flatMap(move => !move.restored && !move.typing && move.copy ? move.chars : [])) : undefined;
  let priorCuts: DeleteSet | undefined;
  const localCuts = () => priorCuts ??= doc.carriedCuts.clients.size ? Y.mergeDeleteSets([doc.localCuts, doc.carriedCuts]) : doc.localCuts;
  let knownVersions: DeleteSet | undefined;
  const hadVersion = (at: MoveSpan) => {
    knownVersions ??= deleteSetOf(moves.flatMap(({ restored, chars, copy = [] }) => restored ? []
      : pair(chars, copy).flatMap(([source, dest]) => source[1] < (transaction.beforeState.get(source[0]) ?? 0) ? [dest] : [])));
    return isIn(knownVersions, at);
  };
  let separate: ReturnType<typeof otherVersions> | undefined;
  // If a writer cuts from one of two visible copies and the other copy is
  // withdrawn, keep the words from that other copy. The survivor may itself
  // have moved several times. A native save preserves those moves, but Yjs
  // no longer links the deleted characters after reopening.
  let movesInOrder: Pair[] | undefined, restoredFrom: Pair[] | undefined;
  const historyOf = () => movesInOrder ??= recordedMoves(doc, true).filter(m => m.copy && !m.typing && !m.restored)
    .toSorted((a, b) => sum(a) - sum(b)).flatMap(m => pair(m.chars, m.copy!));
  const restorations = () => restoredFrom ??= recordedMoves(doc, true).flatMap(m => m.restored && m.copy ? pair(m.chars, m.copy) : []);
  function keepWithdrawn(from: MoveSpan, first: MoveSpan, last: MoveSpan): void {
    if (!cuts?.clients.size) return;
    const history = historyOf(), path = [first];
    for (const [source, copy] of history) {
      const at = path.at(-1)!;
      if (at[0] === source[0] && at[1] >= source[1] && at[1] + at[2] <= source[1] + source[2]) {
        path.push(partOf(copy, source, at));
      }
    }
    const end = path.at(-1)!;
    const target = path.length > 1 && String(end) !== String(from) ? end : last;
    const other = String(target) === String(from) ? first : target;
    // A cut in the shared original applies to both copies. Only repeat the
    // rescue for a later position if this Mac cut the words on this branch.
    const direct = path.slice(0, -1).flatMap(at => cutParts(doc.localCuts, at).map(part => partOf(other, at, part)));
    const cut = cutParts(cuts, other);
    // The cut can also have come along from an earlier place of the copy that stays, when its
    // move was undone. Unless the withdrawn copy was there too, nobody cut the words in that one.
    if (cut.some(part => cutParts(repeated, part).length)) {
      const shared = deleteSetOf(earlierPlaces([...history, ...restorations()], from).map(([at]) => at));
      for (const [at, now] of earlierPlaces(history, other)) for (const part of cutParts(doc.localCuts, at)) {
        direct.push(...outside(shared, part).map(own => partOf(now, at, own)));
      }
    }
    const onlyHere = deleteSetOf(direct);
    for (const all of cut) {
      for (const part of joinSpans([...outside(repeated, all), ...cutParts(onlyHere, all)])) {
        lost.push([partOf(from, other, part), partOf(target, other, part)]);
      }
    }
  }
  /** The parts of a span whose cut here left another copy of the words. The two can come from the same text by different moves. */
  function cutInOne(source: MoveSpan): DeleteSet {
    const { originals, earlier } = separate ??= otherVersions(doc, transaction);
    if (!earlier.clients.size) return originals;
    const shared = earlierPlaces(historyOf(), source).flatMap(([at, now]) => cutParts(earlier, at).map(part => partOf(now, at, part)));
    return shared.length ? Y.mergeDeleteSets([originals, deleteSetOf(shared)]) : originals;
  }
  // Yjs splits the text where the spans begin and end. In their order that is much faster than from the last to the first.
  Y.iterateDeletedStructs(transaction, deleteSetOf(moves.flatMap(({ chars, copy }) => copy ? chars : [])), () => {});
  for (const move of moves.toSorted((a, b) => sum(b) - sum(a))) for (const [from, to] of move.copy ? pair(move.chars, move.copy) : [])
    for (const now of follow(doc, [to])) if (now.live || move.typing) for (const old of follow(doc, [partOf(from, to, now.from)])) {
      const { typing, restored } = move;
      const target = partOf(now.to, partOf(from, to, now.from), old.from);
      const line = old.live && !transaction.local && !typing && !restored && leadLine(doc, old.to);
      if (!now.live) {
        // Two writers can each have taken out the other one's copy.
        const known = old.to[1] < (transaction.beforeState.get(old.to[0]) ?? 0);
        if (known && isIn(transaction.deleteSet, old.to)) keepWithdrawn(old.to, partOf(to, from, old.from), target);
      } else if (!old.live) {
        lead(transaction, old.from, target);
        // This copy was still visible when the other writer's update replaced it.
        // Two transfers can lead to the same new position. A cut in the other copy
        // must not take this one out as well, even if that position just arrived.
        if (typing && old.from[1] < (transaction.beforeState.get(old.from[0]) ?? 0) && isIn(transaction.deleteSet, old.from)) {
          surviving.push(target);
        }
        // A cut made while two copies were visible applied to just one. A co-writer can move
        // or undo the other copy again before we receive its final location. Check both the
        // copy in this record and the end of its chain before repeating the cut.
        const copied = partOf(to, from, old.from);
        if (cuts && copied[1] >= (transaction.beforeState.get(copied[0]) ?? 0)
          && target[1] >= (transaction.beforeState.get(target[0]) ?? 0)) {
          // Both Undos can arrive after a restart. A cut in a local restoration no
          // longer has a live link, but its exact range is still in that Undo record.
          if (restored && hadVersion(copied)) continue;
          const local = restored ? localReturns(old.from, move) : [old.to];
          if (restored && movedSources) for (const source of cutParts(movedSources, old.from)) {
            for (const part of cutParts(localCuts(), partOf(old.to, old.from, source))) {
              unwanted.push([partOf(target, old.to, part)]);
            }
          }
          for (const prior of local) for (const part of cutParts(restored ? localCuts() : cuts, prior)) {
            const source = partOf(old.from, prior, part);
            const direct = !restored && isIn(doc.localCuts, part);
            for (const span of outside(direct ? cutInOne(source) : undefined, source)) {
              unwanted.push([partOf(target, old.from, span)]);
            }
          }
        }
      }
      else if (restored && !transaction.local && String(old.from) === String(old.to) && String(target) !== String(old.to)) {
        const waiting = waitingForDelete.get(doc) ?? [];
        waiting.push([old.from, target]);
        waitingForDelete.set(doc, waiting);
      }
      // The other writer moved the same words together with their line break. Only this
      // writer can retire the copy made by absorbLead, leaving the scene's text in place.
      else if (line && String(old.to) !== String(target) && took(move, line)) {
        unwanted.push([old.to, target]);
        lead(transaction, old.to, target);
      }
      // Both writers may have undone a move of the same words. Consolidate only the
      // characters each restored directly to their common source. Keep competing moves.
      else if (String(old.to) !== String(target) && (!restored && isIn(typed, old.from)
        // A cut undone twice with a Redo between has two links back to the
        // original. The live end can belong to this Mac's previous session.
        || (old.to[0] === clientID || !restored && !typing && savedHere(old.to))
          && !movedHere(old.to, restored || typing ? undefined : old.from)
        || restored && String(now.from) === String(now.to) && returnedHere(old.from, old.to))) {
        const [copy, kept] = restored && isLater(doc, old.to, target) ? [old.to, target] : [target, old.to];
        // One of two visible copies may have been cut before both writers' Undos
        // reached us. The other restoration still has its text. Keep it when a
        // second link in this update would carry the cut onto the sole survivor.
        if (restored && hadVersion(kept)) surviving.push(kept);
        unwanted.push([copy, kept]);
        // Another move must not find it here, or the kept one could go in favor of it.
        lead(transaction, copy, kept);
      }
    }
  if (!surviving.length || !unwanted.length) return unwanted;
  const keep = deleteSetOf(surviving);
  return unwanted.flatMap(([span, kept]): Unwanted[] => {
    if (kept) return [[span, kept]];
    return outside(keep, span).map(part => [part]);
  });
}

function isLater(doc: ScreenplayDoc, a: MoveSpan, b: MoveSpan): boolean {
  const [first, second] = [a, b].map(([client, clock]) => Y.getItem(doc.ydoc.store, Y.createID(client, clock)));
  let item = doc.body._start;
  while (item !== first && item !== second) item = item!.right;
  return item === second;
}

const sidesOf = (pairs: readonly Pair[]) => ({ chars: joinNeighbors(pairs.map(([from]) => from)), copy: joinNeighbors(pairs.map(([, to]) => to)) });
/** What a writer knows, as the records have it. */
const vectorOf = (known: Y.Doc | Map<number, number>) => btoa(Array.from(Y.encodeStateVector(known), byte => String.fromCharCode(byte)).join(""));

/** Tell the co-writers, apart from the moves that every edit reads. */
function archive(doc: ScreenplayDoc, record: Omit<MoveKnowledge, "at" | "spans">): void {
  const { clientID, store } = doc.ydoc, at = Y.getState(store, clientID);
  moveHistory(doc).set(`${MOVE_KNOWLEDGE_PREFIX}${clientID}:${at}`, [{ at, spans: [], ...record }]);
}

/** Tell the co-writers which deleted characters are in the script again, and as which. */
export function recordRestored(doc: ScreenplayDoc, restored: readonly Pair[]): void {
  if (restored.length) archive(doc, { sv: vectorOf(doc.ydoc), ...sidesOf(restored), restored: true });
}

/** Omit text with `change`, so that a co-writer who is typing in it hears that their words stay behind. */
export function recordOmitted(doc: ScreenplayDoc, change: () => void): void {
  doc.ydoc.transact(() => {
    const sv = vectorOf(doc.ydoc), { chars } = movedBy(doc, change);
    archive(doc, { sv, chars });
  });
}

/** Change the text and tell which characters went where: those it deleted, to the ones it inserted. */
export function movedBy(doc: ScreenplayDoc, change: () => void): Pick<Required<MoveKnowledge>, "spans" | "chars" | "copy"> {
  const { store, clientID } = doc.ydoc, spans: MoveSpan[] = [], chars: MoveSpan[] = [], copy: MoveSpan[] = [];
  doc.ydoc.transact(({ deleteSet }) => {
    const before = Y.mergeDeleteSets([deleteSet]), from = Y.getState(store, clientID);
    change();
    const after = Y.mergeDeleteSets([deleteSet]);
    for (let item = doc.body._start; item; item = item.right) {
      const { id, length } = item, span: MoveSpan = [id.client, id.clock, length], isTaken = Y.isDeleted(after, id) && !Y.isDeleted(before, id);
      if (isTaken) spans.push(span);
      if (!(item.content instanceof Y.ContentString)) continue;
      if (isTaken) chars.push(span);
      else if (!item.deleted && id.client === clientID && id.clock >= from) copy.push(span);
    }
  });
  return { spans: joinSpans(spans), chars: joinNeighbors(chars), copy: joinSpans(copy) };
}

/** Move text with `change` and record it for the co-writers. `pairs` tells which character went where, unless each one deleted was inserted again. */
export function recordMove(doc: ScreenplayDoc, change: (transaction: Y.Transaction, known: Map<number, number>) => void, typing = false, pairs?: (chars: MoveSpan[]) => Pair[]): MoveKnowledge | undefined {
  const { store, clientID } = doc.ydoc, key = `${MOVE_KNOWLEDGE_PREFIX}${clientID}`;
  return doc.ydoc.transact(transaction => {
    const known = Y.decodeStateVector(Y.encodeStateVector(doc.ydoc)), previous = doc.meta.get(key);
    const moved = movedBy(doc, () => change(transaction, known)), went = pairs?.(moved.chars);
    if (went) Object.assign(moved, sidesOf(went));
    if (!moved.chars.length && went) return;
    const recent = Array.isArray(previous) ? previous.filter(isMoveKnowledge).slice(-MOVE_KNOWLEDGE_LIMIT) : [];
    if (recent.length === MOVE_KNOWLEDGE_LIMIT) {
      const first = recent.shift()!;
      if (first.copy) moveHistory(doc).set(key + ":" + first.at, [{ ...first, spans: [] }]);
    }
    const move = { sv: vectorOf(known), at: Y.getState(store, clientID), ...moved, ...(typing ? { typing } : {}) };
    doc.meta.set(key, [...recent, move]);
    return move;
  });
}
