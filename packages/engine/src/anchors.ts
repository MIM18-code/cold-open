/**
 * One resolver for anchors kept as Yjs relative positions: Final Draft ScriptNotes and project notes both use it.
 * The relative positions follow the characters through splits, co-writers' edits and Undo, so they come first; the
 * stored paragraph IDs are only a hint for when the characters themselves are gone.
 */
import * as Y from "yjs";
import type { ScreenplayDoc, TextPosition } from "./doc.ts";
import { plainText, type Paragraph } from "./model.ts";
import { copiesOf } from "./move-knowledge.ts";

export interface TextAnchorRef {
  /** Encoded Y.RelativePosition of each end. */
  start: readonly number[];
  end: readonly number[];
  /** The text the anchor covered when it was made; empty for a zero-width anchor. */
  quote: string;
  /** The paragraphs the anchor was in when it was made or last moved. */
  startParagraph: string;
  endParagraph: string;
}
export interface ResolvedRange { from: TextPosition; to: TextPosition }

export const isClockId = (value: unknown): value is { client: number; clock: number } =>
  typeof value === "object" && value !== null && "client" in value && "clock" in value
  && Number.isSafeInteger(value.client) && (value.client as number) >= 0 && Number.isSafeInteger(value.clock) && (value.clock as number) >= 0;

/**
 * Meta keys that say what Undo made of a character something is anchored to: "pageLockMove:<client>:<clock>" (locked
 * pages had them first) holds the ID of the character Undo brought back in its place. recordAnchorMove writes each one
 * once, on the replica that ran the Undo, and nothing changes it. Each has a key of its own, so it never stands in the
 * way of undoing a change to the anchor itself.
 */
export const ANCHOR_MOVE = "pageLockMove:";
const moveKey = (id: Y.ID) => `${ANCHOR_MOVE}${id.client}:${id.clock}`;

/** An anchor as the character it stands for now: through every move Undo made of it (see ANCHOR_MOVE). */
export function movedAnchor(doc: ScreenplayDoc, position: Y.RelativePosition): Y.RelativePosition {
  let id = position.item;
  for (let guard = 0; id && guard < 1000; guard++) {
    const next = doc.meta.get(moveKey(id));
    if (!isClockId(next)) break;
    id = Y.createID(next.client, next.clock);
  }
  return !id || id === position.item ? position : onCharacter(position, id);
}
const onCharacter = (position: Y.RelativePosition, { client, clock }: { client: number; clock: number }): Y.RelativePosition =>
  Y.createRelativePositionFromJSON({ ...(Y.relativePositionToJSON(position) as object), item: { client, clock } });

/**
 * An anchor as the character it stands for now, through every writer's moves and Undos. It goes by the records in the
 * shared document and not by Yjs's own links (Item.redone), which depend on the order in which the changes came here.
 */
export function currentAnchor(doc: ScreenplayDoc, position: Y.RelativePosition): Y.RelativePosition {
  const waiting = [position], seen = new Set<string>();
  let gone: Y.RelativePosition | undefined;
  while (waiting.length) {
    const at = movedAnchor(doc, waiting.pop()!), id = at.item;
    if (!id || onLiveText(doc, at)) return at;
    if (seen.has(`${id.client} ${id.clock}`)) continue;
    seen.add(`${id.client} ${id.clock}`);
    const copies = copiesOf(doc, [id.client, id.clock, 1]);
    if (!copies.length) gone ??= at;
    waiting.push(...copies.reverse().map(([client, clock]) => onCharacter(at, { client, clock })));
  }
  return gone ?? position;
}

/**
 * After an Undo or Redo on this replica: if it brought back the anchored character, record which one it is now. Yjs
 * restores deleted text as new characters and links them to the old ones only on the replica that undid (Item.redone,
 * never synced or saved). Returns whether the anchor moved. Run it in a transaction that undo does not track.
 */
export function recordAnchorMove(doc: ScreenplayDoc, position: Y.RelativePosition): boolean {
  const store = doc.ydoc.store, from = movedAnchor(doc, position).item;
  if (!from || Y.getState(store, from.client) <= from.clock) return false;
  const first = Y.getItem(store, from);
  if (!(first instanceof Y.Item) || !first.deleted) return false;
  // Follow what Undo made of the character, as far as it goes.
  let id = from;
  for (let guard = 0; guard < 1000; guard++) {
    const item = Y.getItem(store, id);
    if (!(item instanceof Y.Item) || !item.deleted || !item.redone) break;
    id = Y.createID(item.redone.client, item.redone.clock + id.clock - item.id.clock);
  }
  if (id === from || Y.getState(store, id.client) <= id.clock) return false;
  const item = Y.getItem(store, id);
  if (!(item instanceof Y.Item) || item.deleted || item.parent !== doc.body) return false;
  doc.meta.set(moveKey(from), { client: id.client, clock: id.clock });
  return true;
}

/** recordAnchorMove for both ends of a text anchor. */
export function recordTextAnchorMoves(doc: ScreenplayDoc, anchor: Pick<TextAnchorRef, "start" | "end">): void {
  for (const end of [anchor.start, anchor.end]) {
    try { recordAnchorMove(doc, Y.decodeRelativePosition(Uint8Array.from(end))); } catch { /* A malformed anchor has nothing to follow. */ }
  }
}

/** Whether a relative position names a character still in the script, or the end of the body. */
function onLiveText(doc: ScreenplayDoc, relative: Y.RelativePosition): boolean {
  if (!relative.item) return true;
  try { return !(Y.getItem(doc.ydoc.store, relative.item) as Y.Item).deleted; } catch { return false; }
}

/** The script text between two positions: a paragraph's own text, or the body across paragraphs. */
export function textBetween(doc: ScreenplayDoc, from: TextPosition, to: TextPosition): string {
  if (from.paragraphId === to.paragraphId) return plainText(doc.paragraph(from.paragraphId).runs).slice(from.offset, to.offset);
  return doc.body.toString().slice(doc.bodyIndex(from), doc.bodyIndex(to));
}

const lineBreaks = (text: string) => text.split("\n").length - 1;
/** The text now between two ends is the quote, or spans no more line breaks than the quote did. */
const withinBreaks = (now: string, quote: string) => now === quote || lineBreaks(now) <= lineBreaks(quote);

/** The paragraphs of the scene that holds this one: from its heading (or the start) to the next heading. */
export function sceneAround(doc: ScreenplayDoc, paragraphId: string): readonly Paragraph[] {
  const paragraphs = doc.paragraphs(), at = doc.indexOf(paragraphId);
  let start = at, end = at + 1;
  while (start > 0 && paragraphs[start]!.type !== "sceneHeading") start--;
  while (end < paragraphs.length && paragraphs[end]!.type !== "sceneHeading") end++;
  return paragraphs.slice(start, end);
}

/**
 * Where an anchor is now, or null when it can't be placed without guessing. In order:
 * 1. Both relative positions on live text, whatever paragraph they are in now, in order. Accepted in one paragraph,
 *    however many the anchor spanned before and even if the words between them were edited. Across paragraphs,
 *    accepted when the text between them is the quote, or spans no more line breaks than the quote (words edited, a
 *    split undone), never more (a paragraph a co-writer added inside). A zero-width anchor needs the two to coincide.
 *    A split, a co-writer's split or an Undo moves the words, and the anchor goes with them.
 * 2. Both positions still in the stored paragraphs: accepted even if the words were edited.
 * 3. The exact quote, once in the stored paragraph, else once in its scene. Two matches are refused.
 * Callers add their own last resort after a null.
 */
export function resolveTextAnchor(doc: ScreenplayDoc, anchor: TextAnchorRef): ResolvedRange | null {
  try {
    const [start, end] = [anchor.start, anchor.end].map(side => currentAnchor(doc, Y.decodeRelativePosition(Uint8Array.from(side)))) as [Y.RelativePosition, Y.RelativePosition];
    const [a, b] = [start, end].map(at => Y.createAbsolutePositionFromRelativePosition(at, doc.ydoc, false));
    if (a?.type === doc.body && b?.type === doc.body && b.index >= a.index) {
      const from = doc.positionAt(a.index), to = doc.positionAt(b.index);
      if (from && to) {
        const live = onLiveText(doc, start) && onLiveText(doc, end);
        if (live && (anchor.quote
          // In order in one paragraph, however many the anchor spanned before (Undo of a split, a join) and even if
          // the words were edited. Across paragraphs: the exact quote, or edited words over no more line breaks than
          // the quote has, so a range can keep its size or shrink but never take in a paragraph a co-writer added.
          ? b.index > a.index && (from.paragraphId === to.paragraphId || withinBreaks(textBetween(doc, from, to), anchor.quote))
          : a.index === b.index)) return { from, to };
        if (from.paragraphId === anchor.startParagraph && to.paragraphId === anchor.endParagraph && (b.index > a.index || !anchor.quote)) {
          // Without the last character of the line, which it was tied to, it is still at the end of the line.
          if (!anchor.quote && start.assoc < 0) from.offset = to.offset = plainText(doc.paragraph(from.paragraphId).runs).length;
          return { from, to };
        }
      }
    }
  } catch { /* Malformed or obsolete positions fall through; resolving never changes the document. */ }
  if (!anchor.quote || anchor.startParagraph !== anchor.endParagraph || !doc.has(anchor.startParagraph)) return null;
  // A scene move deletes and reinserts the characters, so the positions no longer follow them.
  const text = plainText(doc.paragraph(anchor.startParagraph).runs), at = text.indexOf(anchor.quote);
  const span = (paragraphId: string, offset: number): ResolvedRange => ({ from: { paragraphId, offset }, to: { paragraphId, offset: offset + anchor.quote.length } });
  if (at >= 0) return text.indexOf(anchor.quote, at + 1) < 0 ? span(anchor.startParagraph, at) : null;
  const hits: TextPosition[] = [];
  for (const p of sceneAround(doc, anchor.startParagraph)) {
    const words = plainText(p.runs);
    for (let i = words.indexOf(anchor.quote); i >= 0 && hits.length < 2; i = words.indexOf(anchor.quote, i + 1)) hits.push({ paragraphId: p.id, offset: i });
  }
  return hits.length === 1 ? span(hits[0]!.paragraphId, hits[0]!.offset) : null;
}
