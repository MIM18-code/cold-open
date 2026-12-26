// What the script reads without any of the pending changes, straight from the Yjs list. Deleted characters keep their
// place in it, so this needs none of the positions that a decision works with, and shows whether one went right.
import { joinSpans, newId, plainText, textAt, type BodyFragment, type Paragraph, type ScreenplayDoc } from "@screenplay/engine";
import * as Y from "yjs";

import { absorbLead, character, edits, isPending, isSources, spots, type Change, type Source } from "./model.ts";

/** Characters that got new IDs, in reading order. `from` is empty for text that is new and no change under review. */
interface Trace { from: Source[]; to: Source[]; why: number }
/** Undo or tidying at the same place; put elsewhere by a move or a rejection; new text that was accepted; and that its writer took back. */
export const SAME = 0, HOME = 1, OVER = 2, GONE = 3;
/** SHARED: two writers had changes in this review. SETTLED: a scene moved for good, so the order of the script can't tell. */
export const TRACE = "trackChanges.trace.", SHARED = TRACE + "shared", SETTLED = TRACE + "settled";
export const traces = (doc: ScreenplayDoc) => ([...doc.meta] as [string, Trace | null][]).filter((entry): entry is [string, Trace] =>
  entry[0].startsWith(TRACE) && isSources(entry[1]?.from) && isSources(entry[1].to));

export { textAt };

/** Joins spans with nothing of the script between them. Each key press also writes a record, which takes up IDs. */
export function joinTyped(doc: ScreenplayDoc, spans: Source[]): Source[] {
  const list: Source[] = [];
  for (const [client, clock, length] of joinSpans(spans)) {
    const last = list.at(-1);
    let end = last?.[0] === client && clock < Y.getState(doc.ydoc.store, client) ? last[1] + last[2] : Infinity;
    for (let item: Y.Item; end < clock && (item = Y.getItem(doc.ydoc.store, Y.createID(client, end))).parent !== doc.body;) end = item.id.clock + item.length;
    if (end === clock) last![2] = clock + length - last![1];
    else list.push([client, clock, length]);
  }
  return list;
}

/** Note that the text with the IDs `from` is now at an index, or has the IDs `to`. */
export function trace(doc: ScreenplayDoc, from: Source[], to: number | Source[], why: number): void {
  if (typeof to === "number") to = textAt(doc, to, from.reduce((sum, [, , length]) => sum + length, 0));
  if (from.length) doc.meta.set(TRACE + newId(), { from, to, why });
}
/** Note text that is no change under review, such as what is written while Track Changes is off. */
export function traceNew(doc: ScreenplayDoc, text: Source[], writer = "", why = SAME): void {
  const key = `${TRACE}${writer}.${why}`, { to = [] } = (doc.meta.get(key) ?? {}) as Partial<Trace>;
  if (text.length) doc.meta.set(key, { from: [], to: joinTyped(doc, [...to, ...text]), why });
}
/** What each Undo and Redo of this window restored: from its new characters to the ones it brought back. */
const restored = new WeakMap<ScreenplayDoc, { clock: number; length: number; old: Y.ID; led: boolean }[]>();
/** Only the window that did an Undo or Redo knows which characters came back. One record has the ones in the script or in a change. */
export function traceUndo(doc: ScreenplayDoc, tx: Y.Transaction, list: readonly Change[]): void {
  const mine = doc.ydoc.clientID, back = restored.get(doc) ?? [], found: typeof back = [], from: Source[] = [], to: Source[] = [];
  for (let item = doc.body._start; item; item = item.right) if (item.redone?.client === mine && item.redone.clock >= (tx.beforeState.get(mine) ?? 0) && item.countable)
    found.push({ clock: item.redone.clock, length: item.length, old: item.id, led: Y.isDeleted(tx.deleteSet, item.id) });
  // Undo of a move also leads from what it takes out to what it restores. That was deleted before.
  for (const link of found.sort((a, b) => a.clock - b.clock || Number(a.led) - Number(b.led)))
    if (!link.led || !back.length || link.clock >= back.at(-1)!.clock + back.at(-1)!.length) back.push(link);
  restored.set(doc, back);
  if (!isPending(doc) && !traces(doc).length) return;
  const used = [...list.flatMap(c => [...c.sources ?? [], ...c.written ?? []]), ...traces(doc).flatMap(([key, t]) => key === TRACE + mine ? [] : t.from)];
  for (const [client, clock, length] of [...textAt(doc, 0, Infinity), ...used]) for (let at = clock, size = 0; at < clock + length; at += size) {
    size = clock + length - at;
    let first = Y.createID(client, at);
    while (first.client === mine) {
      let low = 0, high = back.length;
      while (low < high) if (back[(low + high) >> 1]!.clock <= first.clock) low = ((low + high) >> 1) + 1; else high = (low + high) >> 1;
      const link = back[low - 1], offset = link ? first.clock - link.clock : 0;
      if (back[low]) size = Math.min(size, back[low]!.clock - first.clock);
      if (!link || offset >= link.length) break;
      size = Math.min(size, link.length - offset);
      first = Y.createID(link.old.client, link.old.clock + offset);
    }
    if (first.client !== client || first.clock !== at) from.push([first.client, first.clock, size]), to.push([client, at, size]);
  }
  if (from.length) doc.meta.set(TRACE + mine, { from, to, why: SAME });
}

/** One entry for each character, with the paragraph ID in that of a line break. */
const letters = ({ runs, paragraphs }: { runs: BodyFragment["runs"]; paragraphs: readonly Paragraph[] }) => [...plainText(runs).split(""),
  ...paragraphs.flatMap(p => ["\n" + p.id, ...plainText(p.runs).split("")])];

/** Of a copy, which it may tidy. Undefined when it can't tell: in a draft restored from another file, and with some changes from an earlier version. */
export function original(doc: ScreenplayDoc): { script: string; misplaced: number } | undefined {
  absorbLead(doc);
  const spot = spots(doc), at = (spans: readonly Source[] = []) => spans.flatMap(([client, clock, length]) =>
    Array.from({ length: clock + length <= Y.getState(doc.ydoc.store, client) ? length : 0 }, (_, i) => spot(Y.createID(client, clock + i)) ?? []).flat());
  /** Where a character was before, and where all are whose place there is the one in the script without the changes. */
  const before = new Map<number, number>(), moved = new Set<number>();
  /** Whose first place is not in the script without the changes, or already listed. */
  const done = new Set<number>(), settled = doc.meta.has(SETTLED), pending = settled || isPending(doc);
  // A competing move can link a discarded copy to the surviving one (SAME) as well as the source
  // to that same survivor (HOME). Its original place comes from HOME, regardless of arrival order.
  const links = traces(doc).sort(([, a], [, b]) => Number(b.why === HOME) - Number(a.why === HOME))
    .map(([, { from, to, why }]) => ({ a: at(from), b: at(to), why, from }));
  if (links.some(({ a, b, from }) => from.length && a.length !== b.length)) return;
  const first = (spot: number): number => before.has(spot) ? first(before.get(spot)!) : spot;
  for (const { a, b, why } of links) b.forEach((spot, i) => {
    if (a[i] === undefined || before.has(spot) || first(a[i]) === spot) return;
    before.set(spot, a[i]);
    if (why === HOME && pending) moved.add(spot);
  });
  /** What is in the script, or comes back. */
  const letter = new Map<number, string>(), back = new Set<number>(), added = new Set<number>();
  const script = letters({ runs: [], paragraphs: doc.paragraphs() }), live = at(textAt(doc, 0, script.length));
  live.forEach((spot, i) => letter.set(spot, script[i]!));
  const here = new Set([...letter.keys()].map(first));
  for (const { a, b, why } of links) if (!a.length) for (const spot of b) if (why === GONE ? !here.has(first(spot)) : why === OVER || !before.has(spot)) done.add(first(spot));
  for (const c of edits(doc)) {
    const words = c.kept ? [] : letters(c.removed), gone = c.kept ? [] : at(c.sources);
    if (gone.length !== words.length || c.added && !c.written && !c.range && !character(c.start)) return;
    gone.forEach((spot, i) => { if (!here.has(first(spot))) back.add(spot), letter.set(spot, words[i]!); });
    // The released version doesn't list what was written. When that is deleted, it is all between the ends but what it replaced.
    const [from = 0, to = -1] = c.added && !c.written && !c.range ? [c.start, c.end].map(key => spot(character(key)) ?? 0) : [];
    for (let spot = from; spot <= to; spot++) if (!gone.includes(spot)) done.add(first(spot)), added.add(spot);
    for (const spot of at([...c.written ?? [], ...c.range ? textAt(doc, c.range.from, c.range.to - c.range.from) : []])) done.add(first(spot)), added.add(spot);
  }

  const goes = (spot: number): boolean => moved.has(spot) || before.has(spot) && goes(before.get(spot)!);
  const place = (spot: number): number => goes(spot) ? place(before.get(spot)!) : spot;
  // What was written or deleted beside a character that moved goes with it.
  const hosts = new Map<number, number>();
  for (let item = doc.body._start, start = 0; item; start += item.length, item = item.right) for (let i = 0; i < item.length; i++) {
    const host = goes(start + i) ? start + i : hosts.get(i ? start + i - 1 : spot(item.origin ?? undefined) ?? -1);
    if (host !== undefined) hosts.set(start + i, host);
  }
  const order = [...letter.keys()].map(spot => ({ spot, to: place(hosts.get(spot) ?? spot) }))
    .sort((a, b) => a.to - b.to || a.spot - b.spot).flatMap(({ spot }) => done.has(first(spot)) ? [] : (done.add(first(spot)), spot));
  // What follows a letter in a line follows it in the original too, but for what is new or deleted.
  const rank = new Map(order.filter(spot => !back.has(spot)).map((spot, i) => [spot, i])), old = live.filter(spot => rank.has(spot) || letter.get(spot)![1]);
  // Text of the original doesn't belong behind the words of an accepted line.
  const strange = (spot: number, last: number) => !added.has(last) && live[live.indexOf(spot) - 1] !== last;
  const misplaced = old.filter((spot, i) => !letter.get(spot)![1] && i &&
    (rank.has(old[i - 1]!) ? rank.get(spot) !== rank.get(old[i - 1]!)! + 1 : strange(spot, old[i - 1]!))).length;
  return { script: settled ? "" : order.map(spot => letter.get(spot)).join(""), misplaced };
}
