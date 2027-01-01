// The script editor. ProseMirror draws the script and captures input, but the ScreenplayDoc (one Y.Text)
// is the source of truth: every keystroke becomes engine operations inside session.edit(), so undo and
// co-writing see them, and every change to the Y.Text, local, undo or remote, redraws only the paragraphs
// that changed. The caret is kept as a paragraph ID and offset, or as a Y.RelativePosition across a
// co-writer's edits. Input ProseMirror handles itself (composition, spelling fixes, word deletion, drag
// and drop) arrives as a transaction; its effect is diffed against the last drawing and replayed on the
// engine, so nothing reaches the document any other way.
import {
  cutRuns, documentTemplate, follow, MARKS, plainText, rangesOf, returnKeyFlow, storedFdx, type ElementType, type Mark, type Marks, type Paragraph, type Run, type ScreenplayDoc, type TextPosition,
} from "@screenplay/engine";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState, Selection as PMSelection, TextSelection, type Transaction } from "prosemirror-state";
import { ReplaceStep } from "prosemirror-transform";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import * as Y from "yjs";

import { app, matchesAccelerator, type Command } from "../../core/app.ts";
import type {
  Decoration as Highlight, EditorBridge, GhostText, NewParagraph, PageBreakMark, Position, PrintMarks, RemoteCursor, Selection,
} from "../../core/editor-bridge.ts";
import type { RichClipboard } from "../../../shared/api.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import {
  CLIPBOARD_TYPE, clipboardJson, clipboardText, leavesDualBlock, pasteTarget, readClipboard, readClipboardWithMeta, selectedParagraphs,
  type Pasted, type RichClipboardData,
} from "./clipboard.ts";
import { indexDecorations, replaceSource, type DecorationBatch } from "./decoration-index.ts";
import { groupView, updateGroups } from "./group-view.ts";
import { readableBottom } from "./place.ts";
import { charactersAt, holdSelection, relativeAt, selectionNow, type Held } from "./positions.ts";
import { deleteInDocument, replaceInDocument } from "./replace.ts";
import {
  EMPTY_ENTER, enterContext, nextElement, parentheticalInput, startsScene, suggestions, tabAction, typedText, unwrapParenthetical, type Suggestions,
} from "./rules.ts";
import {
  bodyIndexOf, buildDoc, continues, drawingChange, drawingRanges, movedBlock, paragraphPositions, paragraphStart, sameDisplay, sameToken, schema, tokensBetween, type Token,
} from "./schema.ts";

/** Marks transactions that redraw from the engine, so they are not replayed back onto it. */
const SYNC = "editor-sync";
const PAGE_SOURCE = "editor:pages";
const PRINT_SOURCE = "editor:print";
const CURSOR_SOURCE = "editor:cursors";
const GHOST_SOURCE = "editor:ghost";
const CARET_KEY = "editor-caret";
const PLACEHOLDER = "INT. LOCATION - DAY";
const PASTE_AGAIN = "The cursor moved before the text could be pasted. Paste again.";
/** Lines that plan a script before its first scene is written. */
const PLANNING: ReadonlySet<ElementType> = new Set(["newAct", "endOfAct", "section", "synopsis", "note"]);
const DIALOGUE_FAMILY: ReadonlySet<ElementType> = new Set(["character", "parenthetical", "dialogue", "lyrics"]);
/** What an empty read-only script shows: a line that is not in the document. */
const EMPTY_LINE: Paragraph = { id: "", type: "sceneHeading", runs: [] };

/** A caret end: a text position, or an engine body offset to resolve after the edit. */
type Target = TextPosition | number;
interface TargetSelection {
  anchor: Target;
  head: Target;
}

export interface SmartTypeState extends Suggestions {
  paragraphId: string;
  /** The chosen item, or -1 while what is typed is already complete. */
  index: number;
}

interface Range {
  from: TextPosition;
  to: TextPosition;
  collapsed: boolean;
}

function samePosition(a: TextPosition, b: TextPosition): boolean {
  return a.paragraphId === b.paragraphId && a.offset === b.offset;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Length of the character (grapheme) before or after an offset, so Backspace removes a whole emoji. */
function graphemeLength(text: string, offset: number, forward: boolean): number {
  if (forward) {
    const first = segmenter.segment(text.slice(offset, offset + 16))[Symbol.iterator]().next();
    return first.done ? 0 : first.value.segment.length;
  }
  const piece = text.slice(Math.max(0, offset - 16), offset);
  let last = "";
  for (const { segment } of segmenter.segment(piece)) last = segment;
  return last.length;
}

function marksFromKey(key: string): Marks {
  const names = new Set(key ? key.split("+") : []);
  const marks: Record<string, boolean> = Object.fromEntries(MARKS.map((mark) => [mark, names.has(mark)]));
  marks.note = names.has("note");
  return marks as Marks;
}

/**
 * The drawing counts each paragraph as a line break and its text. The body has the first paragraph's lead (text a
 * co-writer left before its line break, ScreenplayDoc.lead) before that line break, so a caret inside the lead is one
 * less in the body. Elsewhere the two agree.
 */
function bodyOffset(offset: number, lead: number): number {
  return offset >= 1 && offset <= lead ? offset - 1 : offset;
}

/** The body ranges of the characters between two offsets in the drawing; the drawing's first character is the line break after the lead. */
function bodyRanges(from: number, to: number, lead: number): [number, number][] {
  if (!lead) return [[from, to]];
  const ranges: [number, number][] = [];
  if (from === 0 && to > 0) ranges.push([lead, lead + 1]);
  const a = Math.max(from, 1), b = Math.min(to, lead + 1);
  if (b > a) ranges.push([a - 1, b - 1]);
  const c = Math.max(from, lead + 1);
  if (to > c) ranges.push([c, to]);
  return ranges;
}

const SAFE_COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|(rgb|hsl)a?\([\d\s.,%]+\))$/i;

export interface EditorOptions {
  /** Commands whose accelerators the editor runs itself while it has focus. */
  commands: () => Command[];
  /** Prefer marks from the open panel when several features underline the same text. */
  activePanel?: () => string | null;
}

export class EditorController implements EditorBridge {
  readonly view: EditorView;
  session!: DocumentSession;
  smart: SmartTypeState | null = null;
  /** The line that Return on a suggestion has just begun, and that Undo step. A second Return, from habit, leaves it as it is. */
  private begun: { id: string; step: unknown } | null = null;
  private ghost: GhostText | null = null;
  private readonly options: EditorOptions;
  /** The engine paragraphs and the ProseMirror document as last drawn. */
  private drawn: readonly Paragraph[] = [];
  private drawnDoc!: PMNode;
  /** The length of the first paragraph's lead as drawn (see bodyOffset). */
  private drawnLead = 0;
  private decorations = DecorationSet.empty;
  private batches: DecorationBatch[] = [];
  private drawTimer?: ReturnType<typeof setTimeout>;
  /** Re-pagination can preserve every boundary; avoid expensive unchanged widget redraws. */
  private pageBreakSnapshot: string | null = null;
  private pageBreakCount = 0;
  private printMarks: { snapshot: string; count: number } | null = null;
  /**
   * Commits waiting after a composition ends. Save, closing the window and destroy() run them early (see
   * commitComposition), so the composed text is in the document they read and none fires on a destroyed view.
   */
  private readonly compositionTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly offFlush: () => void;
  private pending: TargetSelection | null = null;
  private changing = false;
  private syncs = 0;
  private deferred = false;
  private remoteCursors: RemoteCursor[] = [];
  /** The selection from before the current change. */
  private held: Held | null = null;
  /** The document as last drawn, kept while a composition is open and the document has moved on since. */
  private drawnState: Y.Snapshot | null = null;
  private storedMarks: Marks | null = null;
  /** The line the caret went to when a co-writer removed its own. Until the caret moves, typing starts a new line there. */
  private leftLine: string | null = null;
  private readonly selectionListeners = new Set<(selection: Selection | null) => void>();
  private readonly plainTextPasteListeners = new Set<(text: string) => boolean>();
  private readonly smartListeners = new Set<() => void>();
  private unbind: (() => void) | null = null;
  /** A key or the mouse button went down in the script since it got focus. Before that, the browser can have its caret anywhere. */
  private hasInput = false;
  /** The mouse button went down in the script and is still down: a selection may be being dragged out. */
  private mouseSelecting = false;
  private readonly mouseUp = () => {
    if (!this.mouseSelecting) return;
    this.mouseSelecting = false;
    this.emitSelection();
  };

  constructor(mount: HTMLElement, session: DocumentSession, options: EditorOptions) {
    this.options = options;
    this.view = new EditorView(mount, {
      state: EditorState.create({ schema }),
      nodeViews: { group: groupView },
      dispatchTransaction: (tr) => this.dispatch(tr),
      handleTextInput: (_view, from, to, text) => this.textInput(from, to, text),
      handleKeyDown: (_view, event) => this.keyDown(event),
      handleClick: (_view, pos) => this.click(pos),
      handleDrop: (_view, event, _slice, moved) => this.drop(event, moved),
      handleScrollToSelection: () => this.scrollAboveMessages(),
      decorations: (state) => indexDecorations(this.visibleDecorations(state)),
      // A read-only session (a read-only co-writing invite) shows the script but takes no typing.
      editable: () => !this.session?.readOnly,
      // Proofreading draws its own spelling marks, which know the names in the script and can be turned off.
      attributes: { class: "editor-pm", tabindex: "0", spellcheck: "false", autocorrect: "off", autocapitalize: "off", role: "textbox", "aria-multiline": "true", "aria-label": "Script" },
      handleDOMEvents: {
        beforeinput: (_view, event) => this.beforeInput(event as InputEvent),
        copy: (_view, event) => this.copy(event as ClipboardEvent, false),
        cut: (_view, event) => this.copy(event as ClipboardEvent, true),
        paste: (_view, event) => this.paste(event as ClipboardEvent),
        compositionend: () => {
          this.afterCompositionSoon();
          return false;
        },
        blur: () => {
          this.hasInput = false;
          this.begun = null;
          this.closeSmart();
          // Controls that float beside the selection go away with focus (selectionRectAt).
          this.emitSelection();
          return false;
        },
        focus: () => {
          this.emitSelection();
          return false;
        },
        keydown: () => {
          this.hasInput = true;
          return false;
        },
        mousedown: (_view, event) => {
          this.hasInput = true;
          this.leftLine = this.begun = null;
          // Control-click opens a menu, which takes the button's release.
          if ((event as MouseEvent).button === 0 && !(event as MouseEvent).ctrlKey) this.mouseSelecting = true;
          return false;
        },
        contextmenu: (_view, event) => this.contextMenu(event as MouseEvent),
      },
    });
    window.addEventListener("mouseup", this.mouseUp);
    this.bind(session);
    this.offFlush = app.onFlush(() => this.commitComposition());
  }

  /** Draw a session's document and follow its changes. */
  bind(session: DocumentSession): void {
    this.unbind?.();
    this.session = session;
    const doc = session.doc;
    if (!doc.paragraphs().length && !session.readOnly) doc.ydoc.transact(() => doc.insertParagraph(0, { type: "sceneHeading" }), "editor");
    this.drawn = doc.paragraphs().length ? doc.paragraphs() : [EMPTY_LINE];
    this.drawnState = null;
    const pmDoc = buildDoc(this.drawn);
    this.cancelDrawing();
    this.decorations = DecorationSet.empty;
    this.pageBreakSnapshot = null;
    this.printMarks = null;
    this.view.updateState(EditorState.create({ doc: pmDoc, selection: PMSelection.atStart(pmDoc) }));
    // Where the last script was scrolled to means nothing in this one.
    const scroll = this.view.dom.closest(".editor-scroll");
    if (scroll) scroll.scrollTop = 0;
    this.drawnDoc = this.view.state.doc;
    this.drawnLead = doc.lead();
    this.closeSmart();
    // A Bold or Italic turned on for the next letters belongs to the script it was turned on in.
    this.storedMarks = null;
    this.leftLine = null;
    if (session.fromTemplate && session.pristine) {
      const line = this.drawn.find((p) => p.type === "sceneHeading" && !plainText(p.runs)) ?? this.drawn.at(-1)!;
      const start = { paragraphId: line.id, offset: plainText(line.runs).length };
      this.select({ anchor: start, head: start }, false);
    }

    const onBody = (_event: Y.YTextEvent, transaction: Y.Transaction) => this.sync(!transaction.local);
    const offState = session.onState(() => {
      this.view.setProps({});
      // Writable again with an empty script: give it its first line now.
      if (!session.readOnly && !doc.paragraphs().length) this.sync();
    });
    const before = () => this.beforeTransactions();
    const added = (event: { stackItem: { meta: Map<unknown, unknown> } }) => event.stackItem.meta.set(CARET_KEY, this.held);
    const popped = (event: { stackItem: { meta: Map<unknown, unknown> } }) => this.restore(event.stackItem.meta.get(CARET_KEY) as Held | null | undefined);
    // Letters a co-writer deletes during a composition are kept whole until it commits. Yjs empties a collected
    // letter, and a later split of it no longer counts as text, which would shift the drawn offsets (positions.ts).
    const gcFilter = doc.ydoc.gcFilter;
    doc.ydoc.gcFilter = (item) => !this.drawnState && gcFilter(item);
    doc.body.observe(onBody);
    // Not before each one: another listener's transaction can begin before the text is redrawn here.
    doc.ydoc.on("beforeAllTransactions", before);
    session.undo.on("stack-item-added", added);
    session.undo.on("stack-item-popped", popped);
    this.view.setProps({});
    this.unbind = () => {
      offState();
      doc.ydoc.gcFilter = gcFilter;
      doc.body.unobserve(onBody);
      doc.ydoc.off("beforeAllTransactions", before);
      session.undo.off("stack-item-added", added);
      session.undo.off("stack-item-popped", popped);
    };
    this.emitSelection();
  }

  destroy(): void {
    // A composition the input method confirmed commits now, while the view still exists, not on a timer after.
    this.commitComposition();
    this.offFlush();
    this.unbind?.();
    window.removeEventListener("mouseup", this.mouseUp);
    this.cancelDrawing();
    this.view.destroy();
    this.selectionListeners.clear();
    this.plainTextPasteListeners.clear();
    this.smartListeners.clear();
  }

  // Engine to view.

  private beforeTransactions(): void {
    this.takeCaret();
    // The first co-writer's change during a composition: remember the document as drawn, so the composition's
    // offsets, which count in the drawing, can be found again in the changed text when it commits.
    if (this.composed() && !this.changing && !this.deferred && !this.drawnState) this.drawnState = Y.snapshot(this.session.doc.ydoc);
    // What was typed in a selection follows a move right after the rest of it: the ends are still the same.
    if (this.session.isFollowingMoves && this.held) return;
    // A caret in composed text, or in an old drawing, doesn't count in today's text (see holdDrawn).
    if (this.drawnState || this.view.state.doc !== this.drawnDoc) return;
    this.held = this.hold();
  }

  /**
   * The browser moves its caret with the key or click, and ProseMirror hears of it in a later event. Redrawing in
   * between would put the caret back, so it is read first.
   */
  private takeCaret(): void {
    if (!this.hasInput || this.changing || this.composed()) return;
    const { view } = this, { anchorNode, anchorOffset, focusNode, focusOffset } = view.dom.ownerDocument.getSelection()!;
    if (!view.dom.contains(anchorNode) || !view.dom.contains(focusNode)) return;
    const at = (node: Node, offset: number) => view.state.doc.resolve(view.posAtDOM(node, offset, 1));
    const selection = TextSelection.between(at(anchorNode!, anchorOffset), at(focusNode!, focusOffset));
    if (!selection.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(selection));
  }

  /**
   * Whether the view holds composed text the engine does not have yet: a composition is open, or the input
   * method has confirmed it and afterComposition has not committed it. This editor's own edits (`changing`)
   * commit that text themselves.
   */
  private composed(): boolean {
    return this.view.composing || (!this.changing && this.view.state.doc !== this.drawnDoc);
  }

  /** Redraw what changed in the Y.Text and put the caret back. */
  private sync(remote = false): void {
    if (this.composed()) {
      // Redrawing now would draw over the composed text. It commits first, then the redraw follows; a confirmed
      // composition commits on the timer compositionend started, and this one makes sure a commit comes.
      if (!this.view.composing) this.afterCompositionSoon();
      this.deferred = true;
      return;
    }
    const { deferred } = this;
    this.deferred = false;
    this.drawnState = null;
    const doc = this.session.doc;
    let next = doc.paragraphs();
    // An undo, redo or co-writer's change to the line a SmartType list is open on can move or remove the text
    // the list would replace. A change anywhere else leaves the list open.
    if (!this.changing && this.smart) {
      const id = this.smart.paragraphId, text = (list: readonly Paragraph[]) => { const found = list.find((p) => p.id === id); return found && plainText(found.runs); };
      if (text(this.drawn) !== text(next)) this.closeSmart();
    }
    if (!next.length) {
      if (!this.session.readOnly) {
        queueMicrotask(() => this.session.readOnly || doc.ydoc.transact(() => doc.paragraphs().length || doc.insertParagraph(0, { type: "action" }), "editor"));
        return;
      }
      // A read-only script may not be written to, so an empty one is drawn as one empty line.
      next = [EMPTY_LINE];
    }
    const previous = this.getSelection();
    // A co-writer's move leaves the caret's line at its height in the window, wherever its scene went.
    const caretTop = () => this.view.coordsAtPos(this.view.state.selection.head).top;
    const top = !this.pending && (this.session.movesArrived || this.session.isFollowingMoves) && this.showsCaret() ? caretTop() : undefined;
    const patch = doc.patchedRange(this.drawn, next);
    if (!patch && this.drawn !== next) this.liftMoved(next);
    const tr = this.view.state.tr;
    if (patch && patch.to - patch.from > 2) {
      // Draw from the end so later changes in text length leave the earlier positions alone.
      for (const part of drawingRanges(this.drawn, next, patch.from, patch.to).reverse()) this.redraw(tr, this.drawn, next, part);
    } else if (this.drawn !== next) this.redraw(tr, this.drawn, next, patch);
    if (remote && this.held && this.hasFocus()) {
      const left = this.lineLeft(this.held.head);
      if (left && !this.leftLine) app.toast("A co-writer removed the line you were on. Keep typing to start a new line.", "info");
      this.leftLine = left ?? this.leftLine;
    }
    this.drawn = next;
    this.drawnLead = doc.lead();
    // A caret this editor's own edit chose; otherwise the caret follows the text it was in (co-writing,
    // undo, another feature's replaceText).
    const target: TargetSelection | null = this.pending ?? (this.held && selectionNow(doc, this.held)) ?? previous;
    if (target) this.applySelection(tr, target);
    if (this.pending) tr.scrollIntoView();
    tr.setMeta(SYNC, true);
    this.syncs++;
    this.view.dispatch(tr);
    this.drawnDoc = this.view.state.doc;
    // The co-writers' carets that arrived during a composition count in the text that is drawn only now.
    if (deferred) this.setRemoteCursors(this.remoteCursors);
    // Still there after the change: a redraw of the lines around it can have taken it out.
    if (this.ghost) this.setGhostText(this.ghost);
    if (top !== undefined) (this.view.dom.closest(".editor-scroll") ?? this.view.dom).scrollTop += caretTop() - top;
  }

  /** Keep the line being typed out from under the messages. ProseMirror does the rest of the scrolling. */
  private scrollAboveMessages(): boolean {
    const scroll = this.view.dom.closest(".editor-scroll");
    if (scroll) {
      const caret = this.view.coordsAtPos(this.view.state.selection.head), covered = caret.bottom + 5 - readableBottom(scroll);
      if (covered > 0) scroll.scrollTop += Math.min(covered, Math.max(0, caret.top - 5 - scroll.getBoundingClientRect().top));
    }
    return false;
  }

  /** Whether the writer has the caret in view. */
  private showsCaret(): boolean {
    if (!this.hasFocus()) return false;
    const area = (this.view.dom.closest(".editor-scroll") ?? this.view.dom).getBoundingClientRect(), caret = this.view.coordsAtPos(this.view.state.selection.head);
    return caret.bottom > area.top && caret.top < area.bottom;
  }

  /**
   * When all that changed is that a block moved, take the shorter side of the move out of the drawing first; redraw()
   * then only puts it back. ProseMirror keeps what is drawn before and after a change, so a move made as one change
   * draws every line between the two places again, with its page breaks and marks.
   */
  private liftMoved(next: readonly Paragraph[]): void {
    const moved = movedBlock(this.drawn, next);
    if (!moved) return;
    const [start, end] = moved, { state } = this.view;
    const tr = state.tr, remaining = [...this.drawn.slice(0, start), ...this.drawn.slice(end)];
    this.redraw(tr, this.drawn, remaining);
    this.mapDecorations(tr);
    // Not dispatch(): the caret is not where it goes yet, so nobody hears of it.
    this.view.updateState(state.apply(tr));
    this.drawnDoc = this.view.state.doc;
    this.drawn = remaining;
  }

  /**
   * Replace the drawing of paragraphs that changed. Unchanged paragraphs are the same objects (the engine
   * keeps them), so the common prefix and suffix are found by identity; dual-dialogue blocks are redrawn
   * whole. Within that range only the part that differs is replaced, so decorations elsewhere stay put.
   */
  private redraw(tr: Transaction, previous: readonly Paragraph[], next: readonly Paragraph[], patch?: { from: number; to: number }): void {
    const min = Math.min(previous.length, next.length);
    let head = patch?.from ?? 0;
    const end = patch?.to ?? min;
    while (head < end && sameDisplay(previous[head]!, next[head]!)) head++;
    if (patch && head === end) return;
    let tail = patch ? next.length - patch.to : 0;
    while (tail < min - head && sameDisplay(previous[previous.length - 1 - tail]!, next[next.length - 1 - tail]!)) tail++;
    if (head === previous.length && head === next.length) return;
    for (let moved = true; moved; ) {
      moved = false;
      if (head > 0 && (continues(previous, head) || continues(next, head))) (head--, (moved = true));
      if (tail > 0 && (continues(previous, previous.length - tail) || continues(next, next.length - tail))) (tail--, (moved = true));
    }
    const doc = tr.doc;
    const { from, to, after } = drawingChange(doc, next, head, previous.length - tail, tail);
    const before = doc.slice(from, to).content;
    const start = before.findDiffStart(after);
    if (start === null) return;
    let { a: endA, b: endB } = before.findDiffEnd(after)!;
    const overlap = start - Math.min(endA, endB);
    if (overlap > 0) (endA += overlap, endB += overlap);
    const replacement = schema.topNodeType.create(null, after).slice(start, endB);
    // This slice comes from the exact target document. Letting ProseMirror fit it
    // like a paste can split dual dialogue when both columns changed together.
    tr.step(new ReplaceStep(from + start, from + endA, replacement));
  }

  /**
   * The line a caret has gone to, when a co-writer removed the one it is still drawn in and typing there would add to
   * someone else's words: at the end of the line above, or before the first line.
   */
  private lineLeft(position: Y.RelativePosition): string | null {
    const { doc } = this.session, selection = this.view.state.selection, id = this.currentParagraphId();
    if (!selection.empty || !position.item || !id || doc.has(id) || !Y.getItem(doc.ydoc.store, position.item).deleted) return null;
    const index = doc.absolutePosition(position)?.index;
    const at = index === undefined ? null : doc.positionAt(index);
    const length = at ? plainText(doc.paragraph(at.paragraphId).runs).length : 0;
    return at && length && (at.offset === length || !at.offset && !doc.indexOf(at.paragraphId)) ? at.paragraphId : null;
  }

  /** Where text for `at` goes: into a new line of its own when a co-writer removed the caret's line. */
  private ownLine(doc: ScreenplayDoc, at: TextPosition): TextPosition {
    if (this.leftLine !== at.paragraphId) return at;
    const target = pasteTarget(doc.paragraphs(), at);
    return { paragraphId: doc.insertParagraph(doc.indexOf(target.paragraphId) + (at.offset ? 1 : 0), { type: "action" }), offset: 0 };
  }

  // View to engine.

  private dispatch(tr: Transaction): void {
    const state = this.view.state;
    const sync = !!tr.getMeta(SYNC);
    // During IME composition ProseMirror keeps its own text; it reaches the engine when composition ends.
    if (!sync && tr.docChanged && !this.view.composing) return this.commit(state.apply(tr));
    if (tr.docChanged) {
      this.mapDecorations(tr);
      this.dropEditedPrintMarks(tr);
    }
    const next = state.apply(tr);
    if (sync && tr.docChanged && !tr.scrolledIntoView) updateGroups(this.view, next, "text");
    else this.view.updateState(next);
    if (!sync && tr.selectionSet) {
      this.storedMarks = this.begun = null;
      if (!tr.docChanged) this.leftLine = null;
      this.closeSmart();
    }
    // A redraw that leaves the caret and its line as they were is no news of the caret.
    if (!sameSelection(state, this.view.state)) {
      // A caret moved by a jump leaves a Bold turned on for the next letters behind, as a click elsewhere does.
      if (!tr.docChanged) this.storedMarks = null;
      this.emitSelection();
    }
  }

  /** Replay a change ProseMirror made to its own document onto the engine. */
  private commit(next: EditorState): void {
    const before = this.drawnDoc, after = next.doc;
    const start = before.content.findDiffStart(after.content);
    if (start === null) {
      this.view.updateState(this.view.state);
      return;
    }
    // Text with no line break gets its line break now (as session.edit would, a little later), before any body
    // offset below is worked out: it moves them all by one. The redraw it causes resets drawnLead, or, during a
    // composition, is put off after drawnState is taken, so the offsets below count in the text they are used on.
    if (!this.session.readOnly) this.session.doc.mend();
    let { a: endA, b: endB } = before.content.findDiffEnd(after.content)!;
    const overlap = start - Math.min(endA, endB);
    if (overlap > 0) (endA += overlap, endB += overlap);
    const removed = tokensBetween(before, start, endA), added = tokensBetween(after, start, endB);
    let head = 0;
    while (head < removed.length && head < added.length && sameToken(removed[head]!, added[head]!)) head++;
    let tail = 0;
    while (tail < removed.length - head && tail < added.length - head && sameToken(removed[removed.length - 1 - tail]!, added[added.length - 1 - tail]!)) tail++;
    const index = bodyIndexOf(before, start) + head;
    const count = removed.length - head - tail;
    const inserts = added.slice(head, added.length - tail);
    const selection = { anchor: bodyIndexOf(after, next.selection.anchor), head: bodyIndexOf(after, next.selection.head) };
    // These offsets count in the drawing (see bodyOffset). When a co-writer changed the document during a
    // composition, they are carried onto today's text as relative positions taken in the document as drawn, and the
    // replaced text is the characters that were drawn there, so a co-writer's text typed in between since is kept.
    const state = this.drawnState;
    const lead = this.drawnLead;
    const drawnOffset = (offset: number) => (offset <= index ? offset : Math.max(index + count, offset - inserts.length + count));
    // Undo puts the caret where the composition began.
    this.held = this.holdDrawn(drawnOffset(selection.anchor), drawnOffset(selection.head));
    const anchors = state ? [this.drawnAt(index), this.held.anchor, this.held.head] : null;
    const replaced = state && count ? bodyRanges(index, index + count, lead).flatMap(([from, to]) => charactersAt(this.session.doc.body, state, from, to)) : [];
    const absolute = (position: Y.RelativePosition) => this.session.doc.absolutePosition(position)?.index ?? 0;
    const syncs = this.syncs;
    this.change((doc) => {
      if (!anchors) {
        const from = doc.positionAt(bodyOffset(index, lead));
        if (!from) return;
        const at = count ? doc.deleteRange(from, doc.positionAt(bodyOffset(index + count, lead))!) : this.ownLine(doc, from);
        const end = this.insertTokens(doc, at, inserts);
        if (!count && at !== from) return end;
        // The caret counts in the new drawing, which is the engine's text now.
        const now = doc.lead();
        return { anchor: bodyOffset(selection.anchor, now), head: bodyOffset(selection.head, now) };
      }
      // A co-writer can have moved the replaced text since.
      const now = rangesOf(doc, follow(doc, replaced).map(({ to }) => to));
      for (const { start, end } of now.reverse()) doc.deleteRange(doc.positionAt(start)!, doc.positionAt(end)!);
      const from = doc.positionAt(absolute(anchors[0]!));
      if (!from) return;
      this.leftLine ??= this.lineLeft(anchors[1]!);
      const end = this.insertTokens(doc, this.ownLine(doc, from), inserts);
      // A caret after the committed text stays after it, also when a co-writer's text now follows it.
      const place = (offset: number, drawn: Y.RelativePosition) => (offset === index + inserts.length ? end : absolute(drawn));
      return { anchor: place(selection.anchor, anchors[1]!), head: place(selection.head, anchors[2]!) };
    });
    // Nothing changed in the engine: redraw the paragraphs the browser edited.
    if (this.syncs === syncs) this.view.updateState(this.view.state);
  }

  /** A body offset that counts in the drawing (see bodyOffset), tied to the character that was drawn before it. */
  private drawnAt(offset: number): Y.RelativePosition {
    const { body } = this.session.doc, at = bodyOffset(offset, this.drawnLead);
    return this.drawnState ? relativeAt(body, this.drawnState, at) : this.session.doc.relativePosition(at, -1);
  }

  private holdDrawn(anchor: number, head: number): Held {
    return { anchor: this.drawnAt(anchor), head: this.drawnAt(head), length: head - anchor };
  }

  /** Insert drawn tokens at a position; returns the position just after them. */
  private insertTokens(doc: ScreenplayDoc, at: TextPosition, tokens: Token[]): TextPosition {
    let position = { ...at };
    let text = "";
    let marks = "";
    const flush = () => {
      if (!text) return;
      const typed = typedText(doc.paragraphs()[doc.indexOf(position.paragraphId)]!.type, text);
      doc.insertText(position.paragraphId, position.offset, typed, marksFromKey(marks));
      position = { ...position, offset: position.offset + typed.length };
      text = "";
    };
    for (const token of tokens) {
      if ("type" in token) {
        flush();
        position = this.splitAt(doc, position, token.type);
      } else {
        if (token.marks !== marks) (flush(), (marks = token.marks));
        text += token.char;
      }
    }
    flush();
    return position;
  }

  /** Start a paragraph of `type` at a position: the text after it moves into that paragraph. */
  private splitAt(doc: ScreenplayDoc, at: TextPosition, type: ElementType): TextPosition {
    const paragraph = doc.paragraph(at.paragraphId);
    if (at.offset === 0 && plainText(paragraph.runs).length > 0) {
      // The engine opens a line above and leaves the text with its ID; swap the types to match.
      doc.splitParagraph(at.paragraphId, 0, paragraph.type);
      doc.setType(at.paragraphId, type);
      return { paragraphId: at.paragraphId, offset: 0 };
    }
    return { paragraphId: doc.splitParagraph(at.paragraphId, at.offset, type), offset: 0 };
  }

  /** Run a waiting composition commit now instead of on its timer. */
  private commitComposition(): void {
    if (!this.compositionTimers.size) return;
    for (const timer of this.compositionTimers) clearTimeout(timer);
    this.compositionTimers.clear();
    this.afterComposition();
  }

  private afterCompositionSoon(): void {
    const timer = setTimeout(() => {
      this.compositionTimers.delete(timer);
      this.afterComposition();
    }, 40);
    this.compositionTimers.add(timer);
  }

  private afterComposition(): void {
    if (this.view.composing) return;
    if (!this.view.state.doc.eq(this.drawnDoc)) this.commit(this.view.state);
    // Nothing reached the engine (the same text, or a commit it refused): take the view as drawn, so the redraw
    // below is not deferred again.
    if (this.view.state.doc !== this.drawnDoc) this.drawnDoc = this.view.state.doc;
    if (this.drawnState) {
      const { doc, selection } = this.view.state;
      this.held = this.holdDrawn(bodyIndexOf(doc, selection.anchor), bodyIndexOf(doc, selection.head));
    }
    if (this.deferred) this.sync();
    this.drawnState = null;
  }

  /** Run engine edits as one undoable change; the result says where the caret goes. */
  private change(run: (doc: ScreenplayDoc) => TargetSelection | TextPosition | void): void {
    if (this.session.readOnly) return;
    const syncs = this.syncs;
    let target: TargetSelection | null = null;
    this.changing = true;
    try {
      this.session.edit(() => {
        const result = run(this.session.doc);
        if (result) this.pending = target = "paragraphId" in result ? { anchor: result, head: result } : result;
      });
    } finally {
      this.changing = false;
      this.pending = null;
      this.leftLine = null;
    }
    if (this.syncs === syncs && target) this.select(target);
  }

  // Positions.

  private pmPosition(doc: PMNode, target: Target): number | null {
    const at = typeof target === "number" ? this.session.doc.positionAt(target) : target;
    if (!at) return null;
    const start = paragraphStart(doc, at.paragraphId);
    if (start === undefined) return null;
    const node = doc.nodeAt(start)!;
    return start + 1 + Math.max(0, Math.min(at.offset, node.content.size));
  }

  private textPosition(doc: PMNode, pos: number, bias: 1 | -1): TextPosition | null {
    let $pos = doc.resolve(pos);
    if ($pos.parent.type !== schema.nodes.paragraph) {
      const near = PMSelection.findFrom($pos, bias, true) ?? PMSelection.findFrom($pos, -bias as 1 | -1, true);
      if (!near) return null;
      $pos = near.$head;
    }
    return { paragraphId: $pos.parent.attrs.id, offset: $pos.parentOffset };
  }

  private applySelection(tr: Transaction, target: TargetSelection): boolean {
    // After typing, ProseMirror has usually mapped the caret into the right paragraph already.
    const resolve = (at: Target, mapped: PMSelection["$head"]) => {
      if (typeof at !== "number" && mapped.parent.type === schema.nodes.paragraph && mapped.parent.attrs.id === at.paragraphId) {
        return mapped.start() + Math.max(0, Math.min(at.offset, mapped.parent.content.size));
      }
      return this.pmPosition(tr.doc, at);
    };
    const anchor = resolve(target.anchor, tr.selection.$anchor);
    const head = target.anchor === target.head ? anchor : resolve(target.head, tr.selection.$head);
    if (anchor === null || head === null) return false;
    tr.setSelection(TextSelection.create(tr.doc, anchor, head));
    return true;
  }

  private select(target: TargetSelection, scroll = true): void {
    this.leftLine = null;
    const tr = this.view.state.tr;
    if (!this.applySelection(tr, target)) return;
    if (scroll) tr.scrollIntoView();
    tr.setMeta(SYNC, true);
    this.view.dispatch(tr);
  }

  /** The selection in script order. */
  private range(): Range | null {
    const selection = this.getSelection();
    if (!selection) return null;
    const doc = this.session.doc;
    const { anchor, head } = selection;
    if (!doc.has(anchor.paragraphId) || !doc.has(head.paragraphId)) return null;
    const forward = doc.bodyIndex(anchor) <= doc.bodyIndex(head);
    const from = forward ? anchor : head, to = forward ? head : anchor;
    return { from, to, collapsed: samePosition(from, to) };
  }

  /** The part of each paragraph a range covers. */
  private pieces(range: Range): { id: string; from: number; to: number; paragraph: Paragraph }[] {
    const paragraphs = this.session.doc.paragraphs();
    const first = this.session.doc.indexOf(range.from.paragraphId), last = this.session.doc.indexOf(range.to.paragraphId);
    return paragraphs.slice(first, last + 1).map((paragraph, i) => ({
      id: paragraph.id, paragraph,
      from: i === 0 ? range.from.offset : 0,
      to: first + i === last ? range.to.offset : plainText(paragraph.runs).length,
    }));
  }

  // Input.

  /** Typed text goes through the same caps and parenthesis rules before or after the browser inserts it. */
  textInput(from: number, to: number, text: string): boolean {
    if (this.session.readOnly) return true;
    // Composition text stays in ProseMirror until the input method commits it; then the whole change is
    // diffed against the last drawing (commit), since these positions would not match the engine.
    if (this.view.composing || this.view.state.doc !== this.drawnDoc) return false;
    const doc = this.view.state.doc;
    const a = this.textPosition(doc, from, 1), b = this.textPosition(doc, to, -1);
    if (!a || !b || !this.session.doc.has(a.paragraphId) || !this.session.doc.has(b.paragraphId)) return false;
    const marks = this.storedMarks;
    // "(" on an empty Dialogue line starts a parenthetical, as Tab does there. One Undo gives back the empty line.
    const line = text === "(" && samePosition(a, b) ? this.session.doc.paragraph(a.paragraphId) : null;
    const wrap = line?.type === "dialogue" && !plainText(line.runs);
    if (wrap) this.session.undo.stopCapturing();
    this.change((engine) => {
      if (wrap) engine.setType(a.paragraphId, "parenthetical");
      return this.typeAt(engine, engine.deleteRange(a, b), text, marks);
    });
    this.storedMarks = null;
    if (/^\s$/.test(text)) this.startScene();
    this.refreshSmart(true);
    return true;
  }

  /** "INT. " typed on an action line starts a scene, except in a stage play. An Undo step of its own: one Undo leaves the line as it was typed. */
  private startScene(): void {
    const at = this.range()?.from;
    if (!at || documentTemplate(this.session.doc) === "stage") return;
    const paragraph = this.session.doc.paragraph(at.paragraphId), text = plainText(paragraph.runs);
    if (at.offset !== text.length || !startsScene(paragraph.type, text)) return;
    this.session.undo.stopCapturing();
    this.change((doc) => {
      doc.setType(at.paragraphId, "sceneHeading");
      doc.rewriteText(at.paragraphId, typedText("sceneHeading", text));
      return at;
    });
    this.session.undo.stopCapturing();
  }

  private typeAt(doc: ScreenplayDoc, at: TextPosition, text: string, marks: Marks | null): TextPosition {
    at = this.ownLine(doc, at);
    const paragraph = doc.paragraph(at.paragraphId);
    const typed = text === "\n" ? text : typedText(paragraph.type, text);
    if (paragraph.type === "parenthetical") {
      const plan = parentheticalInput(plainText(paragraph.runs), at.offset, typed);
      if (plan) {
        if (plan.insert) doc.insertText(at.paragraphId, plan.at, plan.insert, marks ?? {});
        return { paragraphId: at.paragraphId, offset: plan.caret };
      }
    }
    doc.insertText(at.paragraphId, at.offset, typed, marks ?? {});
    return { paragraphId: at.paragraphId, offset: at.offset + typed.length };
  }

  private keyDown(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229 || this.view.composing) return false;
    const begun = this.begun;
    this.begun = null;
    this.afterComposition();
    if (this.ghost && this.ghostKey(event)) return true;
    if (this.smart && this.smartKey(event)) return true;
    if (event.key === "Escape" && app.ui.focusMode) { app.setFocusMode(false); return true; }
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    // Read-only: keys that would edit do nothing, and the browser must not edit the DOM behind the engine.
    if (this.session.readOnly && !modified && ["Enter", "Tab", "Backspace", "Delete"].includes(event.key)) return true;
    switch (event.key) {
      case "Enter":
        if (event.metaKey || event.ctrlKey) break;
        if (event.shiftKey) this.insertLineBreak();
        else if (!begun || begun.step !== this.session.undo.undoStack.at(-1) || !this.isEmptyAt(begun.id)) this.enter();
        return true;
      case "Tab":
        if (modified) break;
        this.tab(event.shiftKey);
        return true;
      case "Backspace":
        return modified && this.insideLine(0) ? false : this.backspace();
      case "Delete":
        return modified && this.insideLine(1) ? false : this.forwardDelete();
    }
    if (!event.metaKey && !event.ctrlKey) return false;
    // In the app a real key press for a menu command never gets here: the main process takes it first and runs
    // the command (src/main/index.ts). Keys that do arrive (a browser, synthetic test input) run here, once,
    // and the handled key is cancelled so neither the window's handler nor the menu sees it again.
    const command = this.options.commands().find((c) => c.accelerator && matchesAccelerator(event, c.accelerator));
    if (!command) return false;
    void app.runCommand(command.id);
    return true;
  }

  /**
   * Letting Chromium insert a letter first makes it walk the script to locate the caret. In revised
   * text the redraw can move the caret again. Take over only when the browser and editor agree on
   * the insertion point. Leave composition, spelling, replacements and punctuation to the browser.
   */
  private insertLetter(event: InputEvent): boolean {
    const { view } = this, { doc, selection } = view.state;
    if (!isDesktop || doc.firstChild?.type !== schema.nodes.group || this.session.readOnly) return false;
    if (!event.isTrusted || !event.cancelable || event.defaultPrevented || event.isComposing || this.compositionTimers.size) return false;
    if (!selection.empty || !event.data || !/^[a-zA-Z0-9]$/.test(event.data)) return false;
    const [at, more] = event.getTargetRanges();
    if (more || !at?.collapsed || at.startContainer.nodeType !== Node.TEXT_NODE || !view.dom.contains(at.startContainer)) return false;
    const pos = view.posAtDOM(at.startContainer, at.startOffset);
    return pos === selection.head && this.textInput(pos, pos, event.data);
  }

  private beforeInput(event: InputEvent): boolean {
    if (event.inputType === "insertText" && this.insertLetter(event)) {
      event.preventDefault();
      return true;
    }
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      // The same read-only rule as the Undo command.
      if (this.session.readOnly) return true;
      if (event.inputType === "historyUndo") this.session.undo.undo();
      else this.session.undo.redo();
      return true;
    }
    if (/^delete((Word|SoftLine|HardLine)Backward|(Word|SoftLine)Forward)$/.test(event.inputType)) return this.deleteUnit(event);
    // Native formatting would change the DOM behind the engine's back; the Format menu does it instead.
    if (event.inputType.startsWith("format")) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  /**
   * Whether the caret has text of its line on the deleting side, for a word or line delete to reach. ProseMirror stops
   * those keys at the edge of a line and over a selection of several lines.
   */
  private insideLine(side: 0 | 1): boolean {
    const { empty, $head } = this.view.state.selection;
    return empty && $head.parentOffset !== (side ? $head.parent.content.size : 0);
  }

  /**
   * Option+Delete and Command+Delete, either way. ProseMirror takes any deletion before the caret for a plain Backspace,
   * which removes one character, and finds the others by comparing text, which can pick the wrong one of two equal words.
   */
  private deleteUnit(event: InputEvent): boolean {
    const range = this.range(), [target] = event.getTargetRanges(), { view } = this;
    if (view.composing || !range || !target) return false;
    event.preventDefault();
    const forward = event.inputType.endsWith("Forward"), { paragraphId: id, offset } = range.from;
    const edge = forward ? view.posAtDOM(target.endContainer, target.endOffset, -1) : view.posAtDOM(target.startContainer, target.startOffset, 1);
    const at = this.textPosition(view.state.doc, edge, forward ? -1 : 1);
    // Never past the line.
    const end = at?.paragraphId === id ? at.offset : forward ? plainText(this.session.doc.paragraph(id).runs).length : 0;
    if (!range.collapsed || end === offset || this.leftLine) return forward ? this.forwardDelete() : this.backspace();
    const from = Math.min(offset, end);
    this.change((doc) => (doc.deleteText(id, from, Math.abs(end - offset)), { paragraphId: id, offset: from }));
    this.refreshSmart(!forward);
    return true;
  }

  /** Return: a new paragraph of the next element, Final Draft style. `complete` finishes the line first, in the same Undo step. */
  enter(complete?: (doc: ScreenplayDoc) => TextPosition): void {
    const range = this.range();
    if (!range) return;
    // Undo takes back one line at a time, however fast the lines were typed.
    this.session.undo.stopCapturing();
    const overrides = { ...returnKeyFlow({ fdx: storedFdx(this.session.doc) }), ...app.setting<Partial<Record<ElementType, ElementType>>>("editor.nextElement", {}) };
    this.change((doc) => {
      const at = complete?.(doc) ?? doc.deleteRange(range.from, range.to), id = at.paragraphId;
      const paragraph = doc.paragraph(id);
      const text = plainText(paragraph.runs), length = text.length;
      const { empty, atEnd } = enterContext(paragraph.type, text, at.offset);
      const changed = EMPTY_ENTER[paragraph.type];
      if (empty && changed) {
        if (length) doc.deleteText(id, 0, length);
        doc.setType(id, changed);
        return { paragraphId: id, offset: 0 };
      }
      if (at.offset === 0 && length && !atEnd) {
        doc.splitParagraph(id, 0, paragraph.type);
        return at;
      }
      if (!atEnd) return { paragraphId: doc.splitParagraph(id, at.offset), offset: 0 };
      const type = nextElement(paragraph.type, overrides);
      if (paragraph.dual && !DIALOGUE_FAMILY.has(type)) {
        // Leaving dual dialogue: the new paragraph goes below the whole block.
        const paragraphs = doc.paragraphs();
        let last = doc.indexOf(id);
        while (last + 1 < paragraphs.length && paragraphs[last + 1]!.dual?.block === paragraph.dual.block) last++;
        return { paragraphId: doc.insertParagraph(last + 1, { type }), offset: 0 };
      }
      return { paragraphId: doc.splitParagraph(id, length, type), offset: 0 };
    });
    // What is typed on the new line has its own Undo, so taking it back leaves the completed line.
    if (complete) this.session.undo.stopCapturing();
    this.closeSmart();
  }

  insertLineBreak(): void {
    const range = this.range();
    if (!range) return;
    this.change((doc) => {
      return this.typeAt(doc, doc.deleteRange(range.from, range.to), "\n", null);
    });
  }

  tab(shift: boolean): void {
    const range = this.range();
    if (!range || !range.collapsed) return;
    const at = range.from, id = at.paragraphId;
    this.session.undo.stopCapturing();
    this.change((doc) => {
      const paragraph = doc.paragraph(id);
      const text = plainText(paragraph.runs);
      const action = tabAction(paragraph.type, !text, shift);
      const dual = paragraph.dual ? { dual: paragraph.dual } : {};
      if (!action) return;
      if (action.kind === "setType") {
        doc.setType(id, action.type);
        return at;
      }
      if (action.kind === "parenthetical") {
        if (!text) {
          doc.setType(id, "parenthetical");
          doc.insertText(id, 0, "()");
          return { paragraphId: id, offset: 1 };
        }
        let created: string;
        if (at.offset === 0) created = doc.insertParagraph(doc.indexOf(id), { type: "parenthetical", runs: [{ text: "()" }], ...dual });
        else if (at.offset >= text.length) {
          created = doc.splitParagraph(id, text.length, "parenthetical");
          doc.insertText(created, 0, "()");
        } else {
          const rest = doc.splitParagraph(id, at.offset, "dialogue");
          created = doc.insertParagraph(doc.indexOf(rest), { type: "parenthetical", runs: [{ text: "()" }], ...dual });
        }
        return { paragraphId: created, offset: 1 };
      }
      if (!text || text === "()") {
        if (text) doc.deleteText(id, 0, text.length);
        doc.setType(id, "dialogue");
        return { paragraphId: id, offset: 0 };
      }
      const following = doc.paragraphs()[doc.indexOf(id) + 1];
      if (following?.type === "dialogue" && !plainText(following.runs)) return { paragraphId: following.id, offset: 0 };
      return { paragraphId: doc.splitParagraph(id, text.length, "dialogue"), offset: 0 };
    });
    this.closeSmart();
  }

  backspace(): boolean {
    const range = this.range();
    if (!range) return false;
    if (!range.collapsed) {
      this.change((doc) => doc.deleteRange(range.from, range.to));
      this.closeSmart();
      return true;
    }
    if (this.dropLeftLine()) return true;
    const at = range.from, id = at.paragraphId;
    const doc = this.session.doc;
    if (at.offset > 0) {
      const size = graphemeLength(plainText(doc.paragraphs()[doc.indexOf(id)]!.runs), at.offset, false);
      this.change((engine) => (engine.deleteText(id, at.offset - size, size), { paragraphId: id, offset: at.offset - size }));
      this.refreshSmart(true);
      return true;
    }
    const index = doc.indexOf(id);
    if (index === 0) return true;
    const previousLength = plainText(doc.paragraphs()[index - 1]!.runs).length;
    this.change((engine) => {
      const kept = engine.mergeWithPrevious(id);
      return kept === id ? { paragraphId: id, offset: 0 } : { paragraphId: kept, offset: previousLength };
    });
    this.closeSmart();
    return true;
  }

  forwardDelete(): boolean {
    const range = this.range();
    if (!range) return false;
    if (!range.collapsed) return this.backspace();
    if (this.dropLeftLine()) return true;
    const at = range.from, id = at.paragraphId;
    const doc = this.session.doc;
    const paragraphs = doc.paragraphs();
    const index = doc.indexOf(id);
    const text = plainText(paragraphs[index]!.runs);
    if (at.offset < text.length) {
      const size = graphemeLength(text, at.offset, true);
      this.change((engine) => (engine.deleteText(id, at.offset, size), at));
      return true;
    }
    const following = paragraphs[index + 1];
    if (!following) return true;
    this.change((engine) => {
      const kept = engine.mergeWithPrevious(following.id);
      return kept === following.id ? { paragraphId: kept, offset: 0 } : at;
    });
    return true;
  }

  /** The first delete after a co-writer removed the caret's line was meant for that line, not for the one the caret went to. */
  private dropLeftLine(): boolean {
    const left = this.leftLine !== null;
    this.leftLine = null;
    return left;
  }

  // Clipboard.

  private copy(event: ClipboardEvent, cut: boolean): boolean {
    const range = this.range();
    if (!range || range.collapsed || !event.clipboardData) return false;
    event.preventDefault();
    const paragraphs = selectedParagraphs(this.session.doc.paragraphs(), range.from, range.to);
    event.clipboardData.setData("text/plain", clipboardText(paragraphs));
    event.clipboardData.setData(CLIPBOARD_TYPE, clipboardJson(paragraphs));
    if (cut) this.change((doc) => doc.deleteRange(range.from, range.to));
    return true;
  }

  private paste(event: ClipboardEvent): boolean {
    const data = event.clipboardData;
    if (!data) return false;
    event.preventDefault();
    if (this.session.readOnly || !this.canPaste()) return true;
    const json = data.getData(CLIPBOARD_TYPE) || undefined;
    const rtf = data.getData("text/rtf") || undefined;
    const html = data.getData("text/html") || undefined;
    const text = data.getData("text/plain") || undefined;
    // Chromium on macOS often omits text/rtf from DataTransfer even when apps like Final Draft place
    // public.rtf on NSPasteboard. Read native clipboard flavors via main-process Electron on multi-line
    // (or plain-text-empty) trusted pastes so single-word pastes stay synchronous and never race typing.
    if (isDesktop && !json && !rtf && event.isTrusted && (!text || text.includes("\n") || text.includes("\r"))) {
      void this.pasteWhenRead(desktop.invoke<RichClipboard>("clipboard:read-rich").catch(() => null), (native) => {
        let finalRtf = rtf;
        let finalHtml = html;
        let finalText = text;
        if (native) {
          const norm = (value: string) => value.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").trim();
          const sameText = !text || !native.text || norm(text) === norm(native.text);
          if (sameText) {
            if (native.rtf) finalRtf = native.rtf;
            if (!finalHtml && native.html) finalHtml = native.html;
            if (!finalText && native.text) finalText = native.text;
          }
        }
        this.pasteData(json, finalText, finalRtf || finalHtml ? { rtf: finalRtf, html: finalHtml } : undefined);
      });
      return true;
    }
    this.pasteData(json, text, rtf || html ? { rtf, html } : undefined);
    return true;
  }

  /** A paste comes after the text that an input method has just confirmed. While that is still open, it has no place to go. */
  private canPaste(): boolean {
    this.afterComposition();
    if (this.view.composing) app.toast(PASTE_AGAIN, "info");
    return !this.view.composing;
  }

  async pasteLiteral(reading: string | Promise<string>): Promise<void> {
    if (this.canPaste()) await this.pasteWhenRead(reading, (text) => {
      const range = this.range();
      if (!text || !range) return;
      const normalized = text.replace(/\r\n?/g, "\n");
      this.change((doc) => {
        return this.insertRuns(doc, doc.deleteRange(range.from, range.to), [{ text: normalized }]);
      });
      this.closeSmart();
    });
  }

  /**
   * Co-writers' edits take the selection along while the clipboard is read. If the writer types, moves it
   * or goes to another field, the paste has lost its place. It also mustn't replace what a co-writer wrote inside the selection.
   */
  private async pasteWhenRead<T>(reading: T | Promise<T>, paste: (read: T) => void): Promise<void> {
    const { session } = this, held = this.hold(), focused = this.hasFocus();
    const where = (held: Held | null) => {
      const at = held && selectionNow(session.doc, held);
      return at && { ...at, text: session.doc.body.toString().slice(Math.min(at.anchor, at.head), Math.max(at.anchor, at.head)) };
    };
    const text = where(held)?.text, read = await reading;
    if (this.view.isDestroyed || this.session !== session || session.readOnly) return;
    const then = where(held);
    if ((!focused || this.hasFocus()) && then?.text === text && JSON.stringify(then) === JSON.stringify(where(this.hold()))) paste(read);
    else app.toast(PASTE_AGAIN, "info");
  }

  /** Paste clipboard contents at the selection: runs into the paragraph, or whole paragraphs. */
  pasteData(json: string | undefined, text: string | undefined, rich?: RichClipboardData): void {
    const resolved = readClipboardWithMeta(json, text, this.session.script(), rich);
    if (!resolved?.structured && !json && text && !this.session.readOnly) {
      for (const listener of this.plainTextPasteListeners) {
        if (listener(text)) {
          this.closeSmart();
          return;
        }
      }
    }
    const pasted = resolved?.pasted ?? null;
    const range = this.range();
    if (!pasted || !range) return;
    this.change((doc) => {
      const stay = !range.collapsed && leavesDualBlock(doc.paragraphs(), range.from, range.to);
      return this.insertPasted(doc, doc.deleteRange(range.from, range.to), pasted, stay);
    });
    this.closeSmart();
  }

  /** `stay` keeps whole paragraphs at `at` even inside a dual-dialogue block (see leavesDualBlock). */
  private insertPasted(doc: ScreenplayDoc, at: TextPosition, pasted: Pasted, stay = false): TextPosition {
    if ("runs" in pasted) return this.insertRuns(doc, at, pasted.runs);
    let target = stay ? at : pasteTarget(doc.paragraphs(), at);
    if (target.paragraphId !== at.paragraphId) {
      // Moved after the block onto its empty last line: insertParagraphsAt would fill that line, which belongs to the
      // block and is not where the caret was, so the paste goes on a new line below it.
      const index = doc.indexOf(target.paragraphId);
      if (!plainText(doc.paragraphs()[index]!.runs)) target = { paragraphId: doc.insertParagraph(index + 1, { type: "action" }), offset: 0 };
    }
    const ids = doc.insertParagraphsAt(target, pasted.paragraphs);
    const last = ids.at(-1);
    return last ? { paragraphId: last, offset: plainText(doc.paragraphs()[doc.indexOf(last)]!.runs).length } : at;
  }

  /**
   * Drag and drop. Moving text deletes it at the source and inserts it at the drop point, so the
   * paragraphs in between keep their IDs (a diff of ProseMirror's move would rewrite all of them).
   */
  private drop(event: DragEvent, moved: boolean): boolean {
    const found = this.view.posAtCoords({ left: event.clientX, top: event.clientY });
    const target = found && this.textPosition(this.view.state.doc, found.pos, 1);
    const doc = this.session.doc;
    if (!target || !doc.has(target.paragraphId)) return false;
    const range = moved ? this.range() : null;
    let pasted: Pasted | null;
    if (range && !range.collapsed) {
      const at = doc.bodyIndex(target);
      if (at >= doc.bodyIndex(range.from) && at <= doc.bodyIndex(range.to)) return true;
      const json = clipboardJson(selectedParagraphs(doc.paragraphs(), range.from, range.to));
      pasted = readClipboard(json, undefined, this.session.script());
    } else {
      pasted = readClipboard(
        event.dataTransfer?.getData(CLIPBOARD_TYPE) || undefined,
        event.dataTransfer?.getData("text/plain") || undefined,
        this.session.script(),
        {
          rtf: event.dataTransfer?.getData("text/rtf") || undefined,
          html: event.dataTransfer?.getData("text/html") || undefined,
        },
      );
    }
    if (!pasted) return false;
    const content = pasted;
    this.change((engine) => {
      const anchor = engine.relativePosition(engine.bodyIndex(target), 0);
      const leaves = !!range && !range.collapsed && leavesDualBlock(engine.paragraphs(), range.from, range.to);
      if (range && !range.collapsed) engine.deleteRange(range.from, range.to);
      const index = engine.absolutePosition(anchor)?.index;
      const at = index === undefined ? null : engine.positionAt(index);
      // Dropped on the line the move just joined outside text onto: it stays at the drop point, as a paste does.
      return at ? this.insertPasted(engine, at, content, leaves && at.paragraphId === range!.from.paragraphId) : undefined;
    });
    return true;
  }

  private insertRuns(doc: ScreenplayDoc, at: TextPosition, runs: Run[]): TextPosition {
    at = this.ownLine(doc, at);
    const paragraph = doc.paragraphs()[doc.indexOf(at.paragraphId)]!, type = paragraph.type;
    // Plain text pasted inside a note or a breakdown tag joins it, as typed text does.
    const around: Partial<Run> = (at.offset > 0 ? cutRuns(paragraph.runs, at.offset - 1, at.offset)[0] : undefined) ?? {};
    let offset = at.offset;
    for (const run of runs) {
      const text = typedText(type, run.text);
      // Each run keeps its own formatting, as a paste of whole paragraphs does: bold and the like, notes, style
      // and Final Draft extras (breakdown tags). One run's formatting never runs on into the next. A run with a
      // note, style or extras of its own takes nothing from the text it lands in.
      const attributes: Record<string, unknown> = Object.fromEntries(MARKS.filter((mark) => run[mark]).map((mark) => [mark, true]));
      const from = run.note || run.styleExtra || Object.keys(run.fdx ?? {}).length ? run : around;
      if (from.note) attributes.note = true;
      if (from.styleExtra) attributes.styleExtra = from.styleExtra;
      for (const [key, value] of Object.entries(from.fdx ?? {})) attributes[`fdx:${key}`] = value;
      doc.insertFormatted(at.paragraphId, offset, text, attributes);
      offset += text.length;
    }
    return { paragraphId: at.paragraphId, offset };
  }

  // SmartType.

  private refreshSmart(show: boolean): void {
    const range = show ? this.range() : null;
    if (!range?.collapsed) return this.closeSmart();
    const doc = this.session.doc;
    const paragraphs = doc.paragraphs();
    const paragraph = paragraphs[doc.indexOf(range.from.paragraphId)]!;
    const result = suggestions(paragraph.type, plainText(paragraph.runs), range.from.offset, paragraphs.filter((p) => p !== paragraph), doc.meta.get("editor.smartType.v1"));
    if (!result) return this.closeSmart();
    this.smart = { ...result, paragraphId: paragraph.id, index: result.exact ? -1 : 0 };
    this.emitSmart();
  }

  closeSmart(): void {
    if (!this.smart) return;
    this.smart = null;
    this.emitSmart();
  }

  private ghostKey(event: KeyboardEvent): boolean {
    const ghost = this.ghost!;
    if (event.key === "Escape") { this.clearGhost(); return true; }
    if (event.key !== "ArrowRight" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || ghost.pending || !ghost.text) return false;
    const selection = this.getSelection();
    const at = (p: Position | undefined) => p?.paragraphId === ghost.paragraphId && p.offset === ghost.offset;
    if (!at(selection?.anchor) || !at(selection?.head)) return false;
    // Its own undo step: neither the typing before it nor the typing after it is undone with it.
    this.session.undo.stopCapturing();
    this.change((doc) => {
      doc.insertText(ghost.paragraphId, ghost.offset, ghost.text);
      return { paragraphId: ghost.paragraphId, offset: ghost.offset + ghost.text.length };
    });
    this.session.undo.stopCapturing();
    return true;
  }

  private clearGhost(): void {
    const ghost = this.ghost;
    if (!ghost) return;
    this.setGhostText(null);
    ghost.onDismiss?.();
  }

  setGhostText(ghost: GhostText | null): void {
    if (!ghost && !this.ghost) return;
    this.takeCaret();
    this.ghost = ghost;
    const pos = ghost ? this.pmPosition(this.view.state.doc, ghost) : null;
    this.replaceDecorations(GHOST_SOURCE, ghost && pos !== null ? [Decoration.widget(pos, () => ghostWidget(ghost), {
      side: 1, key: `ghost-${ghost.pending ? "pending" : ghost.text}`, source: GHOST_SOURCE, ignoreSelection: true,
    })] : []);
  }

  /** Whether the caret is on this line and nothing is written there yet. */
  private isEmptyAt(id: string): boolean {
    const range = this.range();
    return !!range && range.from.paragraphId === id && range.to.paragraphId === id && !plainText(this.session.doc.paragraph(range.from.paragraphId).runs);
  }

  private smartKey(event: KeyboardEvent): boolean {
    const smart = this.smart!;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const last = smart.items.length - 1;
      const index = event.key === "ArrowDown" ? (smart.index < last ? smart.index + 1 : 0) : smart.index > 0 ? smart.index - 1 : last;
      this.smart = { ...smart, index };
      this.emitSmart();
      return true;
    }
    if ((event.key === "Enter" || event.key === "Tab") && smart.index >= 0) {
      const item = smart.items[smart.index]!;
      // Return on a name, a time of day or a transition finishes the line and goes on. A scene's INT. or its location,
      // which end in a space, wait for the rest of the heading.
      if (event.key === "Enter" && !event.shiftKey && !item.endsWith(" ")) {
        this.enter((doc) => this.complete(doc, smart, item));
        const at = this.range()?.from.paragraphId;
        this.begun = at ? { id: at, step: this.session.undo.undoStack.at(-1) } : null;
      }
      else this.acceptSmart(smart.index);
      return true;
    }
    if (event.key === "Escape") {
      this.closeSmart();
      return true;
    }
    return false;
  }

  private complete(doc: ScreenplayDoc, smart: SmartTypeState, item: string): TextPosition {
    doc.deleteText(smart.paragraphId, smart.from, smart.to - smart.from);
    doc.insertText(smart.paragraphId, smart.from, item);
    return { paragraphId: smart.paragraphId, offset: smart.from + item.length };
  }

  acceptSmart(index: number): void {
    const smart = this.smart;
    const item = smart?.items[index];
    if (!smart || item === undefined) return;
    this.change((doc) => this.complete(doc, smart, item));
    // A location ends in " - " and leads straight into the times of day.
    if (item.endsWith(" ")) this.refreshSmart(true);
    else this.closeSmart();
  }

  onSmartChange(listener: () => void): () => void {
    this.smartListeners.add(listener);
    return () => this.smartListeners.delete(listener);
  }

  private emitSmart(): void {
    for (const listener of this.smartListeners) listener();
  }

  // Decorations.

  /** Until the first scene is started, its empty heading shows what one looks like, also between acts planned in Outline. */
  private visibleDecorations({ doc, selection }: EditorState): DecorationSet {
    // A selection inside an inline note reveals its original editable text, including adjacent spaces.
    const open = this.decorations.find(selection.from, selection.to, spec => spec.note);
    if (open.length) {
      const hidden = open.flatMap(d => {
        const pos = doc.resolve(d.from);
        return [d, ...this.decorations.find(d.from, d.from, spec => spec.noteMarker),
          ...this.decorations.find(pos.start(), pos.end(), spec => spec.wrap)];
      });
      return this.decorations.remove(hidden);
    }
    let at = -1;
    for (let i = 0, pos = 0; i < doc.childCount; pos += doc.child(i++).nodeSize) {
      const { type, attrs, content } = doc.child(i);
      if (type === schema.nodes.paragraph && attrs.type !== "sceneHeading" && (!content.size || PLANNING.has(attrs.type))) continue;
      if (type !== schema.nodes.paragraph || content.size || attrs.type !== "sceneHeading" || at >= 0) return this.decorations;
      at = pos;
    }
    if (at < 0) return this.decorations;
    return this.decorations.add(doc, [Decoration.node(at, at + 2, { class: "editor-placeholder", "data-placeholder": PLACEHOLDER })]);
  }

  /** A right-click on a proofreading mark opens a menu of its corrections. Anywhere else it opens the one with Cut, Copy and Paste. */
  private contextMenu(event: MouseEvent): boolean {
    const pos = this.view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos, { selection } = this.view.state;
    const mark = pos === undefined ? undefined : this.decorations.find(pos, pos, (spec) => typeof spec.onMenu === "function")[0];
    if (!mark) return false;
    // In a longer selection the click is about all of it: Cut, Copy and Paste.
    if (!selection.empty && pos! >= selection.from && pos! <= selection.to && (selection.from < mark.from || selection.to > mark.to)) return false;
    event.preventDefault();
    // The menu is about this word, and its Cut and Copy act on the selection.
    this.view.dispatch(this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, mark.from, mark.to)));
    (mark.spec.onMenu as () => void)();
    return true;
  }

  private click(pos: number): boolean {
    const hits = this.decorations.find(pos, pos, (spec) => typeof spec.onClick === "function");
    const panel = this.options.activePanel?.();
    const hit = hits.find(d => d.spec.source === panel) ?? hits[0];
    if (hit) (hit.spec.onClick as () => void)();
    return false;
  }

  private mapDecorations(tr: Transaction): void {
    this.decorations = this.decorations.map(tr.mapping, tr.doc);
    // An edit or Undo between paints moves the marks still waiting to be drawn, too.
    for (const batch of this.batches) {
      batch.remove = batch.remove.map(tr.mapping, tr.doc);
      batch.add = batch.add.map(tr.mapping, tr.doc);
    }
  }

  private cancelDrawing(): void {
    clearTimeout(this.drawTimer);
    this.drawTimer = undefined;
    this.batches = [];
  }

  private scheduleDrawing(): void {
    if (this.drawTimer !== undefined || !this.batches.length) return;
    this.drawTimer = setTimeout(() => {
      this.drawTimer = undefined;
      if (!this.composed()) {
        this.takeCaret();
        const batch = this.batches.shift();
        if (batch) {
          this.decorations = this.decorations.remove(batch.remove.find()).add(this.view.state.doc, batch.add.find());
          updateGroups(this.view, this.view.state, "highlights");
        }
      }
      this.scheduleDrawing();
    }, this.composed() ? 50 : 0);
  }

  private replaceDecorations(source: string, decorations: Decoration[], draw?: "gradual"): void {
    this.takeCaret();
    // Compare with what is actually on screen if a newer check overtakes an earlier one.
    if (this.batches.length) this.batches = this.batches.filter(batch => batch.source !== source);
    const next = replaceSource(this.view.state.doc, this.decorations, source, decorations, draw && this.batches);
    this.scheduleDrawing();
    if (next === this.decorations) return;
    this.decorations = next;
    this.view.updateState(this.view.state);
  }

  setDecorations(source: string, list: Highlight[], draw?: "gradual"): void {
    // Switching views takes the editor away before what is drawn in it is cleared.
    if (this.view.isDestroyed) return;
    const doc = this.view.state.doc;
    const map = paragraphPositions(doc);
    const decorations: Decoration[] = [];
    for (const item of list) {
      const line = map.get(item.paragraphId);
      if (!line) continue;
      const { start, node } = line;
      const attrs = { class: item.className, ...(item.title ? { title: item.title } : {}) };
      const spec = { source, onClick: item.onClick, onMenu: item.onMenu };
      if (item.from === undefined || item.to === undefined) {
        decorations.push(Decoration.node(start, start + node.nodeSize, attrs, spec));
        continue;
      }
      const size = node.content.size;
      const a = start + 1 + Math.max(0, Math.min(item.from, size)), b = start + 1 + Math.max(0, Math.min(item.to, size));
      if (b > a) decorations.push(Decoration.inline(a, b, attrs, spec));
    }
    this.replaceDecorations(source, decorations, draw);
  }

  setRemoteCursors(cursors: RemoteCursor[]): void {
    this.remoteCursors = cursors;
    const doc = this.view.state.doc;
    const decorations: Decoration[] = [];
    for (const cursor of cursors) {
      const anchor = this.pmPosition(doc, cursor.anchor), head = this.pmPosition(doc, cursor.head);
      if (anchor === null || head === null) continue;
      const color = SAFE_COLOR.test(cursor.color) ? cursor.color : "#8b857b";
      decorations.push(Decoration.widget(head, () => remoteCaret(cursor.name, color), {
        side: 1, key: `cursor-${cursor.clientId}-${color}-${cursor.name}`, source: CURSOR_SOURCE, ignoreSelection: true,
      }));
      if (anchor !== head) {
        decorations.push(Decoration.inline(Math.min(anchor, head), Math.max(anchor, head), {
          class: "editor-remote-selection", style: `background-color: color-mix(in srgb, ${color} 24%, transparent)`,
        }, { source: CURSOR_SOURCE }));
      }
    }
    this.replaceDecorations(CURSOR_SOURCE, decorations);
  }

  setPageBreaks(breaks: PageBreakMark[]): void {
    // Widgets follow edits through ProseMirror transaction mapping. Skip a full decoration update when
    // pagination reports identical paragraph-relative boundaries, even if the script changed elsewhere.
    const snapshot = JSON.stringify(breaks);
    // Mapping drops a widget whose spot was deleted, and Undo does not bring it back, so an equal snapshot is
    // only enough while every widget drawn for it is still in the set.
    if (snapshot === this.pageBreakSnapshot
      && this.decorations.find(undefined, undefined, (spec) => spec.source === PAGE_SOURCE).length === this.pageBreakCount) return;
    this.pageBreakSnapshot = snapshot;
    const doc = this.view.state.doc;
    const map = paragraphPositions(doc);
    const decorations: Decoration[] = [];
    for (const mark of breaks) {
      const line = map.get(mark.paragraphId);
      if (!line) continue;
      const { start, node } = line;
      const inline = mark.offset > 0 && mark.offset < node.content.size;
      const $start = doc.resolve(start);
      // A break before a paragraph in a dual block goes above the whole block.
      const pos = inline ? start + 1 + mark.offset : $start.parent.type === schema.nodes.column ? $start.before($start.depth - 1) : start;
      const key = JSON.stringify([mark, inline ? node.attrs.type : "block"]);
      // A surviving widget must not retain this update's caret and its entire document.
      decorations.push(Decoration.widget(pos, pageBreak.bind(null, mark, inline), { side: -1, key, source: PAGE_SOURCE, ignoreSelection: true }));
    }
    this.pageBreakCount = decorations.length;
    const caret = this.showsCaret() ? this.view.state.selection : null;
    this.replaceDecorations(PAGE_SOURCE, decorations);
    // Let the browser lay out all the new page breaks together. Don't pull someone back to a
    // caret they've moved, or scroll an editor they've since left.
    if (caret) requestAnimationFrame(() => {
      const { view } = this;
      if (!view.isDestroyed && view.hasFocus() && view.state.selection === caret && !this.showsCaret()) {
        view.dispatch(view.state.tr.scrollIntoView());
      }
    });
  }

  setPrintMarks(marks: PrintMarks): void {
    // As with page breaks: an equal snapshot is enough only while everything drawn for it is still there.
    const snapshot = JSON.stringify(marks);
    if (snapshot === this.printMarks?.snapshot
      && this.decorations.find(undefined, undefined, (spec) => spec.source === PRINT_SOURCE).length === this.printMarks.count) return;
    const doc = this.view.state.doc;
    const map = paragraphPositions(doc);
    const decorations: Decoration[] = [];
    for (const { paragraphId, text } of marks.continued) {
      const line = map.get(paragraphId);
      if (!line) continue;
      const { start, node } = line;
      // Printing drops spaces after the name, so one typed there stands in for the mark's own.
      const shown = node.textContent.endsWith(" ") ? text.trimStart() : text;
      // An attribute that CSS draws (editor.css): with no text in the page there is nothing to select, copy or find.
      decorations.push(Decoration.node(start, start + node.nodeSize, { "data-continued": shown }, { source: PRINT_SOURCE }));
    }
    for (const { paragraphId, offset } of marks.hanging) {
      const line = map.get(paragraphId);
      if (!line || offset >= line.node.content.size) continue;
      const { start } = line;
      decorations.push(Decoration.inline(start + 1 + offset, start + 2 + offset, { class: "editor-hang" }, { source: PRINT_SOURCE }));
    }
    for (const { paragraphId, right } of marks.numbers) {
      const line = map.get(paragraphId);
      if (!line) continue;
      const { start, node } = line;
      decorations.push(Decoration.node(start, start + node.nodeSize, { style: `--editor-number-right: ${right.toFixed(4)}` }, { source: PRINT_SOURCE, number: true }));
    }
    for (const { paragraphId, from, to } of marks.notes) {
      const line = map.get(paragraphId);
      if (!line || to > line.node.content.size) continue;
      const { start } = line;
      const at = start + 1 + from, end = start + 1 + to, text = doc.textBetween(at, end);
      decorations.push(Decoration.inline(at, end, { class: "editor-note-fold" }, { source: PRINT_SOURCE, note: true }));
      decorations.push(Decoration.widget(at, (view, getPos) => {
        const button = document.createElement("button");
        button.className = "editor-note-marker";
        button.type = "button";
        button.title = text.trim();
        button.setAttribute("aria-label", `Show note, ${button.title}`);
        button.onmousedown = event => event.preventDefault();
        button.onclick = () => {
          const pos = getPos();
          if (pos === undefined || view.isDestroyed) return;
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + graphemeLength(text, 0, true))));
          view.focus();
        };
        return button;
      }, { side: -1, source: PRINT_SOURCE, noteMarker: true, ignoreSelection: true, key: `note-${text}` }));
    }
    for (const { paragraphId, starts, tall } of marks.wraps) {
      const line = map.get(paragraphId);
      if (!line) continue;
      const { start, node } = line;
      const spec = { source: PRINT_SOURCE, wrap: true };
      decorations.push(Decoration.node(start, start + node.nodeSize, { class: "editor-print-wrap" }, spec));
      for (const offset of starts) {
        if (offset <= 0 || offset >= node.content.size || node.nodeAt(offset - 1)?.type === schema.nodes.softBreak) continue;
        decorations.push(Decoration.widget(start + 1 + offset, () => {
          const end = document.createElement("span");
          end.className = "editor-wrap-break";
          return end;
        }, { side: -1, key: "wrap-break", ...spec, ignoreSelection: true }));
      }
      for (const offset of tall) {
        if (offset >= node.content.size) continue;
        const at = start + 1 + offset;
        const text = node.textBetween(offset, Math.min(offset + 16, node.content.size), "", "\n");
        decorations.push(Decoration.inline(at, at + graphemeLength(text, 0, true), { class: "editor-tall-line" }, spec));
      }
    }
    const drew = !!this.printMarks?.count;
    this.printMarks = { snapshot, count: decorations.length };
    if (drew || decorations.length) this.replaceDecorations(PRINT_SOURCE, decorations);
  }

  /** What printing adds to a paragraph is out of date as soon as its text changes, until the pages are laid out again. */
  private dropEditedPrintMarks(tr: Transaction): void {
    // Redrawing around text an input method is composing could end the composition.
    if (!this.printMarks?.count || this.view.composing) return;
    const stale: Decoration[] = [];
    tr.mapping.maps.forEach((map, i) => map.forEach((_from, _to, from, to) => {
      const later = tr.mapping.slice(i + 1);
      const $from = tr.doc.resolve(later.map(from, -1)), $to = tr.doc.resolve(later.map(to, 1));
      // Between paragraphs, the ones on either side did not change.
      const start = $from.parent.isTextblock ? $from.start() : $from.pos + 1, end = $to.parent.isTextblock ? $to.end() : $to.pos - 1;
      // Editing outside the note must not make a folded note flash open on every key.
      const noteChanged = this.decorations.find($from.pos, $to.pos, spec => spec.note || spec.noteMarker).length > 0;
      if (start <= end) stale.push(...this.decorations.find(start, end, spec =>
        // A pushed-out scene number stays put while its heading is typed, rather than jumping back onto the text.
        spec.source === PRINT_SOURCE && !spec.number && (noteChanged || !spec.note && !spec.noteMarker)));
    }));
    if (stale.length) this.decorations = this.decorations.remove(stale);
  }

  // The bridge.

  focus(): void {
    this.view.focus();
  }

  getSelection(): Selection | null {
    const { doc, selection } = this.view.state;
    const anchor = this.textPosition(doc, selection.anchor, selection.anchor <= selection.head ? 1 : -1);
    const head = this.textPosition(doc, selection.head, selection.head < selection.anchor ? 1 : -1);
    return anchor && head ? { anchor, head } : null;
  }

  setSelection(anchor: Position, head: Position = anchor): void {
    this.select({ anchor, head });
  }

  /** The selection, to restore() after any edits. */
  hold(): Held | null {
    const selection = this.getSelection();
    return selection && holdSelection(this.session.doc, selection);
  }

  restore(held: Held | null | undefined): void {
    const at = held && selectionNow(this.session.doc, held);
    if (at) this.select(at);
  }

  revealParagraph(paragraphId: string, options: { select?: boolean; offset?: number; ifNeeded?: boolean } = {}): void {
    const start = paragraphStart(this.view.state.doc, paragraphId);
    if (start === undefined) return;
    if (options.select) {
      // Words typed after a jump to a scene never go in front of its INT., and Return starts the line under it.
      const { attrs, content } = this.view.state.doc.nodeAt(start)!;
      this.setSelection({ paragraphId, offset: options.offset ?? (attrs.type === "sceneHeading" ? content.size : 0) });
    }
    if (options.ifNeeded) {
      const scroll = this.view.dom.closest(".editor-scroll");
      if (scroll) {
        const rect = scroll.getBoundingClientRect(), node = this.view.state.doc.nodeAt(start)!;
        const at = this.view.coordsAtPos(start + 1 + Math.max(0, Math.min(options.offset ?? 0, node.content.size)));
        if (at.top < rect.top || at.bottom > rect.bottom) scroll.scrollTop += at.top - rect.top - rect.height / 2;
        if (at.left < rect.left || at.right > rect.right) scroll.scrollLeft += at.left - rect.left - rect.width / 2;
        return;
      }
    }
    const dom = this.view.nodeDOM(start);
    if (dom instanceof HTMLElement) dom.scrollIntoView({ block: "center" });
  }

  currentParagraphId(): string | null {
    const { $head } = this.view.state.selection;
    return $head.parent.type === schema.nodes.paragraph ? $head.parent.attrs.id : null;
  }

  currentElementType(): ElementType | null {
    const { $head } = this.view.state.selection;
    return $head.parent.type === schema.nodes.paragraph ? $head.parent.attrs.type : null;
  }

  setElementType(type: ElementType, sceneNumber?: string): void {
    this.afterComposition();
    const range = this.range();
    if (!range) return;
    const selection = this.getSelection()!;
    // Where each changed paragraph's old offsets land once its parentheses are added or removed.
    const shifts = new Map<string, (offset: number) => number>();
    this.change((doc) => {
      for (const { id, paragraph } of this.pieces(range)) {
        if (!range.collapsed && id === range.to.paragraphId && range.to.offset === 0 && id !== range.from.paragraphId) continue;
        if (paragraph.type === type) continue;
        const text = plainText(paragraph.runs);
        if (type === "parenthetical" && text.trim()) {
          if (!text.endsWith(")")) doc.insertText(id, text.length, ")");
          if (!text.startsWith("(")) (doc.insertText(id, 0, "(", {}), shifts.set(id, (offset) => offset + 1));
        } else if (paragraph.type === "parenthetical" && unwrapParenthetical(text) !== text) {
          // The parentheses themselves, inside any spaces around them.
          const open = text.indexOf("("), close = text.lastIndexOf(")");
          doc.deleteText(id, close, 1);
          doc.deleteText(id, open, 1);
          shifts.set(id, (offset) => offset - Number(offset > open) - Number(offset > close));
        }
        if (sceneNumber !== undefined) doc.setField(id, "sceneNumber", sceneNumber);
        doc.setType(id, type);
      }
      const shift = (at: Position) => ({ paragraphId: at.paragraphId, offset: shifts.get(at.paragraphId)?.(at.offset) ?? at.offset });
      return { anchor: shift(selection.anchor), head: shift(selection.head) };
    });
    this.emitSelection();
  }

  toggleMark(mark: Mark): void {
    const range = this.range();
    if (!range || this.session.readOnly) return;
    if (range.collapsed) {
      const current = this.storedMarks ?? this.marksAt(range.from);
      this.storedMarks = { ...current, [mark]: !current[mark] };
      this.emitSelection();
      return;
    }
    const pieces = this.pieces(range).filter((piece) => piece.to > piece.from);
    const all = covers(pieces, mark);
    const selection = this.getSelection()!;
    this.change((doc) => {
      for (const piece of pieces) doc.format(piece.id, piece.from, piece.to - piece.from, { [mark]: !all });
      return selection;
    });
  }

  activeMarks(): Marks {
    const range = this.range();
    if (!range) return {};
    if (range.collapsed) {
      const marks = this.storedMarks ?? this.marksAt(range.from);
      return Object.fromEntries(MARKS.filter((mark) => marks[mark]).map((mark) => [mark, true]));
    }
    const pieces = this.pieces(range).filter((piece) => piece.to > piece.from);
    if (!pieces.length) return {};
    return Object.fromEntries(MARKS.filter((mark) => covers(pieces, mark)).map((mark) => [mark, true]));
  }

  /** The marks typing at a position would continue. */
  marksAt(at: TextPosition): Marks {
    const paragraph = this.session.doc.paragraphs()[this.session.doc.indexOf(at.paragraphId)];
    const marks: Marks = {};
    if (!paragraph) return marks;
    let pos = 0;
    for (const run of paragraph.runs) {
      const end = pos + run.text.length;
      if (at.offset > pos && at.offset <= end) {
        for (const mark of MARKS) if (run[mark]) marks[mark] = true;
        break;
      }
      pos = end;
    }
    return marks;
  }

  insertParagraphs(paragraphs: NewParagraph[], at?: Position): string[] {
    const list: Paragraph[] = paragraphs.map((p) => ({ id: "", type: p.type, runs: p.runs ?? (p.text ? [{ text: p.text }] : []) }));
    if (!list.length) return [];
    let ids: string[] = [];
    const after = this.currentParagraphId() ?? this.session.doc.paragraphs().at(-1)!.id;
    this.change((doc) => {
      if (at) ids = doc.insertParagraphsAt(at, list);
      else {
        let index = doc.indexOf(after) + 1;
        ids = list.map((p) => doc.insertParagraph(index++, { type: p.type, runs: p.runs }));
      }
      const last = ids.at(-1)!;
      return { paragraphId: last, offset: plainText(doc.paragraphs()[doc.indexOf(last)]!.runs).length };
    });
    return ids;
  }

  /** One undo step of its own, changing only the words that differ (see replaceInDocument). */
  replaceText(paragraphId: string, from: number, to: number, text: string): void {
    replaceInDocument(this.session, paragraphId, from, to, text);
  }

  deleteParagraphs(paragraphIds: readonly string[]): void {
    deleteInDocument(this.session, paragraphIds);
  }

  hasFocus(): boolean {
    return this.view.hasFocus();
  }

  selectionRectAt(position: Position): { left: number; top: number; bottom: number; areaTop: number; areaRight: number } | null {
    const { selection, doc } = this.view.state;
    const pos = this.pmPosition(doc, position);
    if (this.mouseSelecting || selection.empty || pos === null || !this.hasFocus()) return null;
    const area = (this.view.dom.closest(".editor-scroll") ?? this.view.dom).getBoundingClientRect();
    try {
      const at = this.view.coordsAtPos(pos, 1);
      if (at.bottom <= area.top || at.top >= area.bottom || at.left < area.left || at.left > area.right) return null;
      return { left: at.left, top: at.top, bottom: at.bottom, areaTop: area.top, areaRight: area.right };
    } catch {
      return null;
    }
  }

  onSelectionChange(listener: (selection: Selection | null) => void): () => void {
    this.selectionListeners.add(listener);
    return () => this.selectionListeners.delete(listener);
  }

  onPlainTextPaste(listener: (text: string) => boolean): () => void {
    this.plainTextPasteListeners.add(listener);
    return () => this.plainTextPasteListeners.delete(listener);
  }

  private emitSelection(): void {
    // Typing, moving the caret or accepting a suggestion all end it.
    this.clearGhost();
    if (!this.selectionListeners.size) return;
    const selection = this.getSelection();
    for (const listener of this.selectionListeners) listener(selection);
  }
}

/** Whether the same part of the same lines is selected, wherever in the script they are. A slice of an empty line has nothing in it. */
function sameSelection(a: EditorState, b: EditorState): boolean {
  const part = ({ doc, selection: { $from, $to, anchor, head } }: EditorState) =>
    ({ anchor: anchor - $from.start(), head: head - $from.start(), line: $from.parent, lines: doc.slice($from.start(), $to.end(), true) });
  const x = part(a), y = part(b);
  return x.anchor === y.anchor && x.head === y.head && x.line.sameMarkup(y.line) && x.lines.eq(y.lines);
}

/** Every character in the pieces has the mark. */
function covers(pieces: { from: number; to: number; paragraph: Paragraph }[], mark: Mark): boolean {
  return pieces.every((piece) => {
    let at = 0;
    return piece.paragraph.runs.every((run) => {
      const start = at;
      at += run.text.length;
      return at <= piece.from || start >= piece.to || !!run[mark];
    });
  });
}

function ghostWidget(ghost: GhostText): HTMLElement {
  const span = document.createElement("span");
  span.className = ghost.pending ? "editor-ghost editor-ghost-pending" : "editor-ghost";
  span.contentEditable = "false";
  // Not script text; the feature that shows it announces it separately.
  span.setAttribute("aria-hidden", "true");
  span.textContent = ghost.pending ? " …" : ghost.text;
  return span;
}

function remoteCaret(name: string, color: string): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "editor-remote-caret";
  caret.style.borderColor = color;
  const label = document.createElement("span");
  label.className = "editor-remote-label";
  label.style.backgroundColor = color;
  label.textContent = name;
  caret.append(label);
  return caret;
}

function pageBreak(mark: PageBreakMark, inline: boolean): HTMLElement {
  const root = document.createElement("span");
  root.className = `editor-pagebreak${inline ? " editor-pagebreak-inline" : ""}`;
  root.contentEditable = "false";
  const part = (className: string, text = "") => {
    const element = document.createElement("span");
    element.className = className;
    element.textContent = text;
    root.append(element);
  };
  if (mark.more) part("editor-pagebreak-more", typeof mark.more === "string" ? mark.more : "(MORE)");
  if (mark.sceneBottom) part("editor-scene-bottom", mark.sceneBottom);
  part("editor-pagebreak-end");
  part("editor-pagebreak-gap");
  part("editor-pagebreak-number", `${mark.pageNumber}.`);
  if (mark.sceneTop) part("editor-scene-top", mark.sceneTop);
  if (mark.contd) part("editor-pagebreak-contd", mark.contd);
  return root;
}
