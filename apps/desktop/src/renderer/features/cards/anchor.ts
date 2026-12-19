// Writing a summary onto its scene, and keeping it there when a co-writer's edits arrive late. Plain functions of a
// ScreenplayDoc, so unit tests can run them on two replicas.
//
// A summary is always a whole synopsis paragraph of its own, with an ID that starts with SUMMARY_ID. It goes in right
// after the scene's heading, found by the heading's paragraph ID and scene ID, and only while the synopsis there still
// reads what the writer had when they asked (the baseline). A rewrite removes the old synopsis paragraph whole. No
// summary ever edits text inside a paragraph that is already there.
//
// The script is one Y.Text with a line break before each paragraph, so text only joins another paragraph when the
// line break before it is deleted. A summary's line break is deleted only with all of its text, while that text still
// reads exactly what was written. What can still join a summary is typing that lands in it at the same moment: a
// co-writer typing into the synopsis it replaces, or at the very end of the heading. That text stays in the summary's
// paragraph, and once a summary's text is not what was written, the summary belongs to the writers and is left alone.
//
// After a co-writer's changes arrive, followHeading applies one rule to a written summary that still reads as written:
// - its heading is gone (deleted, or replaced by an OMITTED heading): the summary is removed;
// - it sits under its heading: it stays, unless another synopsis there wins. A synopsis a co-writer typed at the same
//   time always wins; of two summaries, the one with the lower paragraph ID wins on every replica, and each replica
//   removes only its own;
// - it sits anywhere else (Yjs has no move: a co-writer's scene move deletes the scene and inserts a copy, and a
//   summary written before that arrived stays where the old copy was): it is removed, and written again under the
//   heading if the synopsis there still reads the baseline.
import { isOmitted, plainText, type Paragraph, type ScreenplayDoc } from "@screenplay/engine";

/** How the ID of a synopsis paragraph a summary added starts. */
export const SUMMARY_ID = "summary-";
const generated = (paragraph: Paragraph) => paragraph.id.startsWith(SUMMARY_ID);

export interface SummaryAnchor {
  headingId: string;
  sceneId: string;
  /** The scene's synopsis when the writer asked: the write replaces only this. */
  baseline: string;
}

/** paragraphId: the synopsis paragraph the summary added. */
export type WriteResult = { kind: "written"; paragraphId: string } | { kind: "gone" } | { kind: "changed" };

/** The heading's index, or -1 when it is gone or omitted. */
function headingIndex(paragraphs: readonly Paragraph[], anchor: Pick<SummaryAnchor, "headingId" | "sceneId">): number {
  const at = paragraphs.findIndex((p) => p.id === anchor.headingId && p.type === "sceneHeading" && (p.sceneId ?? p.id) === anchor.sceneId);
  return at >= 0 && !isOmitted(paragraphs[at]!) ? at : -1;
}

/** The synopsis paragraphs right after the heading. */
function synopsesAfter(paragraphs: readonly Paragraph[], at: number): Paragraph[] {
  const found: Paragraph[] = [];
  for (let i = at + 1; paragraphs[i]?.type === "synopsis"; i++) found.push(paragraphs[i]!);
  return found;
}

/**
 * Write the summary as a new synopsis paragraph right after the heading, if the synopsis there still equals the
 * baseline, and remove that synopsis paragraph whole.
 */
export function writeSummary(doc: ScreenplayDoc, anchor: SummaryAnchor, summary: string): WriteResult {
  const paragraphs = doc.paragraphs();
  const at = headingIndex(paragraphs, anchor);
  if (at < 0) return { kind: "gone" };
  const next = paragraphs[at + 1];
  const current = next?.type === "synopsis" ? next : undefined;
  if ((current ? plainText(current.runs) : "") !== anchor.baseline) return { kind: "changed" };
  let paragraphId = "";
  doc.ydoc.transact(() => {
    paragraphId = doc.insertParagraph(at + 1, { id: `${SUMMARY_ID}${globalThis.crypto.randomUUID()}`, type: "synopsis", runs: [{ text: summary }] });
    if (current) doc.deleteParagraph(current.id);
  });
  return { kind: "written", paragraphId };
}

export interface WrittenSummary extends SummaryAnchor {
  text: string;
  /** The synopsis paragraph the summary added. */
  paragraphId: string;
}

/** dropped: `summary` when the synopsis kept is a co-writer's summary, not one they typed. */
export type FollowResult = { kind: "ok" } | { kind: "done" } | { kind: "gone" } | { kind: "dropped"; summary?: true } | { kind: "moved"; paragraphId: string };

/**
 * After a co-writer's changes arrive (`arrived` holds the paragraph IDs they added): "ok" while the summary stays
 * under its heading; "moved" when it was left elsewhere and is now back under the heading; "dropped" when a
 * co-writer's synopsis or summary for the scene won and this summary was removed; "gone" when its heading is gone and
 * it was removed; "done" when someone edited or removed it, and there is nothing more to watch. `edit` runs changes.
 */
export function followHeading(doc: ScreenplayDoc, written: WrittenSummary, arrived: ReadonlySet<string>, edit: (change: () => void) => void): FollowResult {
  const paragraphs = doc.paragraphs();
  const mine = paragraphs.find((p) => p.id === written.paragraphId);
  if (!mine || mine.type !== "synopsis" || plainText(mine.runs) !== written.text) return { kind: "done" };
  const at = headingIndex(paragraphs, written);
  if (at < 0) {
    edit(() => doc.deleteParagraph(mine.id));
    return { kind: "gone" };
  }
  const under = synopsesAfter(paragraphs, at);
  if (under.includes(mine)) {
    const others = under.filter((p) => p !== mine);
    if (others.some((p) => generated(p) && p.id < mine.id)) {
      edit(() => doc.deleteParagraph(mine.id));
      return { kind: "dropped", summary: true };
    }
    if (others.some((p) => !generated(p) && arrived.has(p.id))) {
      edit(() => doc.deleteParagraph(mine.id));
      return { kind: "dropped" };
    }
    return { kind: "ok" };
  }
  let result: FollowResult = { kind: "dropped" };
  edit(() => {
    doc.deleteParagraph(mine.id);
    const again = writeSummary(doc, written, written.text);
    if (again.kind === "written") result = { kind: "moved", paragraphId: again.paragraphId };
    else if (under[0] && generated(under[0])) result = { kind: "dropped", summary: true };
  });
  return result;
}
