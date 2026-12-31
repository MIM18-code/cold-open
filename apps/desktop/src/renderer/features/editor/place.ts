// The writer's place in the script. A zoom, a sidebar or the window's width makes every page above taller or shorter,
// so the scroll position from before would show pages far away. The caret's line stays at its height in the window if
// it was on screen, and otherwise the top line does. A script shown from its very top stays there.
import { Selection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { Component } from "react";

import { paragraphStart } from "./schema.ts";

export interface Place {
  paragraphId: string;
  offset: number;
  /** Pixels from the top of the scrolling area to the line. */
  top: number;
  /** The line is the caret's, and stays on screen. */
  caret: boolean;
  /** Nothing was scrolled away above the page. */
  atTop: boolean;
}

export class PlaceKeeper {
  private readonly view: EditorView;
  private readonly scroll: HTMLElement;
  private height: number;
  /** The last place put back. It counts until the writer moves, so that rounding and a full stop at either end of the script never add up. */
  private kept: { place: Place; scrollTop: number; state: EditorView["state"] } | null = null;

  constructor(view: EditorView, scroll: HTMLElement) {
    this.view = view;
    this.scroll = scroll;
    this.height = scroll.clientHeight;
  }

  /** Where the writer is now. Call it before the page changes. */
  find(): Place | null {
    const { view, scroll, kept } = this, { state } = view, { selection } = state;
    if (kept && kept.scrollTop === scroll.scrollTop && kept.state.doc === state.doc && kept.state.selection.eq(selection)) return kept.place;
    const area = scroll.getBoundingClientRect(), caret = view.coordsAtPos(selection.head);
    if (caret.bottom > area.top && caret.top < area.top + this.height) return this.placeAt(selection.head, true);
    const text = view.dom.getBoundingClientRect();
    const line = view.posAtCoords({ left: area.left + scroll.clientWidth / 2, top: Math.max(area.top, text.top) + 1 });
    return line && this.placeAt(Selection.near(state.doc.resolve(line.pos)).head, false);
  }

  /** Scroll so that the place is where it was. */
  restore(place: Place): void {
    const { view, scroll } = this, { state } = view;
    const start = place.caret ? undefined : paragraphStart(state.doc, place.paragraphId);
    if (!place.caret && start === undefined) return;
    if (place.atTop) scroll.scrollTop = 0;
    const line = view.coordsAtPos(start === undefined ? state.selection.head : start + 1 + Math.min(place.offset, state.doc.nodeAt(start)!.content.size));
    const at = line.top - scroll.getBoundingClientRect().top, lowest = scroll.clientHeight - (line.bottom - line.top);
    if (!place.atTop || (place.caret && at > lowest)) {
      const by = at - (place.caret ? Math.min(place.top, lowest) : place.top);
      if (Math.abs(by) >= 0.5) scroll.scrollTop += by;
    }
    // At the top the lines move without any scrolling, and what is drawn beside a line follows the scrolling.
    if (place.atTop) scroll.dispatchEvent(new Event("scroll"));
    this.height = scroll.clientHeight;
    this.kept = { place, scrollTop: scroll.scrollTop, state };
  }

  /** The scrolling area has a new height. A caret that was on screen stays there. */
  resized(): void {
    if (this.height === this.scroll.clientHeight) return;
    const place = this.find();
    if (place?.caret) this.restore(place);
    this.height = this.scroll.clientHeight;
  }

  private placeAt(pos: number, caret: boolean): Place | null {
    const { parent, parentOffset } = this.view.state.doc.resolve(pos), paragraphId = parent.attrs.id as string | undefined;
    return paragraphId ? { paragraphId, offset: parentOffset, top: this.view.coordsAtPos(pos).top - this.scroll.getBoundingClientRect().top, caret, atTop: this.scroll.scrollTop <= 0 } : null;
  }
}

/** Where the scrolling area stops being readable: at its bottom edge, or at the messages over it. */
export function readableBottom(scroll: Element): number {
  const { bottom } = scroll.getBoundingClientRect(), messages = document.querySelector(".toasts")?.getBoundingClientRect();
  return messages?.height ? Math.min(bottom, messages.top) : bottom;
}

/** Runs `run` when `look` changes, while the page is still drawn the old way. Hooks have nothing for that moment. */
export class BeforeChange extends Component<{ look: unknown; run(): void }> {
  getSnapshotBeforeUpdate(previous: { look: unknown }): null {
    if (previous.look !== this.props.look) this.props.run();
    return null;
  }
  componentDidUpdate(): void {}
  render(): null { return null; }
}
