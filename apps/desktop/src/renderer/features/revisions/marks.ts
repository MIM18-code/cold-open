// Revision marks in the editor: revised text tinted with its set's paper color, and the set's mark (an asterisk)
// in the right margin, drawn through the editor bridge's decorations. The tint follows the text and is redrawn soon
// after an edit. The marks go on the printed lines pageRevisions names, the ones the PDF marks, so they are redrawn
// with each new pagination: a stretch of the line is decorated, and its ::after pseudo-element sits at Final Draft's
// mark column (7.75" from the paper's edge) beside it.
import {
  ELEMENT_LAYOUT, deletionMarks, importedDeletionMarks, pageRevisions, plainText, revisedRanges, revisionLabel,
  type ElementType, type Pagination, type Paragraph, type RevisionState, type Script,
} from "@screenplay/engine";

import type { Decoration } from "../../core/editor-bridge.ts";
import { markColumn } from "../print/pages.ts";

/** A CSS-safe class suffix for a set ID. */
export function setClass(id: string): string {
  return `rev-set-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** Decorations for every revised paragraph. Nothing when marks are hidden. */
export function revisionDecorations(script: Pick<Script, "paragraphs" | "fdx">, state: RevisionState): Decoration[] {
  if (!state.showMarks) return [];
  const sets = new Map(state.sets.map((set) => [set.id, set]));
  const title = (id: string) => {
    const set = sets.get(id);
    return set ? revisionLabel(set) : `Revision ${id}`;
  };
  const imported = importedDeletionMarks(script);
  const out: Decoration[] = [];
  for (const paragraph of script.paragraphs as readonly Paragraph[]) {
    const ranges = revisedRanges(paragraph);
    const deletions = [...deletionMarks(paragraph).filter((mark) => mark.setId !== "0"), ...(imported.get(paragraph.id) ?? [])];
    if (!ranges.length && !deletions.length) continue;
    const latest = [...ranges.map((range) => range.setId), ...deletions.map((mark) => mark.setId)].at(-1)!;
    out.push({ paragraphId: paragraph.id, className: `rev-para ${setClass(latest)}` });
    for (const range of ranges) {
      out.push({ paragraphId: paragraph.id, from: range.from, to: range.to, className: `rev-text ${setClass(range.setId)}`, title: title(range.setId) });
    }
    const length = plainText(paragraph.runs).length;
    for (const mark of deletions) {
      // A deletion has no text of its own: the character beside it carries the mark.
      const from = Math.max(0, Math.min(mark.offset, length) - (mark.offset >= length ? 1 : 0));
      if (length) out.push({ paragraphId: paragraph.id, from, to: from + 1, className: `rev-del ${setClass(mark.setId)}`, title: `${title(mark.setId)}: text deleted` });
    }
  }
  return out;
}

const LETTER = /[\p{L}\p{N}]/u;

/**
 * Where a mark sits in a stretch of a printed line: after its last letter that another letter follows, since a line
 * never breaks between those. After a line's last word the browser would draw it on the next line.
 */
function markEnd(text: string, from: number, to: number, lineEnd: number): number {
  for (let i = Math.min(to, lineEnd - 1); i > from; i--) if (LETTER.test(text[i]!) && LETTER.test(text[i - 1]!)) return i;
  let end = to;
  while (end > from + 1 && text[end - 1] === " ") end--;
  return end;
}

/**
 * A mark for every printed line the PDF marks, with the mark it prints and the color of the line's own set. A mark is
 * drawn at the end of a decorated stretch of the line's revised text, or of the line when only a deletion marks it.
 * Stretches meet where revised lines follow each other: every extra piece of text slows typing in a long script.
 */
export function revisionLineDecorations(script: Pick<Script, "paragraphs" | "fdx">, pagination: Pagination, state: RevisionState): Decoration[] {
  if (!state.showMarks) return [];
  const paragraphs = new Map(script.paragraphs.map((paragraph) => [paragraph.id, paragraph]));
  const out: Decoration[] = [];
  let previous: { paragraph: Paragraph; text: string; ranges: ReturnType<typeof revisedRanges>; end: number } | undefined;
  pageRevisions(script, pagination, state).forEach((page, index) => {
    page.marked.forEach((at, i) => {
      const line = pagination.pages[index]!.lines[at]!, paragraph = paragraphs.get(line.paragraphId);
      if (!paragraph) return;
      const className = `rev-line rev-by-${setClass(page.markedSets[i]!)}${page.set ? ` rev-mark-${setClass(page.set.id)}` : ""}`;
      if (previous?.paragraph !== paragraph) previous = { paragraph, text: plainText(paragraph.runs), ranges: revisedRanges(paragraph), end: 0 };
      const { text, ranges } = previous;
      if (!text) {
        out.push({ paragraphId: paragraph.id, className: `${className} rev-line-empty` });
        return;
      }
      if (line.to <= line.from) {
        // An empty line in a paragraph follows a line break, and what comes after the break sits on it.
        const from = Math.max(0, line.from - 1);
        out.push({ paragraphId: paragraph.id, from, to: from + 1, className });
        return;
      }
      let from = line.from, to = line.to;
      for (const range of ranges) {
        const start = Math.max(range.from, line.from), end = Math.min(range.to, line.to);
        if (end <= start || !text.slice(start, end).trim()) continue;
        [from, to] = [start, end];
        if (range.from <= previous.end && previous.end > 0) from = Math.min(from, previous.end);
      }
      const end = markEnd(text, Math.max(from, line.from), to, line.to);
      // Within one run: bold or italic text is a piece of its own, and each piece would draw the mark again.
      let run = 0;
      for (const { text: { length } } of paragraph.runs) {
        if (run + length >= end) break;
        run += length;
      }
      out.push({ paragraphId: paragraph.id, from: Math.max(from, run), to: end, className });
      previous.end = end;
    });
  });
  return out;
}

/**
 * Colors and marks per set, and the mark column, as a style sheet. The column is measured from each element's
 * left edge, which the editor draws from the script's own layout and publishes as --editor-left.
 */
export function revisionStyles(state: RevisionState): string {
  const rules: string[] = [];
  const column = markColumn(state);
  for (const [type, layout] of Object.entries(ELEMENT_LAYOUT) as [ElementType, (typeof ELEMENT_LAYOUT)[ElementType]][]) {
    rules.push(`.editor-t-${type} { --rev-mark-x: calc(${column} - var(--editor-left, ${layout.left})); }`);
  }
  for (const set of state.sets) {
    const color = /^#[0-9a-f]{6}$/i.test(set.color) ? set.color : "#C6EDFE";
    const mark = JSON.stringify((set.mark ?? "").replace(/["\\<>{};]/g, "").slice(0, 2) || "*");
    rules.push(`.${setClass(set.id)} { --rev-color: ${color}; }`, `.rev-by-${setClass(set.id)} { --rev-line-color: ${color}; }`, `.rev-mark-${setClass(set.id)} { --rev-mark: ${mark}; }`);
  }
  return rules.join("\n");
}
