// Two copies of a scene after two writers moved it: keeping only one of them.
import {
  captureScriptNotes, diffWords, isOmitted, moveScene, movableScenes, plainText, sceneNumberRenumberings, SplitSceneError,
  type Paragraph, type ScreenplayDoc,
} from "@screenplay/engine";

import type { SceneCopy } from "../../core/scene-copies.ts";
import type { DocumentSession } from "../../core/session.ts";
import { anchorAt, putRecord, records, resolveAnchor } from "../rewrite/records.ts";
import { pairLines } from "./compare-lines.ts";

const textOf = (line: Paragraph) => plainText(line.runs);
/** The lines of `removed` with words that `kept` doesn't have there. */
export function onlyIn(removed: readonly Paragraph[], kept: readonly Paragraph[]): string[] {
  const partner = new Map(pairLines(kept, removed).map(([i, j]) => [j, kept[i]!]));
  return removed.flatMap((line, j) => {
    const text = textOf(line), other = partner.get(j);
    const missing = other ? diffWords(textOf(other), text).some((part) => part.op === "insert" && part.text.trim()) : text.trim();
    return missing ? [text.trim()] : [];
  });
}

/**
 * Keep one copy and take the other out, as one Undo step. The scene that stays is always the original one, with its ID,
 * number, notes and co-writers' typing: to keep the second copy, the original goes where that copy is and takes its text.
 */
export function keepCopy(session: DocumentSession, { original, copy }: SceneCopy, which: "first" | "second"): void {
  const { doc } = session, heading = original[0]!, extra = copy[0]!;
  const blocks = movableScenes(doc.paragraphs()), scene = blocks.find((block) => block.headingId === heading.id)!;
  // Its lines would take the act break along.
  if (blocks.some((block) => block.playsOn && (block.headingId === heading.id || block.headingId === extra.id)))
    throw new SplitSceneError(`“${textOf(heading).trim() || "Untitled scene"}” crosses an act break. Move the act break first.`);
  const pairs = pairLines(original, copy), partner = new Map(pairs.map(([i, j]) => [copy[j]!.id, original[i]!]));
  // While numbers are locked, the later of the two got a number of its own when the copies met.
  const given = sceneNumberRenumberings(doc).some((change) => change.id === extra.id) ? extra.sceneNumber : undefined;
  const before = new Set(doc.paragraphs().map((line) => line.id));
  session.undo.stopCapturing();
  session.edit(() => {
    const attached = records(doc, undefined, true).flatMap((record) => {
      const place = resolveAnchor(doc, record.anchor);
      return place && copy.some((line) => line.id === place.paragraphId) ? [{ record, place }] : [];
    });
    if (which === "second") moveScene(doc, scene.sceneId, extra.id);
    for (const [other, first] of [...doc.sceneCopies]) if (first === extra.id && other !== heading.id) doc.sceneCopies.set(other, heading.id);
    doc.sceneCopies.delete(extra.id);
    for (const line of [...copy].reverse()) doc.deleteParagraph(line.id);
    if (which === "second") {
      const stay = new Set([...partner.values()].map((line) => line.id));
      for (const line of [...original].reverse()) if (!stay.has(line.id)) doc.deleteParagraph(line.id);
      const start = doc.indexOf(heading.id);
      copy.forEach((line, i) => {
        const own = partner.get(line.id);
        if (!own) return void doc.insertParagraph(start + i, line);
        const { sceneId: _scene, sceneNumber: _number, ...rest } = line;
        doc.matchParagraph(own.id, { ...rest, id: own.id, ...(own.sceneId !== undefined && { sceneId: own.sceneId }), ...(own.sceneNumber !== undefined && { sceneNumber: own.sceneNumber }) });
      });
      captureScriptNotes(doc, true);
    }
    // Notes on the copy that goes stay with their words where the scene that is kept has them.
    for (const { record, place } of attached) {
      const id = partner.get(place.paragraphId)?.id ?? place.paragraphId, quote = record.anchor!.quote;
      if (!doc.has(id)) continue;
      const text = textOf(doc.paragraph(id)), from = text.startsWith(quote, place.from) ? place.from : text.indexOf(quote);
      if (from >= 0) putRecord(doc, { ...record, anchor: anchorAt(doc, { paragraphId: id, offset: from }, { paragraphId: id, offset: from + quote.length }) });
    }
  });
  // That number is in no draft anyone has, so no OMITTED line stands in for it.
  const placeholders = given ? doc.sceneHeadings().filter((line) => !before.has(line.id) && isOmitted(line) && line.sceneNumber === given) : [];
  if (placeholders.length) session.followEdit(() => { for (const line of placeholders) doc.deleteParagraph(line.id); });
  session.undo.stopCapturing();
}
