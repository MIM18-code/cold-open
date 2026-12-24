import { joinSpans, pair, recordedMoves, sceneBlocks, textAt, type Paragraph, type ScreenplayDoc, type Unwanted } from "@screenplay/engine";
import type { DocumentSession } from "./session.ts";

export interface SceneCopy {
  original: Paragraph[];
  copy: Paragraph[];
  identical: boolean;
}

const contents = (lines: Paragraph[]) => JSON.stringify(lines.map(({ id, sceneId, ...line }) => line));

/** The two scenes as they stand now, including edits made since their moves. */
export function sceneCopies(doc: ScreenplayDoc): SceneCopy[] {
  if (!doc.sceneCopies.size) return [];
  const paragraphs = doc.paragraphs(), blocks = new Map(sceneBlocks(paragraphs).map(block => [block.headingId, block]));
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
export function withdrawCopies(session: DocumentSession, unwanted: Unwanted[]): string[] {
  const { doc, undo } = session, copies = sceneCopies(doc).filter(pair => pair.identical);
  if (!copies.length || doc.lead()) return [];
  const moves = recordedMoves(doc, true).filter(m => m.copy && !m.typing && !m.restored);
  const moved = (lines: Paragraph[]) => {
    const start = doc.range(lines[0]!.id).start - 1, end = doc.range(lines.at(-1)!.id).end;
    const chars = joinSpans(textAt(doc, start, end - start));
    return moves.find(m => String(m.copy) === String(chars));
  };
  const retired: string[] = [];
  for (const { original, copy } of copies) {
    const own = moved(copy), other = moved(original);
    if (!own || !other || own.mover === other.mover || String(own.chars) !== String(other.chars) || !undo.withdrawMove(own)) continue;
    unwanted.push(...pair(own.copy!, other.copy!));
    retired.push(original[0]!.id);
    doc.sceneCopies.delete(copy[0]!.id);
  }
  return retired;
}
