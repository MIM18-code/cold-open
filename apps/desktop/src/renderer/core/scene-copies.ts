import {
  follow, joinSpans, pair, movableScenes, partOf, recordedMoves, textAt,
  type MoveSpan, type Paragraph, type ScreenplayDoc, type Unwanted,
} from "@screenplay/engine";
import type { DocumentSession } from "./session.ts";

export interface WithdrawnMove { headingId: string; mover: number }

export interface SceneCopy {
  original: Paragraph[];
  copy: Paragraph[];
  identical: boolean;
}

const contents = (lines: Paragraph[]) => JSON.stringify(lines.map(({ id, sceneId, ...line }) => line));

/** The two scenes as they stand now, including edits made since their moves. */
export function sceneCopies(doc: ScreenplayDoc): SceneCopy[] {
  if (!doc.sceneCopies.size) return [];
  const paragraphs = doc.paragraphs(), blocks = new Map(movableScenes(paragraphs).map(block => [block.headingId, block]));
  const lines = (id: unknown) => {
    const block = typeof id === "string" && blocks.get(id);
    return block && paragraphs.slice(block.start, block.end);
  };
  return [...doc.sceneCopies].flatMap(([second, first]) => {
    const original = lines(first), copy = lines(second);
    return original && copy && first !== second ? [{ original, copy, identical: contents(original) === contents(copy) }] : [];
  });
}

/**
 * Only the writer of the extra copy may withdraw it. Both scenes must still consist of exactly the
 * characters the two moves copied from the very same source, down to the paragraph breaks and styles.
 */
export function withdrawCopies(session: DocumentSession, unwanted: Unwanted[]): WithdrawnMove[] {
  const { doc, undo } = session, scenes = sceneCopies(doc);
  const copies = scenes.filter(pair => pair.identical)
    .map(({ original, copy }) => ({ original, copy, headingId: original[0]!.id }));
  // Three writers can move the same scene. If the first version was edited,
  // the other two may still match. Keep the earlier one in script order, as
  // we would if just those two moves had arrived.
  const others = scenes.filter(pair => !pair.identical);
  if (others.length > 1) {
    const first = new Map<string, Paragraph[]>();
    const start = ({ copy }: SceneCopy) => doc.range(copy[0]!.id).start;
    for (const { original, copy } of others.sort((a, b) => start(a) - start(b))) {
      const headingId = original[0]!.id, key = JSON.stringify(headingId) + contents(copy);
      const earlier = first.get(key);
      if (earlier) copies.push({ original: earlier, copy, headingId });
      else first.set(key, copy);
    }
  }
  if (!copies.length || doc.lead()) return [];
  const moves = recordedMoves(doc, true).filter(m => m.copy && !m.typing && !m.restored);
  const current = (lines: Paragraph[]) => {
    const start = doc.range(lines[0]!.id).start - 1, end = doc.range(lines.at(-1)!.id).end;
    return joinSpans(textAt(doc, start, end - start));
  };
  // Follow only whole copies. Matching words alone could also describe two scenes the writer intentionally duplicated.
  const byCopy = new Map(moves.map(move => [String(move.copy), move]));
  const chain = (spans: MoveSpan[]) => {
    let next = String(spans);
    const seen = new Set<string>(), path: typeof moves = [];
    while (byCopy.has(next)) {
      if (seen.has(next)) return [];
      seen.add(next);
      const move = byCopy.get(next)!;
      path.push(move);
      next = String(move.chars);
    }
    return path;
  };
  // A third writer may cut words before either move arrives. Only accept shortened
  // copies if every remaining letter belongs to the same move and the very same
  // original characters survived in both. A new letter or a moved fragment disqualifies it.
  const shortened = (spans: MoveSpan[]) => {
    const first = spans[0];
    if (!first) return;
    const move = moves.find(m => m.copy?.[0]?.[0] === first[0] && m.copy[0][1] === first[1]);
    if (!move?.copy) return;
    const kept: MoveSpan[] = [], originals: MoveSpan[] = [];
    for (const [source, copy] of pair(move.chars, move.copy)) {
      for (const { from, to, live } of follow(doc, [copy])) {
        if (String(from) !== String(to)) return;
        if (!live) {
          // A cut made in this copy has its own Undo. Retiring that copy could
          // bring the words back twice if the other writer also undoes a cut.
          const [writer, clock, size] = from;
          if (doc.localCuts.clients.get(writer)?.some(r => r.clock < clock + size && r.clock + r.len > clock)) return;
          continue;
        }
        kept.push(from);
        originals.push(partOf(source, copy, from));
      }
    }
    if (String(joinSpans(kept)) === String(spans)) return { move, originals: String(joinSpans(originals)) };
  };
  // Pending cuts take effect just after this comparison. Do not discard a matching
  // scene when the text in the other one is about to change.
  const beingCut = (spans: MoveSpan[]) => unwanted.some(([[writer, start, length], kept]) =>
    !kept && spans.some(([client, clock, size]) => client === writer && start < clock + size && clock < start + length));
  const retired: WithdrawnMove[] = [];
  for (const { original, copy, headingId } of copies) {
    const extra = current(copy), first = current(original);
    if (beingCut(first) || beingCut(extra)) continue;
    const mine = chain(extra), theirs = chain(first);
    if (!mine.length && !theirs.length) {
      const a = shortened(extra), b = shortened(first);
      if (!a || !b || a.originals !== b.originals) continue;
      mine.push(a.move);
      theirs.push(b.move);
    }
    const sources = new Map(theirs.map(move => [String(move.chars), move]));
    const fork = mine.findIndex(move => sources.has(String(move.chars)));
    if (fork < 0) continue;
    const own = mine[fork]!, other = sources.get(String(own.chars))!;
    if (own.mover === other.mover || (own.known.get(other.mover) ?? 0) > other.at ||
        (other.known.get(own.mover) ?? 0) > own.at || !undo.withdrawMoves(mine.slice(0, fork + 1))) continue;
    unwanted.push(...pair(extra, first));
    for (const { mover } of mine.slice(0, fork + 1)) retired.push({ headingId, mover });
    doc.sceneCopies.delete(copy[0]!.id);
  }
  return retired;
}
