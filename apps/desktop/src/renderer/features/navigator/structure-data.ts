// What the navigator, index cards and outline share beyond the pure model: React hooks over the open script,
// revealing a scene in the editor, and the edits the three views make (moving, synopsis, color, section titles).
import { moveScenes, moveSection, plainText, scenesOf, setSceneColor, setSceneSynopsis, setSectionSynopsis, setSectionTitle, type ScreenplayDoc } from "@screenplay/engine";
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";

import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useEditor, useScript, useSession } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { useOtherNames } from "../characters/use-names.ts";
import { usePagination } from "../print/live.ts";
import { getLastCaret } from "../story-map/caret.ts";
import { dropAnchor, structureOf, type Edge, type ItemRef, type Structure } from "./structure-model.ts";

export { revealScene } from "../../core/reveal-scene.ts";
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

/** The caret's paragraph, or while a planning view stands in for the editor, the one the writer left it in. */
export function caretParagraph(session: DocumentSession): string | null {
  if (app.editor) return app.editor.currentParagraphId();
  const last = getLastCaret();
  return last?.session === session ? last.paragraphId : null;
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

/** Where each planning view was scrolled to, and the caret's scene at the time. */
const places = new WeakMap<DocumentSession, Map<string, { scene: string | null; top: number }>>();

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
    let views = places.get(session);
    if (!views) places.set(session, (views = new Map()));
    const last = views.get(view);
    const place = () => {
      const row = sceneId && sceneId !== last?.scene ? area.querySelector<HTMLElement>(`[data-scene-id="${CSS.escape(sceneId)}"]`) : null;
      if (row) area.scrollTop += contextOffset(area, row, rows);
      else if (last) area.scrollTop = last.top;
    };
    place();
    // A sidebar can still shift the rows. Don't recenter if the writer already scrolled.
    const top = area.scrollTop;
    const settle = requestAnimationFrame(() => {
      if (area.scrollTop === top) place();
    });
    return () => {
      cancelAnimationFrame(settle);
      // Read before the view detaches. Its last scroll event can still be queued.
      views.set(view, { scene: sceneId ?? last?.scene ?? null, top: area.scrollTop });
    };
    // The full view restores its position on arrival only. Beside a script, the effect above follows the caret.
  }, [session, view]);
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
