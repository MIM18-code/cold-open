import { isElementType, isOmitted, pageLocks, plainText, sceneNumbersLocked, type Paragraph } from "@screenplay/engine";
import type { ProposedElement } from "../../../shared/channels/dictation.ts";
import type { Position, Selection } from "../../core/editor-bridge.ts";
import type { DocumentSession } from "../../core/session.ts";
import { cueName } from "../dictation/context.ts";

/** Kept equal to @screenplay/dictation's MAX_TRANSCRIPT; covered by the pipeline tests. */
export const MAX_DRAFT_CHARS = 16_000;
export interface DraftTarget {
  sessionId: string;
  from: Position;
  to: Position;
  text: string;
  paragraphIds: string[];
  fingerprint: string;
  warnings: string[];
}

export function hasSelection(selection: Selection | null | undefined): boolean {
  return !!selection && (selection.anchor.paragraphId !== selection.head.paragraphId || selection.anchor.offset !== selection.head.offset);
}

/** Says what to select or click first. Nothing went wrong, so it is not logged as an error. */
export class DraftGuidance extends Error {}

export function captureDraftTarget(session: DocumentSession, selection: Selection | null, caret: string | null): DraftTarget {
  if (session.readOnly) throw new Error("This script is read-only.");
  const all = session.script().paragraphs;
  let from: Position, to: Position;
  if (hasSelection(selection)) {
    const a = all.findIndex((p) => p.id === selection!.anchor.paragraphId);
    const b = all.findIndex((p) => p.id === selection!.head.paragraphId);
    if (a < 0 || b < 0) throw new Error("Select the draft text again.");
    const forward = a < b || (a === b && selection!.anchor.offset <= selection!.head.offset);
    from = { ...(forward ? selection!.anchor : selection!.head) };
    to = { ...(forward ? selection!.head : selection!.anchor) };
  } else {
    const p = all.find((p) => p.id === (selection?.head.paragraphId ?? caret));
    if (!p) throw new Error("Put the cursor in your rough draft, or select the text to format.");
    from = { paragraphId: p.id, offset: 0 };
    to = { paragraphId: p.id, offset: plainText(p.runs).length };
  }
  const start = all.findIndex((p) => p.id === from.paragraphId);
  let end = all.findIndex((p) => p.id === to.paragraphId);
  // Ending a selection at the next line's start does not select that line.
  if (end > start && to.offset === 0) {
    const previous = all[--end]!;
    to = { paragraphId: previous.id, offset: plainText(previous.runs).length };
  }
  const selected = all.slice(start, end + 1);
  if (from.offset < 0 || to.offset < 0 || from.offset > plainText(selected[0]!.runs).length || to.offset > plainText(selected.at(-1)!.runs).length) {
    throw new Error("The selected text changed. Select it again.");
  }
  if (pageLocks(session.doc)?.length || sceneNumbersLocked(session.doc) || selected.some((p) => p.sceneNumber || p.dual || isOmitted(p))) {
    throw new Error("Format Draft is for rough writing. Unlock pages and scene numbers first, and keep numbered scenes, omitted scenes, and dual dialogue outside the selection.");
  }
  if (selected.some((p, i) => p.type === "sceneHeading" && (i > 0 || from.offset > 0))) {
    throw new DraftGuidance("Select text inside one scene.");
  }
  if (selected.some((p) => p.runs.some((r) => r.note) || p.fdx?.before?.length || p.fdx?.after?.length)) {
    throw new Error("This passage has attached notes or Final Draft data. Select only the rough text so they stay intact.");
  }
  const text = selected.map((p, i) => plainText(p.runs).slice(i === 0 ? from.offset : 0, i === selected.length - 1 ? to.offset : undefined)).join("\n");
  if (!text.trim()) throw new DraftGuidance("Click in the text you want to format.");
  if (text.length > MAX_DRAFT_CHARS) throw new Error(`Select a shorter passage (up to ${MAX_DRAFT_CHARS.toLocaleString("en-US")} characters).`);
  const styled = selected.some((p) => p.runs.some((r) => r.bold || r.italic || r.underline || r.strikeout || r.allCaps || r.fdx));
  return { sessionId: session.id, from, to, text, paragraphIds: selected.map((p) => p.id), fingerprint: JSON.stringify(selected),
    warnings: styled ? ["Formatting clears bold, italic, underline, and other text styling in the selected text. Surrounding text keeps its formatting."] : [] };
}

export function sameDraftTarget(a: DraftTarget, b: DraftTarget): boolean {
  return a.sessionId === b.sessionId
    && a.from.paragraphId === b.from.paragraphId
    && a.from.offset === b.from.offset
    && a.to.paragraphId === b.to.paragraphId
    && a.to.offset === b.to.offset
    && a.text === b.text
    && a.fingerprint === b.fingerprint
    && a.paragraphIds.length === b.paragraphIds.length
    && a.paragraphIds.every((id, i) => id === b.paragraphIds[i]);
}

export function targetIsCurrent(session: DocumentSession, target: DraftTarget): boolean {
  if (session.id !== target.sessionId || session.readOnly) return false;
  if (pageLocks(session.doc)?.length || sceneNumbersLocked(session.doc)) return false;
  const all = session.script().paragraphs;
  const start = all.findIndex((p) => p.id === target.from.paragraphId);
  return start >= 0 && JSON.stringify(all.slice(start, start + target.paragraphIds.length)) === target.fingerprint;
}

/**
 * The lines to insert at `at`. A character cue above still waits for its line, with or without a parenthetical under it,
 * and the formatter names the speaker of every line, so its first cue would put the same name on the page twice. An
 * UNKNOWN there goes too: the cue above says who speaks. In dual dialogue the new lines go below both columns, so they
 * keep their cue.
 */
export function linesFor(session: DocumentSession, at: Position | null, elements: readonly ProposedElement[]): readonly ProposedElement[] {
  const [cue, line] = elements;
  if (!at || cue?.type !== "character" || (line?.type !== "dialogue" && line?.type !== "parenthetical")) return elements;
  const all = session.script().paragraphs, index = all.findIndex((p) => p.id === at.paragraphId);
  let i = at.offset > 0 ? index : index - 1;
  while (all[i]?.type === "parenthetical") i--;
  const above = all[i];
  if (above?.type !== "character" || above.dual) return elements;
  // A selection that starts inside the cue takes the rest of the name with it.
  const waiting = plainText(above.runs).slice(0, i === index ? at.offset : undefined).trim().toUpperCase();
  return waiting && [waiting, cueName(waiting), "UNKNOWN"].includes(cue.text.trim().toUpperCase()) ? elements.slice(1) : elements;
}

export function applyDraftFormatting(session: DocumentSession, target: DraftTarget, elements: readonly ProposedElement[]): Position {
  if (!targetIsCurrent(session, target)) throw new Error("The passage changed while formatting. Nothing was replaced. Select it and try again.");
  if (!elements.length || elements.length > 1000 || elements.some((e) => !isElementType(e.type) || typeof e.text !== "string")) {
    throw new Error("The formatter returned invalid screenplay elements. Your draft is unchanged.");
  }
  if (elements.reduce((n, e) => n + e.text.length, 0) > MAX_DRAFT_CHARS * 2) throw new Error("The formatted result is too large. Your draft is unchanged.");
  const original = session.doc.paragraph(target.from.paragraphId);
  if (original.type === "sceneHeading" && elements[0]!.type !== "sceneHeading" &&
      ((original.sceneId && original.sceneId !== original.id) || /^\s*(?:INT\b|EXT\b|I\/E\b|INTERIOR\b|EXTERIOR\b)/i.test(plainText(original.runs)))) throw new Error("The formatter removed the scene heading. Keep it outside the selection and try again.");
  const list: Paragraph[] = linesFor(session, target.from, elements).map((e) => ({ id: "", type: e.type, runs: [{ text: e.text }] }));
  let ids: string[] = [];
  session.undo.stopCapturing();
  try {
    session.edit(() => {
      // Empty lines at the end go whole. The first line stays, as it can be a heading with a scene ID.
      const lines = [...target.paragraphIds];
      let { to } = target;
      while (lines.length > 1 && to.offset === 0) {
        session.doc.deleteParagraph(lines.pop()!);
        const last = lines.at(-1)!;
        to = { paragraphId: last, offset: plainText(session.doc.paragraph(last).runs).length };
      }
      ids = session.doc.insertParagraphsAt(session.doc.deleteRange(target.from, to), list);
    });
  } finally {
    session.undo.stopCapturing();
  }
  const last = ids.at(-1)!;
  return { paragraphId: last, offset: plainText(session.doc.paragraph(last).runs).length };
}
