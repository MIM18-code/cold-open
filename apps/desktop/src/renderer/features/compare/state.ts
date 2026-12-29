import { compareScripts, type Comparison, type Script } from "@screenplay/engine";

import { app } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import type { DocumentSession } from "../../core/session.ts";
import type { Draft } from "./load.ts";

export interface Result {
  /** One per earlier draft chosen; it stays while the script changes. */
  id: number;
  sessionId: string;
  earlier: Draft;
  /** When comparing two saved drafts, neither side follows the open script. */
  later?: Draft;
  /** The version of this script the comparison was made against: its paragraph offsets are only good for that one. */
  revised: Script;
  comparison: Comparison;
  layout: "inline" | "side";
}

// The last comparison stays for the open document, so the dialog reopens where the writer left it. It is made
// again against the script as it is now whenever it is shown or highlighted.
let last: Result | null = null;
let results = 0;

export const lastResult = (session: DocumentSession): Result | null => last?.sessionId === session.id ? last : null;
export function clearLastResult(): void { last = null; }

export function compareDraft(session: DocumentSession, earlier: Draft, layout: Result["layout"], later?: Draft): Result {
  const revised = later?.script ?? session.script();
  return { id: ++results, sessionId: session.id, earlier, later, revised, comparison: compareScripts(earlier.script, revised), layout };
}

/** Compare the open script with an earlier draft and keep the result for the dialog. */
export function compareWith(session: DocumentSession, earlier: Draft, layout: Result["layout"], later?: Draft): Result {
  return last = compareDraft(session, earlier, layout, later);
}

/** Open Compare Drafts on a draft already in hand, in two columns. */
export function openComparison(session: DocumentSession, earlier: Draft, later?: Draft): void {
  // Highlights in the script belong to the comparison before this one.
  if (highlighted()) clearHighlights();
  compareWith(session, earlier, "side", later);
  app.openModal("compare.main");
}

/** The result compared against `script`: the same object when it already is, otherwise compared again. */
export function against(result: Result, script: Script): Result {
  if (result.later || result.revised === script) return result;
  const next = { ...result, revised: script, comparison: compareScripts(result.earlier.script, script) };
  if (last?.id === result.id) last = next;
  return next;
}

// The editor the highlights were drawn in. A view switch replaces the editor, and the new one has none.
let highlightedIn: EditorBridge | null = null;

export const highlighted = (): boolean => !!highlightedIn && highlightedIn === app.editor;

export function setHighlightedIn(editor: EditorBridge | null): void {
  highlightedIn = editor;
}

export function forgetDetachedEditor(): void {
  if (highlightedIn && highlightedIn !== app.editor) highlightedIn = null;
}

export function clearHighlights(): void {
  app.editor?.setDecorations("compare", []);
  highlightedIn = null;
  app.refreshMenu();
  app.emit();
}
