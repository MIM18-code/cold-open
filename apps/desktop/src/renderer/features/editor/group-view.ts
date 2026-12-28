import type { EditorState } from "prosemirror-state";
import type { EditorView, NodeViewConstructor } from "prosemirror-view";

// Let Chromium skip offscreen text only after a real layout. Guessing the height moves page breaks
// and can put a jump to a distant scene several screens away from its target.
let sizes: ResizeObserver | undefined;
function measure(group: Element): void {
  group.classList.remove("editor-measured");
  sizes ??= new ResizeObserver((entries, observer) => {
    for (const { target, contentRect } of entries) {
      if (!contentRect.height) continue;
      observer.unobserve(target);
      target.classList.add("editor-measured");
    }
  });
  sizes.observe(group);
}

const deferred = new WeakMap<EditorView, Set<Element>>();

/** Restoring the native selection forces layout. Keep the measured heights of
 * offscreen groups until the caret is back. Text edits need fresh heights
 * before the next jump. Painting colors and underlines leaves line sizes alone. */
export function updateGroups(view: EditorView, state: EditorState, change: "text" | "highlights"): void {
  if (deferred.has(view)) return view.updateState(state);
  const pending = new Set<Element>();
  deferred.set(view, pending);
  try {
    view.updateState(state);
  } finally {
    deferred.delete(view);
    if (change === "text" || state.doc !== view.state.doc) for (const group of pending) measure(group);
  }
}

export const groupView: NodeViewConstructor = (_node, view) => {
  const dom = document.createElement("div");
  dom.className = "editor-group";
  // A group starts in normal layout. If it stays visible (for example after
  // restoring the caret), Chromium may never send a visibility change for it.
  let skipped = typeof ContentVisibilityAutoStateChangeEvent === "undefined";
  dom.addEventListener("contentvisibilityautostatechange", event => {
    skipped = (event as ContentVisibilityAutoStateChangeEvent).skipped;
  });
  measure(dom);
  return {
    dom, contentDOM: dom,
    update() {
      // Visible groups resize naturally. A page break or remote edit in skipped text needs a
      // fresh measurement. Reading layout here would force one reflow per group at pagination.
      if (skipped) {
        const pending = deferred.get(view);
        if (pending) pending.add(dom);
        else measure(dom);
      }
      return true;
    },
    ignoreMutation: change => change.type === "attributes" && change.target === dom,
    destroy() {
      deferred.get(view)?.delete(dom);
      sizes?.unobserve(dom);
    },
  };
};

/** A change of font, line width or page layout can rewrap even the paragraphs nobody edited. */
export function watchGroupLayout(mount: HTMLElement): () => void {
  const measureAll = () => mount.querySelectorAll(".editor-group").forEach(measure);
  measureAll();
  let width: number | undefined;
  const resize = new ResizeObserver(([entry]) => {
    const next = entry!.contentRect.width;
    if (width !== undefined && width !== next) measureAll();
    width = next;
  });
  resize.observe(mount);
  document.fonts.addEventListener("loadingdone", measureAll);
  return () => {
    resize.disconnect();
    document.fonts.removeEventListener("loadingdone", measureAll);
  };
}
