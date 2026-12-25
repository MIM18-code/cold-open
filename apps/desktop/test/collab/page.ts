// The script editor without a browser: the app's own EditorController, over a stand-in for ProseMirror's view. It keeps
// the state, hands over keys, letters and compositions as ProseMirror does, and has a caret of its own that the editor
// hears of a moment later, as a browser does.
import { registerHooks } from "node:module";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import type { EditorProps } from "prosemirror-view";

import type { DocumentSession } from "../../src/renderer/core/session.ts";

export { Decoration, DecorationSet } from "prosemirror-view";

type Handlers = Record<string, (view: unknown, event: object) => boolean>;
interface Props extends EditorProps { state: EditorState; dispatchTransaction(tr: Transaction): void }

export class EditorView {
  state: EditorState;
  composing = false;
  isDestroyed = false;
  /** Where the browser has its caret. */
  caret = { anchor: 0, head: 0 };
  readonly dom = {
    closest: () => null, contains: () => true, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
    ownerDocument: { getSelection: () => ({ anchorNode: this, anchorOffset: this.caret.anchor, focusNode: this, focusOffset: this.caret.head }) },
  };
  private readonly props: Props;
  private composed = 0;

  constructor(_mount: unknown, props: Props) {
    this.props = props;
    this.state = props.state;
  }

  updateState(state: EditorState): void {
    this.state = state;
    this.caret = { anchor: state.selection.anchor, head: state.selection.head };
  }
  dispatch(tr: Transaction): void { this.props.dispatchTransaction(tr); }
  setProps(): void {}
  hasFocus(): boolean { return true; }
  posAtDOM(_node: unknown, offset: number): number { return offset; }
  coordsAtPos() { return { left: 0, right: 0, top: 0, bottom: 0 }; }
  destroy(): void { this.isDestroyed = true; }

  fire(type: string, event: object = {}): void { (this.props.handleDOMEvents as Handlers)[type]?.(this, event); }

  key(key: string): boolean {
    this.fire("keydown");
    return !!(this.props.handleKeyDown as Handlers[string])(this, { key });
  }
  type(letter: string): void {
    this.key(letter);
    const { from, to } = this.state.selection;
    if (!this.props.handleTextInput!.call(undefined as never, this as never, from, to, letter, () => this.state.tr)) this.dispatch(this.state.tr.insertText(letter, from, to));
  }
  /** An arrow key moves the browser's caret; report() tells the editor. */
  arrow(step: number): void {
    this.key("ArrowRight");
    this.caret = { anchor: this.caret.head + step, head: this.caret.head + step };
  }
  report(): void {
    const { doc, tr } = this.state, selection = TextSelection.create(doc, this.caret.anchor, this.caret.head);
    if (!selection.eq(this.state.selection)) this.dispatch(tr.setSelection(selection));
  }
  /** The input method shows this text in place of what it showed before. */
  compose(text: string): void {
    const { to, from } = this.state.selection;
    this.composing = true;
    this.dispatch(this.state.tr.insertText(text, this.composed ? to - this.composed : from, to));
    this.composed = text.length;
  }
  endComposition(): void {
    this.composing = false;
    this.composed = 0;
    this.fire("compositionend");
  }
}

registerHooks({ resolve: (name, context, next) => next(name === "prosemirror-view" ? import.meta.url : name, context) });
Object.assign(globalThis, { window: Object.assign(new EventTarget(), { desktop: { platform: "darwin", on: () => () => {}, invoke: async () => null } }) });

/** Opens a script in an editor. */
export async function openEditor(session: DocumentSession) {
  const { EditorController } = await import("../../src/renderer/features/editor/controller.ts");
  const { app } = await import("../../src/renderer/core/app.ts");
  const editor = new EditorController(undefined as never, session, { commands: () => [] });
  return { app, editor, view: editor.view as unknown as EditorView };
}
