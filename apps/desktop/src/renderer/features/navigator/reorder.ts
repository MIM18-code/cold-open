// Drag and drop for reordering scenes and sections, shared by the navigator, index cards and outline. Each view
// is a "surface": items only accept drags that started on the same surface, so a view and the navigator showing
// together never both handle one drop.
import { combine } from "@atlaskit/pragmatic-drag-and-drop/combine";
import { draggable, dropTargetForElements, monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { useEffect, useRef, useState } from "react";

import { app } from "../../core/app.ts";
import { dropWouldMove, type Edge, type ItemRef } from "./structure-model.ts";

export type Surface = "navigator" | "cards" | "outline";

type RegisteredTarget =
  | { surface: Surface; kind: "item"; item: ItemRef; axis: "x" | "y" }
  | { surface: Surface; kind: "listEnd" };

// Maps mounted drop-target elements to their metadata so onDrop can recompute the destination from the drop's own
// pointer coordinates instead of relying on stale data cached by the previous dragover.
const dropRegistry = new WeakMap<Element, RegisteredTarget>();

function edgeOf(element: Element, input: { clientX: number; clientY: number }, axis: "x" | "y"): Edge {
  const rect = element.getBoundingClientRect();
  return axis === "x"
    ? (input.clientX < rect.left + rect.width / 2 ? "before" : "after")
    : (input.clientY < rect.top + rect.height / 2 ? "before" : "after");
}

function sourceRef(data: Record<string, unknown>): ItemRef {
  return { kind: data.kind as ItemRef["kind"], id: data.id as string };
}

function isBelowLastRow(container: Element, clientY: number): boolean {
  const items = container.querySelectorAll<HTMLElement>("[data-scene-id], .navigator-section");
  const last = items[items.length - 1];
  return !!last && clientY >= last.getBoundingClientRect().bottom;
}

const HONEY_POT_ATTR = "data-pdnd-honey-pot";

function topElementAtPoint(clientX: number, clientY: number): Element | null {
  for (const el of document.elementsFromPoint(clientX, clientY)) {
    if (!el.hasAttribute(HONEY_POT_ATTR)) return el;
  }
  return null;
}

function closestTarget(start: Element | null, surface: Surface): { element: Element; entry: RegisteredTarget } | null {
  for (let el: Element | null = start; el; el = el.parentElement) {
    const entry = dropRegistry.get(el);
    if (entry && entry.surface === surface) return { element: el, entry };
  }
  return null;
}

/**
 * Make an element a drop target for other items on its surface, and optionally draggable itself.
 * `edge` is where a drop would land relative to this item while something is dragged over it, or null when a drop
 * there would leave the script order unchanged.
 */
export function useReorderItem<T extends HTMLElement>(surface: Surface, item: ItemRef, options: { drag?: boolean; axis?: "x" | "y" } = {}) {
  const { drag = true, axis = "y" } = options;
  const ref = useRef<T>(null);
  const [edge, setEdge] = useState<Edge | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    dropRegistry.set(element, { surface, kind: "item", item, axis });
    // Once a text field has focus, a drag inside it selects text instead of picking up the whole row. An unfocused
    // field still drags the row, so a card can be grabbed by its synopsis.
    const holdFields = (event: MouseEvent) => {
      if (!event.target || event.target !== document.activeElement || !(event.target as Element).matches("input, textarea")) return;
      element.draggable = false;
      window.addEventListener("mouseup", () => { element.draggable = true; }, { once: true, capture: true });
    };
    if (drag) element.addEventListener("mousedown", holdFields, true);
    const cleanup = combine(
      ...(drag ? [draggable({
        element,
        getInitialData: () => ({ surface, kind: item.kind, id: item.id }),
        onDragStart: () => setDragging(true),
        onDrop: () => setDragging(false),
      })] : []),
      dropTargetForElements({
        element,
        canDrop: ({ source }) => source.data.surface === surface && !(source.data.kind === item.kind && source.data.id === item.id),
        getData: ({ source, input, element: target }) => {
          const raw = edgeOf(target, input, axis);
          const valid = dropWouldMove(app.session.script(), sourceRef(source.data), item, raw);
          return { surface, kind: item.kind, id: item.id, edge: valid ? raw : null };
        },
        onDragEnter: ({ self }) => setEdge((self.data.edge as Edge | null) ?? null),
        onDrag: ({ self }) => setEdge((self.data.edge as Edge | null) ?? null),
        onDragLeave: () => setEdge(null),
        onDrop: () => setEdge(null),
      }),
    );
    return () => {
      dropRegistry.delete(element);
      element.removeEventListener("mousedown", holdFields, true);
      cleanup();
    };
  }, [surface, item.kind, item.id, drag, axis]);
  return { ref, edge, dragging };
}

/**
 * Make a scrollable list container accept drops in the empty space below its last row, moving the dragged item to
 * the end of the script. Returns `active` only when a drop there would actually move the item.
 */
export function useReorderListEnd<T extends HTMLElement>(surface: Surface, enabled = true) {
  const ref = useRef<T>(null);
  const [active, setActive] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || !enabled) {
      setActive(false);
      return;
    }
    dropRegistry.set(element, { surface, kind: "listEnd" });
    const canDropAtEnd = (source: { data: Record<string, unknown> }, input: { clientY: number }) =>
      isBelowLastRow(element, input.clientY) && dropWouldMove(app.session.script(), sourceRef(source.data), null, "after");
    const sync = (location: { current: { dropTargets: { element: Element; data: Record<string, unknown> }[] } }) => {
      const top = location.current.dropTargets[0];
      setActive(top?.element === element && top.data.end === true);
    };
    const cleanup = dropTargetForElements({
      element,
      canDrop: ({ source }) => source.data.surface === surface,
      getData: ({ source, input }) => ({ surface, end: canDropAtEnd(source, input) }),
      onDragEnter: ({ location }) => sync(location),
      onDrag: ({ location }) => sync(location),
      onDropTargetChange: ({ location }) => sync(location),
      onDragLeave: () => setActive(false),
      onDrop: () => setActive(false),
    });
    return () => {
      dropRegistry.delete(element);
      cleanup();
    };
  }, [surface, enabled]);
  return { ref, active };
}

/** Classes for the drop indicator and the dimmed source, from useReorderItem's state. */
export function reorderClass(state: { edge: Edge | null; dragging: boolean }, axis: "x" | "y" = "y"): string {
  return [`structure-axis-${axis}`, state.edge ? `structure-drop-${state.edge}` : "", state.dragging ? "structure-dragging" : ""].filter(Boolean).join(" ");
}

/** Call back once per completed drop on a surface. */
export function useReorderMonitor(surface: Surface, onDrop: (source: ItemRef, target: ItemRef | null, edge: Edge) => void): void {
  const latest = useRef(onDrop);
  latest.current = onDrop;
  useEffect(() => monitorForElements({
    canMonitor: ({ source }) => source.data.surface === surface,
    onDrop: ({ source, location }) => {
      if (!location.current.dropTargets.length) return;
      const src = sourceRef(source.data);
      const input = location.current.input;
      const found = (input.clientX || input.clientY ? closestTarget(topElementAtPoint(input.clientX, input.clientY), surface) : null)
        ?? (input.clientX === 0 && input.clientY === 0 ? closestTarget(location.current.dropTargets[0]!.element, surface) : null);
      if (!found) return;
      const script = app.session.script();
      if (found.entry.kind === "listEnd") {
        if (isBelowLastRow(found.element, input.clientY) && dropWouldMove(script, src, null, "after")) {
          latest.current(src, null, "after");
        }
        return;
      }
      const { item, axis } = found.entry;
      if (item.kind === src.kind && item.id === src.id) return;
      const edge = edgeOf(found.element, input, axis);
      if (dropWouldMove(script, src, item, edge)) latest.current(src, item, edge);
    },
  }), [surface]);
}
