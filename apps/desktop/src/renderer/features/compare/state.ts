import { app } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";

// The editor the highlights were drawn in. A view switch replaces the editor, and the new one has none.
let highlightedIn: EditorBridge | null = null;
let clearLastFn: (() => void) | undefined;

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

export function registerClearLast(fn: () => void): void {
  clearLastFn = fn;
}

export function clearLastResult(): void {
  clearLastFn?.();
}
