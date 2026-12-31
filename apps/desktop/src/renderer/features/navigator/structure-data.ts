// What the navigator, index cards and outline share beyond the pure model: React hooks over the open script,
// revealing a scene in the editor, and the edits the three views make (moving, synopsis, color, section titles).
import { moveScenes, moveSection, plainText, scenesOf, setSceneColor, setSceneSynopsis, setSectionSynopsis, setSectionTitle, type ScreenplayDoc } from "@screenplay/engine";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefCallback, type RefObject } from "react";

import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useEditor, useScript, useSession } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { useOtherNames } from "../characters/use-names.ts";
import { usePagination } from "../print/live.ts";
import { caretParagraph } from "../story-map/caret.ts";
import { dropAnchor, structureOf, type Edge, type ItemRef, type Structure } from "./structure-model.ts";

export { revealScene } from "../../core/reveal-scene.ts";
export { caretParagraph };
export { flattenOutline, type Edge, type FlatItem, type ItemRef, type Structure } from "./structure-model.ts";

/**
 * The structure of the open script, refreshed shortly after the document stops changing. Page numbers and
 * lengths come from the printed pagination (paper, printing settings, locked pages), as in print and reports.
 */
export function useStructure(delay = 200): Structure {
  const script = useScript(delay);
  // Reuse the live pagination. Re-paginating independently after each caret edit can block typing for >100 ms.
  // Let the editor paint the page breaks before updating all the scene summaries.
  const pagination = useDeferredValue(usePagination());
  const names = useOtherNames(script);
  return useMemo(() => structureOf(script, pagination ?? undefined, names), [script, pagination, names]);
}

/** The scene holding the caret (in the planning views, the scene the writer left it in), or null outside every scene. */
export function useCaretScene(structure: Pick<Structure, "sceneOfParagraph">): string | null {
  const editor = useEditor(), session = useSession();
  const [paragraphId, setParagraphId] = useState(() => caretParagraph(session));
  useEffect(() => {
    setParagraphId(caretParagraph(session));
    return editor?.onSelectionChange((selection) => setParagraphId(selection?.head.paragraphId ?? null));
  }, [editor, session]);
  return paragraphId ? structure.sceneOfParagraph(paragraphId) ?? null : null;
}

/** How the planning views were left (scrolling, zoom, collapsed sections), for as long as the script is open. */
const kept = new WeakMap<DocumentSession, Map<string, unknown>>();
export function keptViews(session: DocumentSession): Map<string, unknown> {
  let views = kept.get(session);
  if (!views) kept.set(session, (views = new Map()));
  return views;
}

/** useState for a view that comes back as the writer left it. */
export function useKept<T>(key: string, initial: T): [T, (next: T) => void] {
  const views = keptViews(useSession());
  const [, redraw] = useState(0);
  return [views.has(key) ? views.get(key) as T : initial, (next) => { views.set(key, next); redraw((n) => n + 1); }];
}

/** A ref for a scrolling area that comes back where the writer left it. It also fills `scroller`. */
export function useKeptScroll(key: string, scroller: RefObject<HTMLDivElement | null>): RefCallback<HTMLDivElement> {
  const views = keptViews(useSession());
  return useCallback((area: HTMLDivElement) => {
    scroller.current = area;
    const last = views.get(key) as { x: number; y: number } | undefined;
    if (last) area.scrollTo(last.x, last.y);
    return () => {
      views.set(key, { x: area.scrollLeft, y: area.scrollTop });
      scroller.current = null;
    };
  }, [views, key, scroller]);
}

/** The first scene shown from its top, and how far down the area it starts. */
interface TopScene { id: string; offset: number }
export function topScene(area: HTMLElement): TopScene | null {
  const { top } = area.getBoundingClientRect();
  for (const row of area.querySelectorAll<HTMLElement>("[data-scene-id]")) {
    const offset = row.getBoundingClientRect().top - top;
    if (offset >= 0) return { id: row.dataset.sceneId!, offset };
  }
  return null;
}

/** Scroll a scene back to where topScene found it. False when it is not in the view. */
export function toTopScene(area: HTMLElement, at: TopScene | null): boolean {
  const row = at && area.querySelector<HTMLElement>(`[data-scene-id="${CSS.escape(at.id)}"]`);
  if (!row) return false;
  area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - at.offset;
  return true;
}

/** Where a planning view was scrolled to, and the caret's scene at the time. Another width can put other scenes there. */
interface Place { scene: string | null; top: number; width: number; first: TopScene | null }

/**
 * Open a planning view on the caret's scene, with `rows` rows above it for context. Coming back with the caret in the
 * same scene puts the view where the writer had scrolled it instead. Call it with the scene from useCaretScene.
 */
export function useCaretPlace(view: string, scroller: RefObject<HTMLElement | null>, sceneId: string | null, rows: number): void {
  const session = useSession();
  // In a split view the editor stays live. Follow a change of scene, without scrolling on every keystroke
  // or taking the writer away from a field they are editing in the plan.
  const previous = useRef(sceneId);
  useLayoutEffect(() => {
    const area = scroller.current, before = previous.current;
    previous.current = sceneId;
    if (!area || !sceneId || before === sceneId || !area.closest(".plan-beside") || area.contains(document.activeElement)) return;
    const row = area.querySelector<HTMLElement>(`[data-scene-id="${CSS.escape(sceneId)}"]`);
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sceneId, scroller]);
  useLayoutEffect(() => {
    const area = scroller.current;
    if (!area) return;
    const views = keptViews(session), last = views.get(view) as Place | undefined;
    const place = () => {
      const row = sceneId && sceneId !== last?.scene ? area.querySelector<HTMLElement>(`[data-scene-id="${CSS.escape(sceneId)}"]`) : null;
      if (row) area.scrollTop += contextOffset(area, row, rows);
      else if (last && (last.width === area.clientWidth || !toTopScene(area, last.first))) area.scrollTop = last.top;
    };
    place();
    // A sidebar can still shift the rows. Don't recenter if the writer already scrolled.
    const top = area.scrollTop;
    const settle = requestAnimationFrame(() => {
      if (area.scrollTop === top) place();
    });
    // Every way out of the view goes through the app. Read then: once React takes the view away, the sidebars may have
    // changed its width, and its last scroll event can still be queued.
    const off = app.subscribe(() => {
      views.set(view, { scene: sceneId ?? last?.scene ?? null, top: area.scrollTop, width: area.clientWidth, first: topScene(area) } satisfies Place);
    });
    return () => {
      cancelAnimationFrame(settle);
      off();
    };
    // The full view restores its position on arrival only. Beside a script, the effect above follows the caret.
  }, [session, view]);
}

/**
 * A planning view takes the keyboard as it opens, unless something in it already has: the caret's scene, else the first
 * one showing. The writer's scrolling stays, so with neither on screen the area itself takes it, for the arrow keys.
 */
export function useArrivalFocus(scroller: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const area = scroller.current, active = document.activeElement;
      if (!area || area.closest(".plan-beside") || app.ui.modal || app.ui.paletteOpen || (active && active !== document.body)) return;
      const box = area.getBoundingClientRect(), current = area.querySelector<HTMLElement>('[data-scene-id][aria-current="true"]');
      const shown = [current, ...area.querySelectorAll<HTMLElement>("[data-scene-id]")].find((row) => {
        const own = row?.getBoundingClientRect();
        return own && own.top >= box.top && own.top < box.bottom;
      });
      ((shown && sceneStop(shown)) ?? area).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [scroller]);
}

/** What takes the keyboard for a scene: the card itself, or the heading in an outline row. */
const sceneStop = (row: HTMLElement) => row.matches("[tabindex]") ? row : row.querySelector<HTMLElement>(".outline-heading");

/** The arrow keys go from card to card and from heading to heading. */
export function walkScenes(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !/^Arrow/.test(event.key)) return;
  const row = (event.target as HTMLElement).closest<HTMLElement>("[data-scene-id]");
  if (!row || event.target !== sceneStop(row)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-scene-id]")], at = rows.indexOf(row);
  const back = event.key === "ArrowUp" || event.key === "ArrowLeft", ahead = back ? rows.slice(0, at).reverse() : rows.slice(at + 1);
  let to: HTMLElement | undefined;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") to = row === event.target ? ahead[0] : undefined;
  else {
    // The nearest one in the next line of cards. An outline row is a line of its own.
    const from = row.getBoundingClientRect(), left = (el: HTMLElement) => Math.abs(el.getBoundingClientRect().left - from.left);
    const next = ahead.findIndex((el) => Math.abs(el.getBoundingClientRect().top - from.top) > 1), top = ahead[next]?.getBoundingClientRect().top;
    for (const el of next < 0 ? [] : ahead.slice(next)) {
      if (Math.abs(el.getBoundingClientRect().top - top!) > 1) break;
      if (!to || left(el) < left(to)) to = el;
    }
  }
  if (!to) return;
  event.preventDefault();
  sceneStop(to)?.focus({ preventScroll: true });
  to.scrollIntoView({ block: "nearest" });
}

/** How far to scroll so the rows above `row` start the area and `row` itself is whole. Cards share a row when their tops match. */
function contextOffset(area: HTMLElement, row: HTMLElement, rows: number): number {
  const box = area.getBoundingClientRect(), own = row.getBoundingClientRect();
  let top = own.top;
  for (let above = row.previousElementSibling, left = rows; above && left > 0; above = above.previousElementSibling) {
    const at = above.getBoundingClientRect().top;
    if (at < top - 1) { top = at; left--; }
  }
  return Math.max(top - box.top - 10, own.bottom - box.top - area.clientHeight + 10);
}

/** Run a document edit from a view. A scene can be gone by the time a slow field commits; say so instead of throwing. */
function edit(change: (doc: ScreenplayDoc) => void): void {
  const session = app.session;
  try {
    session.edit(() => change(session.doc));
  } catch (error) {
    app.toast(error instanceof RangeError ? "That scene or section is no longer in the script."
      : errorMessage(error), "error");
  }
}

/** Move a scene or section next to another one (or to the end when `target` is null), as one undoable edit. */
export function moveByDrop(source: ItemRef, target: ItemRef | null, edge: Edge): void {
  edit((doc) => {
    const before = dropAnchor(app.session.script(), source, target, edge);
    if (source.kind === "scene") moveScenes(doc, [source.id], before);
    else moveSection(doc, source.id, before);
  });
}

/**
 * Option+arrow on a focused card or outline row moves that scene one place: the keyboard twin of dragging it.
 * Typing fields keep Option+arrow for moving by word.
 */
export function moveSceneByKey(event: KeyboardEvent<HTMLElement>, locked: boolean): void {
  if (locked || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const direction = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
  const target = event.target as HTMLElement;
  if (!direction || target.closest("textarea, input, select, [contenteditable='true']")) return;
  const id = target.closest<HTMLElement>("[data-scene-id]")?.dataset.sceneId;
  if (!id) return;
  event.preventDefault();
  moveSceneBy(id, direction);
}

/**
 * Move a scene one place earlier or later. The order comes from the live script, not the debounced structure,
 * so pressing the key twice in quick succession moves the scene two places.
 */
export function moveSceneBy(sceneId: string, direction: -1 | 1): boolean {
  const scenes = scenesOf(app.session.script().paragraphs);
  const at = scenes.findIndex((scene) => scene.sceneId === sceneId);
  const neighbor = at < 0 ? undefined : scenes[at + direction];
  if (!neighbor) return false;
  moveByDrop({ kind: "scene", id: sceneId }, { kind: "scene", id: neighbor.sceneId }, direction < 0 ? "before" : "after");
  const now = scenesOf(app.session.script().paragraphs).findIndex((scene) => scene.sceneId === sceneId);
  const status = document.getElementById("announcer");
  if (status && now !== at) status.textContent = `Scene moved to position ${now + 1} of ${scenes.length}.`;
  return true;
}

/** `change` gets the synopsis there now, "" for none. */
export function editSynopsis(item: ItemRef, change: (now: string) => string): void {
  edit((doc) => {
    const isScene = item.kind === "scene", paragraphs = doc.paragraphs();
    const owner = paragraphs.findIndex((p) => isScene ? p.type === "sceneHeading" && (p.sceneId ?? p.id) === item.id : p.id === item.id);
    const synopsis = owner < 0 ? undefined : paragraphs[owner + 1];
    (isScene ? setSceneSynopsis : setSectionSynopsis)(doc, item.id, change(synopsis?.type === "synopsis" ? plainText(synopsis.runs) : ""));
  });
}

export function editSceneColor(sceneId: string, color: string | null): void {
  edit((doc) => setSceneColor(doc, sceneId, color));
}

export function editSectionTitle(sectionId: string, change: (now: string) => string): void {
  edit((doc) => setSectionTitle(doc, sectionId, change(plainText(doc.paragraph(sectionId).runs))));
}
