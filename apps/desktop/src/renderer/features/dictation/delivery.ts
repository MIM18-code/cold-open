import { plainText, type Paragraph } from "@screenplay/engine";
import type { ProposedElement } from "../../../shared/channels/dictation.ts";
import type { EditorBridge, Position } from "../../core/editor-bridge.ts";
import type { DocumentSession } from "../../core/session.ts";
import { applyDraftFormatting, captureDraftTarget, hasSelection, linesFor, type DraftTarget } from "../format-draft/target.ts";

/** `lines` are the IDs of the lines that were in the script when the take began. */
export type DeliveryTarget = { sessionId: string; lines: ReadonlySet<string>; replacement?: DraftTarget };

/** Only a highlight present when the take starts authorizes replacing script text. */
export function captureDelivery(session: DocumentSession, editor: EditorBridge | null): DeliveryTarget {
  if (session.readOnly) throw new Error("This script is read-only.");
  const selection = editor?.getSelection();
  return { sessionId: session.id, lines: new Set(session.script().paragraphs.map((p) => p.id)), ...(hasSelection(selection) ? {
    replacement: captureDraftTarget(session, selection!, null),
  } : {}) };
}

type IsOwn = (line: Paragraph, below?: Paragraph) => boolean;

/** The line that new text goes after: see scriptEnd(). */
function lastLine(paragraphs: readonly Paragraph[], isOwn: IsOwn): number {
  let index = paragraphs.length - 1;
  const passOwn = () => { while (index >= 0 && isOwn(paragraphs[index]!, paragraphs[index + 1])) index--; };
  passOwn();
  if (index > 0 && paragraphs[index]!.type === "endOfAct" && paragraphs[index - 1]!.type !== "newAct") {
    index--;
    passOwn();
  }
  return index;
}

/**
 * Where new text joins the script: its end, but inside the last act when the script closes with an End of Act line.
 * It goes above the empty lines there that are the writer's own. Null when nothing is above those.
 */
export function scriptEnd(session: DocumentSession, isOwn: IsOwn = () => false): Position | null {
  const { paragraphs } = session.script();
  return endOf(paragraphs[lastLine(paragraphs, isOwn)]);
}

const endOf = (line?: Paragraph): Position | null => line ? { paragraphId: line.id, offset: plainText(line.runs).length } : null;

const isSpoken = ({ type }: { type: string }) => type === "dialogue" || type === "parenthetical";

/**
 * Append at the current end, even if the writer moved the caret while the model worked. `writingOn` is the line they
 * have moved to. While it is empty the text goes above it, and above any empty line made since the take began, so the
 * writer's next words stay on a line of their own. Lines that go on with a speech above the text stay with its speaker:
 * text with more than that speaker's words goes below them.
 */
export function deliverElements(session: DocumentSession, target: DeliveryTarget, elements: ProposedElement[], writingOn?: string): Position {
  if (session.id !== target.sessionId || session.readOnly) throw new Error("The document changed. Your take has been kept for review.");
  if (target.replacement) return applyDraftFormatting(session, target.replacement, elements);
  if (!elements.length) throw new Error("There are no screenplay elements to insert.");
  let ids: string[] = [];
  const isOwn: IsOwn = (line, below) => {
    const isNew = !target.lines.has(line.id);
    if (!plainText(line.runs)) return isNew || line.id === writingOn;
    // A name just typed stays with the empty line for what is said.
    return isNew && (line.type === "character" || line.type === "parenthetical") && !!below && isSpoken(below);
  };
  session.undo.stopCapturing();
  try {
    session.edit(() => {
      const { paragraphs } = session.script(), index = lastLine(paragraphs, isOwn), above = paragraphs[index], end = endOf(above);
      const lines = linesFor(session, end, elements).map(e => ({ type: e.type, runs: [{ text: e.text }] }));
      let below = index + 1;
      if (above && (above.type === "character" || isSpoken(above)) && !lines.every(isSpoken))
        while (paragraphs[below] && isSpoken(paragraphs[below]!) && isOwn(paragraphs[below]!, paragraphs[below + 1])) below++;
      ids = end && below === index + 1
        ? session.doc.insertParagraphsAt(end, lines.map(line => ({ id: "", ...line })))
        : lines.map((line, i) => session.doc.insertParagraph(below + i, line));
    });
  } finally {
    session.undo.stopCapturing();
  }
  const last = ids.at(-1)!;
  return { paragraphId: last, offset: plainText(session.doc.paragraph(last).runs).length };
}
