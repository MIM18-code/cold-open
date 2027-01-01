// How features talk to the script editor without depending on its internals. The editor feature implements
// this and registers it with app.setEditor(); everything else reads app.editor (null while no editor is mounted).
import type { ElementType, Mark, Marks, Run } from "@screenplay/engine";

import type { DocumentSession } from "./session.ts";

/** A caret position: a paragraph and a character offset into its text. */
export interface Position {
  paragraphId: string;
  offset: number;
}

export interface Selection {
  anchor: Position;
  head: Position;
}

/**
 * A highlight drawn over the script. Inline when from/to are given, otherwise the whole paragraph.
 * Each source (proofreading, find, revisions, compare) owns its own set and replaces it wholesale.
 */
export interface Decoration {
  paragraphId: string;
  from?: number;
  to?: number;
  /** CSS class added to the range or paragraph. Features style their own classes. */
  className: string;
  /** Tooltip. */
  title?: string;
  /** Called when the writer clicks the decorated text. */
  onClick?: () => void;
  /** Called for a right-click on the decorated text, after the text is selected. */
  onMenu?: () => void;
}

/** Another writer's caret and selection, from the co-writing awareness state. */
export interface RemoteCursor {
  clientId: number;
  name: string;
  color: string;
  anchor: Position;
  head: Position;
}

/** A page break the editor should draw: the page that starts at this paragraph (and line within it, for split paragraphs). */
export interface PageBreakMark {
  paragraphId: string;
  /** Character offset in the paragraph where the new page starts; 0 for a break before the paragraph. */
  offset: number;
  pageNumber: string;
  /** Text to show at the bottom of the previous page and top of the new one, such as (MORE) and (CONT'D). */
  more?: boolean | string;
  contd?: string;
  sceneBottom?: string;
  sceneTop?: string;
}

/** What printing adds to the script's own lines. Drawn, but never part of the text, a selection, a copy or a search. */
export interface PrintMarks {
  /** Cues that print with an automatic (CONT'D), and the text printed after the name. */
  continued: { paragraphId: string; text: string }[];
  /** Hyphens that print just past the margin, so the line ends where the printed one does. */
  hanging: Position[];
  /** Text omitted from a printed line. The writer can still open and edit the note. */
  notes: { paragraphId: string; from: number; to: number }[];
  /** Right scene numbers a long heading pushes out, and where they end in inches from the paper's left edge. */
  numbers: { paragraphId: string; right: number }[];
  /** Printed line starts within paragraphs where the browser uses a different font. */
  wraps: { paragraphId: string; starts: number[]; tall: number[] }[];
}

/** Suggested text drawn in grey after a caret position. It is not part of the script until accepted. */
export interface GhostText extends Position {
  text: string;
  /** Show a placeholder while the suggestion is on its way. */
  pending?: boolean;
  /** Called when the editor clears the suggestion itself: Esc, typing, moving the caret, or accepting it. */
  onDismiss?: () => void;
}

export interface NewParagraph {
  type: ElementType;
  text?: string;
  runs?: Run[];
}

export interface EditorBridge {
  /** Show another document. App.setSession calls this before anyone hears of the new session (see there). */
  bind?(session: DocumentSession): void;
  focus(): void;
  getSelection(): Selection | null;
  setSelection(anchor: Position, head?: Position): void;
  /** Scroll a paragraph into view, optionally placing the caret in it: at `offset`, or else at the end of a scene heading and the start of any other line. */
  revealParagraph(paragraphId: string, options?: { select?: boolean; offset?: number; ifNeeded?: boolean }): void;
  /** The paragraph holding the caret. */
  currentParagraphId(): string | null;
  /** The element type at the caret, for toolbars. */
  currentElementType(): ElementType | null;
  /** `sceneNumber` is a number the retyped lines take in the same edit (Restore Omitted Scene). */
  setElementType(type: ElementType, sceneNumber?: string): void;
  toggleMark(mark: Mark): void;
  /**
   * Bold, italic and underline at the caret, for toolbars: what typing would continue (including a mark just
   * toggled with no text selected), or the marks that cover the whole selection. onSelectionChange fires when
   * these change, so a toolbar reads them in its selection listener.
   */
  activeMarks(): Marks;
  /** Insert paragraphs after the caret's paragraph (or at a position), as one undoable edit. Returns their IDs. */
  insertParagraphs(paragraphs: NewParagraph[], at?: Position): string[];
  /** Replace text in one paragraph, as one undoable edit (proofreading fixes, find and replace). */
  replaceText(paragraphId: string, from: number, to: number, text: string): void;
  /** Delete whole paragraphs as one undoable edit. */
  deleteParagraphs(paragraphIds: readonly string[]): void;
  /** Use gradual drawing for large sets of highlights that leave line heights and wrapping unchanged. */
  setDecorations(source: string, decorations: Decoration[], draw?: "gradual"): void;
  setRemoteCursors(cursors: RemoteCursor[]): void;
  /** Show or clear a suggestion. → accepts it while the caret sits at its position, as one undoable edit. */
  setGhostText(ghost: GhostText | null): void;
  setPageBreaks(breaks: PageBreakMark[]): void;
  /** Editing a paragraph takes its marks away until the next call, so a cue being retyped never shows a stale one. */
  setPrintMarks?(marks: PrintMarks): void;
  /**
   * Where a text position inside a selection is drawn, in window coordinates, for a control that floats beside the
   * selection. Null with nothing selected, while the script does not have focus, while the writer is still dragging
   * a selection out with the mouse, and when the position is scrolled out of the script's visible area, whose top is
   * `areaTop`. onSelectionChange fires when the drag ends and when the script gains or loses focus.
   */
  /** Whether the script itself has keyboard focus. */
  hasFocus?(): boolean;
  selectionRectAt?(at: Position): { left: number; top: number; bottom: number; areaTop: number; areaRight?: number } | null;
  /** The caret or selection moved, the text of its lines changed, or a mark was toggled at the caret. Not for edits elsewhere in the script. */
  onSelectionChange(listener: (selection: Selection | null) => void): () => void;
  /** Insert plain text literally into the current element, once it is read, without parsing or Auto-format. */
  pasteLiteral?(text: string | Promise<string>): Promise<void>;
  /** Handle incoming plain text before normal paste. Return true when the text was inserted. */
  onPlainTextPaste(listener: (text: string) => boolean): () => void;
}
