// Find and Replace: the bar's state, matches drawn through the editor's decorations, and replacing.
// Replace All is one session edit, so one Undo takes it back.
import { plainText, scenesOf } from "@screenplay/engine";
import type * as Y from "yjs";
import { scopedMatches, type SearchScope, type SearchContext } from "./search-scope.ts";

import { formatAccelerator } from "../../../shared/accelerator.ts";
import { app } from "../../core/app.ts";
import type { DocumentSession } from "../../core/session.ts";
import { desktop } from "../../core/platform.ts";
import { whenStill } from "../../core/when-still.ts";
import { findMatches, typedText, type Match } from "./rules.ts";

const SOURCE = "find";
/** Searching a long script on every keystroke costs more than a frame, so typing re-runs it after a pause. */
const REFRESH_DELAY = 150;

export interface FindState {
  open: boolean;
  replacing: boolean;
  query: string;
  replacement: string;
  matchCase: boolean;
  wholeWord: boolean;
  scope: SearchScope;
  hasSelectionScope: boolean;
  character: string;
  matches: Match[];
  /** Index of the selected match, or -1. */
  current: number;
  /** Bumped to ask the bar to focus its search field. */
  focusRequest: number;
}

type Listener = () => void;
type Step = DocumentSession["undo"]["undoStack"][number];

class Find {
  state: FindState = {
    open: false, replacing: false, query: "", replacement: "", matchCase: false, wholeWord: false, scope: "all", hasSelectionScope: false, character: "", matches: [], current: -1, focusRequest: 0,
  };
  private context: SearchContext = {};
  /** Where the chosen match starts, wherever its text moves. */
  private chosen: Y.RelativePosition | null = null;
  private scopeSelection: { start: Y.RelativePosition; end: Y.RelativePosition; fromId: string; toId: string } | null = null;
  /** The replacements made since the writer last typed in the bar, as the script's Undo and Redo steps. */
  private replaced: Record<"undo" | "redo", Step[]> = { undo: [], redo: [] };
  private readonly listeners = new Set<Listener>();
  private offChange: (() => void) | null = null;
  private readonly refreshLater = whenStill(() => this.refresh(), REFRESH_DELAY);

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<FindState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  show(replacing: boolean): void {
    // The selected text, when there is some in one paragraph, becomes the search.
    const selection = app.editor?.getSelection();
    let scope = this.state.scope;
    let hasSelectionScope = this.state.hasSelectionScope;
    if (!this.state.open) {
      const doc = app.session.doc, current = app.editor?.currentParagraphId();
      this.context = { sceneId: scenesOf(doc.paragraphs()).find((s) => !!current && s.paragraphIds.includes(current))?.sceneId };
      this.scopeSelection = null;
      const hasRange = !!selection && doc.has(selection.anchor.paragraphId) && doc.has(selection.head.paragraphId)
        && (selection.anchor.paragraphId !== selection.head.paragraphId || selection.anchor.offset !== selection.head.offset);
      if (hasRange) {
        const ends = [selection.anchor, selection.head].sort((a,b) => doc.bodyIndex(a) - doc.bodyIndex(b));
        this.scopeSelection = {
          start: doc.relativePosition(doc.bodyIndex(ends[0]!), 1),
          end: doc.relativePosition(doc.bodyIndex(ends[1]!), -1),
          fromId: ends[0]!.paragraphId, toId: ends[1]!.paragraphId,
        };
      }
      hasSelectionScope = !!this.scopeSelection;
      if (!hasSelectionScope && scope === "selection") scope = "all";
    }
    let query = this.state.query;
    if (selection && selection.anchor.paragraphId === selection.head.paragraphId && selection.anchor.offset !== selection.head.offset) {
      const doc = app.session.doc;
      if (doc.has(selection.anchor.paragraphId)) {
        const text = plainText(doc.paragraphs()[doc.indexOf(selection.anchor.paragraphId)]!.runs);
        query = text.slice(Math.min(selection.anchor.offset, selection.head.offset), Math.max(selection.anchor.offset, selection.head.offset));
      }
    }
    this.set({ open: true, replacing: replacing || this.state.replacing, query, scope, hasSelectionScope, focusRequest: this.state.focusRequest + 1 });
    this.follow();
    this.refresh();
  }

  close(): void {
    this.refreshLater.cancel();
    this.replaced = { undo: [], redo: [] };
    this.set({ open: false, matches: [], current: -1 });
    this.offChange?.();
    this.offChange = null;
    app.editor?.setDecorations(SOURCE, []);
    app.editor?.focus();
  }

  update(patch: Partial<Pick<FindState, "query" | "replacement" | "matchCase" | "wholeWord" | "replacing" | "scope" | "character">>): void {
    this.set(patch);
    // One letter can match thousands of places in a long script, and marking them all would hold up the next key.
    if (patch.query !== undefined || patch.character !== undefined) this.refreshLater();
    else this.refresh();
  }

  /** The writer typed in one of the bar's fields. Undo there is about that text again. */
  type(patch: Partial<Pick<FindState, "query" | "replacement" | "character">>): void {
    this.replaced = { undo: [], redo: [] };
    this.update(patch);
  }

  /** Make a replacement, and note its Undo step unless it changed nothing. */
  private replacing(run: () => void): void {
    const { undo } = app.session, before = undo.undoStack.at(-1);
    undo.stopCapturing();
    run();
    undo.stopCapturing();
    const step = undo.undoStack.at(-1);
    if (step && step !== before) this.replaced = { undo: [...this.replaced.undo, step], redo: [] };
  }

  /** Whether Undo (or Redo) from the bar takes back a replacement: nothing was typed in the bar or the script since. */
  canUndo(action: "undo" | "redo"): boolean {
    const step = this.replaced[action].at(-1);
    return !!step && !app.session.readOnly && step === app.session.undo[`${action}Stack`].at(-1) && !!document.activeElement?.closest(".editor-find");
  }

  undo(action: "undo" | "redo"): void {
    const { undo } = app.session, other = action === "undo" ? "redo" : "undo";
    const step = undo.onlyLast(action) ? undo[`${other}Stack`].at(-1) : undefined;
    this.replaced = { ...this.replaced, [action]: this.replaced[action].slice(0, -1), [other]: step ? [...this.replaced[other], step] : this.replaced[other] };
    this.refresh();
  }

  /** Re-run the search when the script changes while the bar is open. */
  private follow(): void {
    this.offChange?.();
    let session = app.session;
    const watch = () => session.onChange(this.refreshLater);
    let off = watch();
    const offSession = app.onSession((next) => {
      off();
      session = next;
      this.context = {}; this.scopeSelection = null; this.set({ scope: "all", hasSelectionScope: false, current: -1 });
      off = watch();
      this.refresh();
    });
    this.offChange = () => (off(), offSession());
  }

  refresh(): void {
    this.refreshLater.cancel();
    if (!this.state.open) return;
    const doc = app.session.doc, paragraphs = doc.paragraphs();
    const context = { ...this.context, character: this.state.character };
    if (this.scopeSelection && doc.has(this.scopeSelection.fromId) && doc.has(this.scopeSelection.toId)) {
      const from = doc.absolutePosition(this.scopeSelection.start);
      const to = doc.absolutePosition(this.scopeSelection.end);
      if (from?.type === doc.body && to?.type === doc.body && from.index <= to.index) {
        context.from = doc.positionAt(from.index); context.to = doc.positionAt(to.index);
      }
    }
    const matches = scopedMatches(paragraphs, findMatches(paragraphs, this.state.query, this.state), this.state.scope, context);
    // The chosen match is kept by its place in the text. Its number can come to mean another match when someone edits
    // above it, and Replace would then change that one.
    const at = this.state.current >= 0 && this.chosen ? doc.absolutePosition(this.chosen) : null;
    const start = at?.type === doc.body ? doc.positionAt(at.index) : null;
    const current = start ? matches.findIndex((match) => match.paragraphId === start.paragraphId && match.from === start.offset) : -1;
    this.set({ matches, current });
    this.draw();
  }

  private draw(): void {
    app.editor?.setDecorations(SOURCE, this.state.matches.map((match, i) => ({
      ...match, className: i === this.state.current ? "editor-find-current" : "editor-find-match",
    })));
  }

  /** Matches up to date with the script, when an edit is still waiting to be searched. */
  private settle(): void {
    if (this.refreshLater.cancel()) this.refresh();
  }

  /** Select the next (or previous) match after the caret. */
  next(backward = false): void {
    if (!this.state.open) this.show(false);
    this.settle();
    const { matches } = this.state;
    if (!matches.length) return;
    const doc = app.session.doc;
    const selection = app.editor?.getSelection();
    let index: number;
    if (!selection) index = backward ? matches.length - 1 : 0;
    else {
      const at = (position: { paragraphId: string; offset: number }) => doc.has(position.paragraphId) ? doc.bodyIndex(position) : 0;
      const caret = backward ? Math.min(at(selection.anchor), at(selection.head)) : Math.max(at(selection.anchor), at(selection.head));
      const starts = matches.map((match) => doc.bodyIndex({ paragraphId: match.paragraphId, offset: match.from }));
      if (backward) {
        index = starts.findLastIndex((start) => start < caret);
        if (index < 0) index = matches.length - 1;
      } else {
        index = starts.findIndex((start) => start >= caret);
        if (index < 0) index = 0;
      }
    }
    this.select(index);
  }

  /** Show one match from the replace preview. The list may be a moment behind the script. */
  reveal(index: number): void {
    const wanted = this.state.matches[index];
    this.settle();
    this.select(wanted ? this.state.matches.findIndex((match) => match.paragraphId === wanted.paragraphId && match.from === wanted.from) : -1);
  }

  private select(index: number): void {
    const match = this.state.matches[index];
    if (!match) return;
    const { doc } = app.session;
    this.chosen = doc.relativePosition(doc.bodyIndex({ paragraphId: match.paragraphId, offset: match.from }), 0);
    this.set({ current: index });
    this.draw();
    const editor = app.editor;
    if (!editor) return;
    editor.setSelection({ paragraphId: match.paragraphId, offset: match.from }, { paragraphId: match.paragraphId, offset: match.to });
    editor.revealParagraph(match.paragraphId);
  }

  /** Replace the selected match and move to the next one. */
  replace(): void {
    this.settle();
    const match = this.state.matches[this.state.current];
    if (!match) return this.next();
    const replacement = replacementFor(match);
    this.replacing(() => {
      if (app.editor) app.editor.replaceText(match.paragraphId, match.from, match.to, replacement);
      else app.session.edit(() => replaceIn(match));
    });
    const caret = { paragraphId: match.paragraphId, offset: match.from + replacement.length };
    app.editor?.setSelection(caret);
    this.set({ current: -1 });
    this.refresh();
    this.next();
  }

  /** Replace every match as one undoable edit. Returns how many were replaced. */
  replaceAll(): number {
    this.settle();
    const matches = [...this.state.matches];
    if (!matches.length) return 0;
    // From the end backwards, so earlier offsets in a paragraph stay valid.
    this.replacing(() => app.session.edit(() => {
      for (const match of matches.reverse()) replaceIn(match);
    }));
    this.refresh();
    const undo = app.commands.find((c) => c.id === "editor.undo")?.accelerator ?? "CmdOrCtrl+Z";
    const mac = desktop.platform === "darwin" || (desktop.platform === "browser" && typeof navigator !== "undefined" && navigator.platform.startsWith("Mac"));
    app.toast(`Replaced ${matches.length} match${matches.length === 1 ? "" : "es"}. ${formatAccelerator(undo, mac)} undoes it.`, "success");
    return matches.length;
  }
}

/** The replacement as it is stored in the match's element: caps elements store uppercase, as typing does. */
function replacementFor(match: Match): string {
  const doc = app.session.doc;
  return typedText(doc.paragraphs()[doc.indexOf(match.paragraphId)]!.type, find.state.replacement);
}

function replaceIn(match: Match): void {
  app.session.doc.rewriteText(match.paragraphId, replacementFor(match), match.from, match.to);
}

export const find = new Find();
