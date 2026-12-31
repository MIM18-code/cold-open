import * as Y from "yjs";
import { touchesIds, type ScreenplayDoc } from "./doc.ts";
import { plainText } from "./model.ts";
import {
  deleteSetOf, follow, isIn, lead, leadLine, movedBy, newMoves, pair, partOf, recordedMoves, recordMove, retiredCopies, textAt,
  type DeleteSet, type MoveKnowledge, type MoveSpan, type Pair, type Unwanted,
} from "./move-knowledge.ts";
import { omittedParagraphs } from "./revisions.ts";

type Delta = { insert: string; attributes?: Record<string, unknown> };
type Range = { start: number; length: number; paragraphId: string; delta: Delta[] };
export interface StructuralMoveConflict {
  id: string;
  paragraphId: string;
  sceneId: string;
  heading: string;
  text: string;
  spans: MoveSpan[];
  delta: Delta[];
  /** The character of the moved copy that the text goes after, if that is still there, and the text as it was before the move. */
  place?: MoveSpan;
  typed: Delta[];
}

function attributesKey(attributes: Record<string, unknown> = {}): string {
  return JSON.stringify(Object.entries(attributes).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function append(delta: Delta[], text: string, attributes: Record<string, unknown>): void {
  const last = delta.at(-1);
  if (last && attributesKey(last.attributes) === attributesKey(attributes)) last.insert += text;
  else delta.push({ insert: text, ...(Object.keys(attributes).length ? { attributes: structuredClone(attributes) } : {}) });
}

/** What the text says and looks like. Two line breaks with one ID get another one, so that doesn't count. */
function signature(delta: Delta[]): string {
  const plain: Delta[] = [];
  for (const { insert, attributes: { id, sceneId, ...rest } = {} } of delta) append(plain, insert, rest);
  return JSON.stringify(plain.map(op => [op.insert, attributesKey(op.attributes)]));
}

export function format(attributes: Record<string, unknown>, content: Y.ContentFormat): void {
  if (content.value === null) delete attributes[content.key];
  else attributes[content.key] = content.value;
}

/** Where the text after a character is, or after where it was. */
export const indexAfter = (doc: ScreenplayDoc, [client, clock]: MoveSpan) =>
  Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON({ item: { client, clock }, assoc: -1 }), doc.ydoc)!.index;

/** Text that a move or its Undo took from one place to another, and which text around it was meant to stay where it was. The rest can have a `place` to go to. */
export interface Carried { chars: DeleteSet; copy: DeleteSet; stays: (id: Y.ID, paragraphId: unknown) => boolean; typing?: boolean; place?: MoveSpan }
/** Text that isn't after the character it was typed after, which is `place` if that is still there, and how it looked there. */
type Stray = Pick<StructuralMoveConflict, "paragraphId" | "place" | "text" | "spans" | "delta" | "typed">;

const isMine = (doc: ScreenplayDoc, { id, length }: Y.Item) => id.client === doc.ydoc.clientID || id.clock + length <= (doc.previousWrites.get(id.client) ?? 0);

const end = ({ spans }: Stray): MoveSpan => {
  const [client, clock, length] = spans.at(-1)!;
  return [client, clock + length - 1, 1];
};

/** Formatting and paragraph attributes can sit between the typing and the character it follows. */
function typedAfter(doc: ScreenplayDoc, { origin }: Y.Item, [client, clock]: MoveSpan): boolean {
  while (origin) {
    if (origin.client === client && origin.clock === clock) return true;
    const item = Y.getItem(doc.ydoc.store, origin);
    if (!(item instanceof Y.Item && item.content instanceof Y.ContentFormat)) break;
    origin = item.origin;
  }
  return false;
}

/**
 * Text belongs to the character that was directly before it in this writer's script until now. It goes along if that is
 * one that moved, or if a moved scene has come between the two, unless the text was meant to stay. `returned` has the
 * place of each text that Undo brought back somewhere else, by the ID of its first character.
 */
export function straysOf(doc: ScreenplayDoc, transaction: Y.Transaction, carried: readonly Carried[], returned: ReadonlyMap<string, MoveSpan> = new Map(), known = new Map<number, number>()): Stray[] {
  const copies = recordedMoves(doc).flatMap(({ typing, copy }) => typing || !copy ? [] : deleteSetOf(copy)), taken = Y.mergeDeleteSets([transaction.deleteSet, doc.deletedMeanwhile ?? Y.createDeleteSet()]);
  const placed = carried.filter(({ place }) => place), strays: Stray[] = [], attributes: Record<string, unknown> = {}, earlier: Record<string, unknown> = {};
  let before: { char: MoveSpan; paragraphId: string; movedBy: readonly Carried[] } | undefined;
  let between: Carried | undefined, loose: Carried | undefined, stray: Stray | undefined, theirs: MoveSpan | undefined;
  for (let item = doc.body._start; item; item = item.right) {
    const { id, content, deleted, length } = item, last: MoveSpan = [id.client, id.clock + length - 1, 1];
    const isOld = id.clock < (transaction.beforeState.get(id.client) ?? 0), wasThere = isOld && (!deleted || Y.isDeleted(taken, id));
    if (content instanceof Y.ContentFormat) {
      if (!deleted) format(attributes, content);
      if (wasThere) format(earlier, content);
    }
    if (deleted && !wasThere || !(content instanceof Y.ContentString)) continue;
    const collect = (place: MoveSpan | undefined, looks: Record<string, unknown>) => {
      if (!stray) strays.push(stray = { place, paragraphId: before?.paragraphId ?? "", text: "", spans: [], delta: [], typed: [] });
      append(stray.delta, content.str, attributes);
      append(stray.typed, content.str, looks);
      stray.text += content.str;
      stray.spans.push([id.client, id.clock, length]);
    };
    const place = returned.get(String([id.client, id.clock]));
    if (place) {
      if (String(stray?.place) !== String(place)) stray = undefined;
      collect(place, attributes);
      continue;
    }
    // Typing just after the break can now follow the lead we put there. If the line moved,
    // keep the original anchor even while its former lead still sits between them.
    if (!deleted && before?.movedBy.length && !stray) {
      const line = leadLine(doc, before.char);
      if (line && typedAfter(doc, item, line)) {
        const movedBy = carried.filter(({ chars }) => isIn(chars, line));
        if (movedBy.length) before = { ...before, char: line, movedBy };
      }
    }
    // Typing that was out of place can have landed before this text by chance.
    const cause = deleted || transaction.local && !isOld ? undefined : [...before?.movedBy ?? [], ...between ? [between] : [], ...placed].find(({ stays, typing }) =>
      !stays(id, content.str.includes("\n") && attributes.id) && (!typing || !!stray || typedAfter(doc, item!, before!.char)));
    // A scene that moved there isn't typing. Two writers' scenes could follow each other forever.
    // Restorations can interleave the heading's break and letters. The text of a
    // discarded copy, or another writer's copy, is still an anchor for later typing.
    const returning = !!cause && cause === between && !transaction.local && (item.redone || !isMine(doc, item));
    // An edit above the first line can put a writer's own typing after the first break.
    // That typing still goes with the line. Its retired neighbors already lead to their copies.
    const wasMoved = !!cause && copies.some(copy => Y.isDeleted(copy, id) && (returning || !isIn(copy, before!.char)))
      && (!!item.redone || !leadLine(doc, [id.client, id.clock, length]));
    if (cause && (transaction.local || !wasMoved)) {
      // Whether a co-writer had seen the move that is undone now, and typed here on purpose, only they know.
      if (!isMine(doc, item) && (!transaction.local || cause === between && !wasMoved)) {
        // What co-writers typed in this writer's new line goes along with it. They leave it there, as below.
        if (stray?.text.includes("\n") && typedAfter(doc, item, end(stray))) {
          collect(stray.place, wasThere ? earlier : attributes);
          continue;
        }
        if (theirs || content.str.includes("\n")) theirs = last;
        known.set(id.client, Math.min(id.clock, known.get(id.client) ?? 0));
        stray = undefined;
        continue;
      }
      if (!stray && theirs && typedAfter(doc, item, theirs)) {
        theirs = last;
        continue;
      }
      theirs = undefined;
      // Unless its start was typed after that very character: on an empty line Yjs can put it behind the line break of the scene below.
      if (!stray) loose = cause === between && !typedAfter(doc, item, before!.char) ? cause : undefined;
      let { char } = before!;
      // A new line at the end of a line goes below what a co-writer has just typed there.
      if (!stray && content.str.includes("\n")) for (let next = Y.getItem(doc.ydoc.store, Y.createID(char[0], char[1])).right; next && !Y.compareIDs(next.id, item.rightOrigin); next = next.right)
        if (next.content instanceof Y.ContentString && (next.deleted ? Y.isDeleted(cause.chars, next.id) : cause === between)) {
          if (next.content.str.includes("\n")) break;
          char = [next.id.client, next.id.clock + next.length - 1, 1];
        }
      // A relay can deliver the deletion of an old type before its replacement. If the replacement arrived
      // with the move, the earlier snapshot has a momentary gap. Keep the fields on that very same line.
      const typed = !earlier.type && attributes.type && earlier.id && earlier.id === attributes.id && content.str.includes("\n")
        ? attributes : earlier;
      collect(cause.place ?? follow(doc, [char]).find(({ live }) => live)?.to, typed);
      continue;
    }
    stray = theirs = undefined;
    // Text in the middle of what Undo restored was in it before.
    if (loose && !wasThere && Y.isDeleted(loose.copy, id)) strays.pop();
    loose = undefined;
    if (wasThere) {
      const isNewLine = content.str.includes("\n") && !earlier.soft;
      before = { char: last, paragraphId: isNewLine ? String(earlier.id) : before?.paragraphId ?? "",
        movedBy: deleted || item.redone ? carried.filter(({ chars }) => isIn(chars, last)) : [] };
      between = undefined;
    } else if (before && !item.redone) between ??= carried.find(({ copy }) => Y.isDeleted(copy, id));
  }
  return strays;
}

/**
 * What this writer typed at the end of a line while a co-writer, who hadn't seen it, put new lines there. Yjs can leave
 * it behind them, at the end of the last one. It goes before them.
 */
function typedBehind(doc: ScreenplayDoc, { beforeState, deleteSet }: Y.Transaction): Carried[] {
  const isNew = ({ client, clock }: Y.ID) => clock >= (beforeState.get(client) ?? 0);
  const found: { place: MoveSpan; behind: MoveSpan[]; lines?: number; isOwn: boolean; isLineEnd: boolean }[] = [];
  let last: MoveSpan | undefined, open: typeof found[number] | undefined, until: Y.ID | null | undefined;
  for (let item = doc.body._start; item; item = item.right) {
    const { id, content, deleted, length } = item, { client, clock } = id;
    // What had come between a new line and the text it was put before, its writer hadn't seen.
    if (until?.client === client && clock <= until.clock && until.clock < clock + length) until = isNew(id) ? item.rightOrigin : undefined;
    if (!(content instanceof Y.ContentString)) continue;
    const isBreak = content.str.includes("\n"), end: MoveSpan = [client, clock + length - 1, 1];
    if (deleted) {
      // The line is gone, not only the end of it.
      if (isBreak && Y.isDeleted(deleteSet, id)) last = undefined;
    } else if (!isNew(id)) {
      const isOwn = isMine(doc, item);
      if (open && isBreak) open.isLineEnd = true;
      // This writer's lines below it go along, unless a co-writer has written there.
      if (until !== undefined && (isBreak || open!.lines !== undefined) && !(isOwn && open!.isOwn)) {
        open!.behind.splice(open!.lines ?? Infinity);
        until = undefined;
      }
      if (until === undefined) [last, open] = [end, undefined];
      else {
        if (isBreak) open!.lines ??= open!.behind.length;
        open!.behind.push([client, clock, length]);
        open!.isOwn ||= isOwn;
      }
    } else if (last && until === undefined) {
      if (!isBreak) last = end;
      else {
        until = item.rightOrigin;
        if (!open) found.push(open = { place: last, behind: [], isOwn: false, isLineEnd: false });
      }
    }
  }
  if (open) open.isLineEnd = true;
  return found.filter(({ isOwn, isLineEnd }) => isOwn && isLineEnd).map(({ place, behind }) => {
    const typed = deleteSetOf(behind), none = deleteSetOf([]);
    return { place, chars: none, copy: none, stays: id => !Y.isDeleted(typed, id) };
  });
}

/** During observers, evaluate newly received records against the current body, including collected source items. */
export function strandedByMove(doc: ScreenplayDoc, transaction: Y.Transaction, unwanted: readonly Unwanted[] = []): StructuralMoveConflict[] {
  const moves = transaction.local ? [] : newMoves(doc, transaction);
  const carried = moves.filter(move => !move.restored).map(({ known, chars, copy = [], typing }): Carried => ({
    stays: ({ client, clock }) => clock < (known.get(client) ?? 0), chars: deleteSetOf(chars), copy: deleteSetOf(typing ? [] : copy), typing,
  }));
  // A local Undo copy can still hold typing. Move it to the matching letters in
  // the other writer's restoration before discarding the doubled text.
  const retiring = retiredCopies(doc, moves, unwanted);
  if (retiring.clients.size) carried.push({ chars: retiring, copy: deleteSetOf([]), typing: true, stays: id => Y.isDeleted(retiring, id) });
  // Only new lines leave typing behind. A co-writer's letters skip the look through all the text.
  if (!transaction.local && touchesIds(transaction, doc.body)) carried.push(...typedBehind(doc, transaction));
  if (!carried.length) return [];
  const conflicts = straysOf(doc, transaction, carried).map((stray): StructuralMoveConflict => {
    const paragraphId = stray.place ? doc.positionAt(indexAfter(doc, stray.place))?.paragraphId ?? "" : stray.paragraphId;
    const lines = doc.paragraphs(), at = lines.findIndex(line => [line, ...omittedParagraphs(line)].some(({ id }) => id === paragraphId));
    const heading = lines.slice(0, at + 1).findLast(({ type }) => type === "sceneHeading" || type === "section");
    const named = heading && (omittedParagraphs(heading)[0] ?? heading);
    const id = stray.spans[0]!.slice(0, 2).join("-"), sceneId = heading?.sceneId ?? heading?.id ?? "";
    return { ...stray, id, paragraphId, sceneId, heading: plainText(named?.runs ?? []) };
  });
  const ranges = locateRanges(doc, transaction, conflicts);
  return conflicts.filter(conflict => ranges.has(conflict) && (conflict.place || ranges.get(conflict)!.paragraphId !== conflict.paragraphId));
}

/** Where these characters are in the text, in order. Deleted ones are left out. */
export function rangesOf(doc: ScreenplayDoc, spans: readonly MoveSpan[]): { start: number; end: number }[] {
  const wanted = deleteSetOf(spans), ranges: { start: number; end: number }[] = [];
  // Yjs splits the text where the spans begin and end.
  doc.ydoc.transact(transaction => Y.iterateDeletedStructs(transaction, wanted, () => {}));
  for (let item = doc.body._start, start = 0; item; item = item.right) if (!item.deleted && item.countable) {
    const end = start + item.length, last = ranges.at(-1);
    if (Y.isDeleted(wanted, item.id)) last?.end === start ? last.end = end : ranges.push({ start, end });
    start = end;
  }
  return ranges;
}

/** The attributes of each of these texts, if it is in the script. Not its IDs: the second copy of a line has others. */
export function looksOf(doc: ScreenplayDoc, spans: readonly MoveSpan[]): Record<string, unknown>[] {
  const items = spans.map(([client, clock]) => Y.getItem(doc.ydoc.store, Y.createID(client, clock)));
  const looks = new Map(items.map(item => [item, {}])), attributes: Record<string, unknown> = {};
  for (let item = spans.length ? doc.body._start : null; item; item = item.right) if (!item.deleted) {
    if (item.content instanceof Y.ContentFormat) format(attributes, item.content);
    else if (looks.has(item)) {
      const { id, sceneId, ...rest } = attributes;
      looks.set(item, rest);
    }
  }
  return items.map(item => looks.get(item)!);
}

export function deleteCharacters(doc: ScreenplayDoc, spans: readonly MoveSpan[]): void {
  for (const { start, end } of rangesOf(doc, spans).reverse()) doc.body.delete(start, end - start);
}

/** Take these texts, listed in the order of the script, out and put each after its `place`. */
export function putInPlace(doc: ScreenplayDoc, transaction: Y.Transaction, strays: readonly Stray[]): void {
  const { chars, copy } = movedBy(doc, () => {
    deleteCharacters(doc, strays.flatMap(({ spans }) => spans));
    let last: MoveSpan | undefined, at = 0;
    for (const { place, text, typed } of strays) {
      if (String(place) !== String(last)) at = indexAfter(doc, last = place!);
      doc.body.applyDelta([{ retain: at }, ...structuredClone(typed)]);
      at += text.length;
    }
  });
  for (const [from, to] of pair(chars, copy)) lead(transaction, from, to);
}

/** A co-writer can have typed the proposed anchor into these very lines. Following it would make each writer
 * move their text after the other's on every update. Check the original insertion point even after a move or Undo. */
function anchoredInSelf(doc: ScreenplayDoc, { place, spans }: Stray): boolean {
  const { store } = doc.ydoc, own = deleteSetOf(spans);
  // A co-writer's app may have just put the anchor there as the end of several words or lines. What counts is where they start.
  const put = recordedMoves(doc).findLast(({ typing, copy }) => typing && copy && isIn(deleteSetOf(copy), place!)), run = deleteSetOf(put?.copy ?? []);
  let item = Y.getItem(store, Y.createID(place![0], place![1]));
  while (item.origin) {
    const { origin } = item, at = follow(doc, [[origin.client, origin.clock, 1]])[0];
    item = Y.getItem(store, origin);
    // Yjs forgets what a deleted item was, so a deleted marker looks like deleted text. Neither is an anchor.
    if (item.content instanceof Y.ContentFormat || !at?.live) continue;
    if (isIn(own, at.to)) return true;
    if (!isIn(run, at.to)) break;
  }
  return false;
}

/**
 * Put text that a move left behind after the character it was typed after. Only the writer who typed it does this. If
 * someone moved that text along with another scene at the same moment, or text that this writer deleted, that copy goes.
 * Returns what went where.
 */
export function placeTyping(doc: ScreenplayDoc, conflicts: readonly StructuralMoveConflict[], unwanted: readonly Unwanted[] = []): MoveKnowledge[] {
  const kept = unwanted.length ? recordMove(doc, () => deleteCharacters(doc, unwanted.map(([copy]) => copy)), true,
    () => unwanted.flatMap(([copy, kept]): Pair[] => kept ? [[copy, kept]] : [])) : undefined;
  if (unwanted.length) doc.reclaimRestoredIds(unwanted);
  const ranges = doc.ydoc.transact(transaction => locateRanges(doc, transaction, conflicts));
  // Moves that came while part of the script was missing can each have a place for one text. It goes to the last of them.
  let taken = Y.createDeleteSet();
  const once = new Set(conflicts.toReversed().filter(({ place, spans }) => {
    if (!place || spans.some(([client, clock, length]) => taken.clients.get(client)?.some(({ clock: at, len }) => at < clock + length && clock < at + len))) return false;
    taken = Y.mergeDeleteSets([taken, deleteSetOf(spans)]);
    return true;
  }));
  const placed = [...ranges.keys()].filter(stray => once.has(stray) && follow(doc, [stray.place!])[0]!.live && !anchoredInSelf(doc, stray));
  const put = placed.length ? recordMove(doc, transaction => putInPlace(doc, transaction, placed), true) : undefined;
  return [kept, put].filter(move => !!move);
}

/** Text that is about to be collected, as it was, and where to put it. */
export interface LostText { from: MoveSpan; place: MoveSpan; delta: Delta }

export function lostText(doc: ScreenplayDoc, transaction: Y.Transaction, lost: readonly Pair[]): LostText[] {
  const places = new Map(lost.map(([from, place]) => [String(from), place])), texts: LostText[] = [], attributes: Record<string, unknown> = {};
  for (const [from] of lost) Y.iterateDeletedStructs(transaction, deleteSetOf([from]), () => {});
  for (let item = doc.body._start; item; item = item.right) if (!item.deleted || Y.isDeleted(transaction.deleteSet, item.id)) {
    const { id, content } = item, from: MoveSpan = [id.client, id.clock, item.length], place = places.get(String(from));
    if (content instanceof Y.ContentFormat) format(attributes, content);
    if (place && content instanceof Y.ContentString) texts.push({ from, place, delta: { insert: content.str, attributes: { ...attributes, ...attributes.id ? idsOf(doc, place, attributes) : {} } } });
  }
  return texts;
}

/** The IDs that a line break was written with, for as long as Undo keeps them. The second copy of a line has another one. */
function idsOf(doc: ScreenplayDoc, [client, clock]: MoveSpan, copy: Record<string, unknown>): Record<string, unknown> {
  const structs = doc.ydoc.store.clients.get(client)!, ids: Record<string, unknown> = {};
  for (let index = Y.findIndexSS(structs, clock) - 1, item = structs[index]; item instanceof Y.Item && item.content instanceof Y.ContentFormat; item = structs[--index]) {
    // Null ends a heading's scene ID. Looking past it puts that ID on the action below.
    const { key, value } = item.content;
    if ((key === "id" || key === "sceneId") && !(key in ids)) ids[key] = value;
  }
  // A line that was made a heading later has its own ID as its scene ID. The copy's scene ID was named after the copy.
  if (ids.id && !("sceneId" in ids) && copy.sceneId === copy.id) ids.sceneId = ids.id;
  return ids;
}

/** Put text where its other copy was. Returns what became what, for each of the two. */
export function putBack(doc: ScreenplayDoc, lost: readonly LostText[]): Pair[][] {
  const texts = new Map(lost.map(text => [String(text.place.slice(0, 2)), text])), found: { at: number; text: LostText }[] = [];
  doc.ydoc.transact(transaction => { for (const { place } of lost) Y.iterateDeletedStructs(transaction, deleteSetOf([place]), () => {}); });
  for (let item = doc.body._start, at = 0; item; item = item.right) {
    const text = texts.get(`${item.id.client},${item.id.clock}`);
    if (text) found.push({ at, text }), at += text.place[2];
    else if (!item.deleted && item.countable) at += item.length;
  }
  const put = found.flatMap(({ at, text }) => {
    doc.body.applyDelta([{ retain: at }, text.delta]);
    return pair([text.place], textAt(doc, at, text.place[2])).map(([place, to]) => ({ place, to, from: partOf(text.from, text.place, place) }));
  });
  return [put.map(({ place, to }): Pair => [place, to]), put.flatMap(({ from, place, to }): Pair[] => String(from) === String(place) ? [] : [[from, to]])];
}

/** Where the text of each notice is, in the order of the script, if it is still together and as it was left. */
function locateRanges(doc: ScreenplayDoc, transaction: Y.Transaction, conflicts: readonly StructuralMoveConflict[]): Map<StructuralMoveConflict, Range> {
  const texts = conflicts.map(conflict => ({ conflict, own: deleteSetOf(conflict.spans) })), ranges = new Map<StructuralMoveConflict, Range>();
  const attributes: Record<string, unknown> = {};
  let at = 0, paragraphId = "";
  // Yjs splits the text where the spans begin and end.
  for (const { own } of texts) Y.iterateDeletedStructs(transaction, own, () => {});
  for (let item = texts.length ? doc.body._start : null; item; item = item.right) if (!item.deleted) {
    const { id, content, length } = item;
    if (content instanceof Y.ContentFormat) format(attributes, content);
    if (!(content instanceof Y.ContentString)) continue;
    for (const { conflict, own } of texts) if (Y.isDeleted(own, id)) {
      const range = ranges.get(conflict) ?? { start: at, length: 0, paragraphId, delta: [] };
      if (at !== range.start + range.length) continue;
      append(range.delta, content.str, attributes);
      range.length += length;
      ranges.set(conflict, range);
    }
    if (content.str.includes("\n") && !attributes.soft) paragraphId = String(attributes.id);
    at += length;
  }
  for (const [conflict, { length, delta }] of ranges)
    if (length !== conflict.text.length || signature(delta) !== signature(conflict.delta)) ranges.delete(conflict);
  return ranges;
}

/** The notices whose text is still as it was left, and not back in its line. */
export function refreshStrandedMoves(doc: ScreenplayDoc, conflicts: StructuralMoveConflict[], transaction: Y.Transaction): StructuralMoveConflict[] {
  const ranges = locateRanges(doc, transaction, conflicts);
  return conflicts.filter(conflict => ranges.has(conflict) && ranges.get(conflict)!.paragraphId !== conflict.paragraphId);
}

export function strandedMoveRange(doc: ScreenplayDoc, conflict: StructuralMoveConflict): { start: number; length: number } | undefined {
  const range = doc.ydoc.transact(transaction => locateRanges(doc, transaction, [conflict])).get(conflict);
  if (range && range.paragraphId !== conflict.paragraphId) return { start: range.start, length: range.length };
}

export function structuralMoveScene(doc: ScreenplayDoc, conflict: StructuralMoveConflict): { headingId?: string; reason?: string } {
  const scene = doc.scenes().find(scene => scene.sceneId === conflict.sceneId);
  if (scene) return { headingId: scene.headingId };
  if (doc.has(conflict.sceneId) && doc.paragraph(conflict.sceneId).type === "section") return { headingId: conflict.sceneId };
  return { reason: "The source scene or section no longer exists." };
}
