import { plainText, scenesOf } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useEditor, useSession, useSessionState } from "../../core/hooks.ts";
import { ScriptExcerpt } from "../../shell/ScriptExcerpt.tsx";
import { revealScene } from "../navigator/structure-data.ts";
import { starterHeading } from "../navigator/structure-model.ts";
import { applySceneOperation, newSceneAtSelection, newSceneTarget, type SceneOperation } from "./model.ts";
import "./scene-operations.css";
function Operations({ close }: ModalProps) {
  const [session] = useState(app.session),
    [source] = useState(() => app.session.script()),
    [caret] = useState(() => app.editor?.getSelection()?.head),
    scenes = scenesOf(source.paragraphs);
  const [id, setId] = useState(
      () => scenes.find((s) => s.paragraphIds.includes(caret?.paragraphId ?? ""))?.sceneId ?? scenes[0]?.sceneId ?? "",
    ),
    [kind, setKind] = useState<SceneOperation["kind"]>("duplicate"),
    [before, setBefore] = useState(""),
    [heading, setHeading] = useState("INT. NEW LOCATION - DAY"),
    [copyNotes, setCopyNotes] = useState(true),
    [error, setError] = useState("");
  const scene = scenes.find((s) => s.sceneId === id);
  const applyLabel =
    kind === "duplicate" ? "Duplicate scene" : kind === "move" ? "Move scene" : kind === "split" ? "Split scene" : "Merge scenes";
  const apply = () => {
    try {
      if (app.session !== session) throw new Error("The script changed. Close Edit Scene and try again.");
      // The editor's own caret follows what a co-writer types.
      const at = app.editor?.getSelection()?.head;
      const operation: SceneOperation =
        kind === "duplicate"
          ? { kind, sceneId: id, copyNotes }
          : kind === "move"
            ? { kind, sceneId: id, before: before || null }
            : kind === "merge"
              ? { kind, sceneId: id }
              : { kind, sceneId: id, at: at!, heading };
      if (kind === "split" && !at) throw new Error("Place the cursor at the split point before opening this dialog.");
      const target = applySceneOperation(session, operation);
      close();
      revealScene(target);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <div className="roadmap-dialog">
      <label className="field">
        <span>Scene</span>
        <select value={id} onChange={(e) => setId(e.target.value)}>
          {scenes.map((s) => (
            <option key={s.sceneId} value={s.sceneId}>
              {plainText(source.paragraphs[s.start]!.runs)}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Action</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as SceneOperation["kind"])}>
          <option value="duplicate">Duplicate after this scene</option>
          <option value="move">Move before another scene</option>
          <option value="split">Split at cursor</option>
          <option value="merge">Merge into the previous scene</option>
        </select>
      </label>
      {kind === "duplicate" && (
        <label className="check">
          <input type="checkbox" checked={copyNotes} onChange={(e) => setCopyNotes(e.target.checked)} />
          <span>Copy notes, replies and alternate lines</span>
        </label>
      )}
      {kind === "move" && (
        <label className="field">
          <span>Move before</span>
          <select value={before} onChange={(e) => setBefore(e.target.value)}>
            <option value="">End of draft</option>
            {scenes
              .filter((s) => s.sceneId !== id)
              .map((s) => (
                <option key={s.sceneId} value={s.sceneId}>
                  {plainText(source.paragraphs[s.start]!.runs)}
                </option>
              ))}
          </select>
        </label>
      )}
      {kind === "split" && (
        <label className="field">
          <span>New scene heading</span>
          <input maxLength={300} value={heading} onChange={(e) => setHeading(e.target.value)} />
        </label>
      )}
      <p className="roadmap-note">
        {kind === "duplicate"
          ? "The copy goes right after this scene and keeps its breakdown tags. Final Draft script notes stay with the original."
          : kind === "merge"
            ? "The scene heading becomes an action line, so the scene joins the one before it. No words are deleted."
            : kind === "split"
              ? "The new heading is inserted at the cursor. Notes on text after the cursor move to the new scene."
              : "Notes and formatting move with the scene. Shoot days in Backlot don't change. If a co-writer is typing in the scene, their words normally move with it. Any words left behind stay where the scene was."}
      </p>
      <div className="roadmap-preview" role="region" aria-label="Scene text" tabIndex={0}>
        {scene ? (
          <ScriptExcerpt paragraphs={source.paragraphs.slice(scene.start, Math.min(scene.end, scene.start + 200))} />
        ) : (
          "No scene selected."
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="button" onClick={close}>
          Cancel
        </button>
        <button className="button primary" disabled={!scene || session.readOnly} onClick={apply}>
          {applyLabel}
        </button>
      </div>
    </div>
  );
}
/** New Scene at Selection applies: a script selection that starts in a scene's body and stays in that scene. */
function canSplitAtSelection(a: App): boolean {
  return (
    !!a.editor &&
    a.ui.view === "script" &&
    !a.ui.modal &&
    !a.session.readOnly &&
    !!newSceneTarget(a.session.doc.paragraphs(), a.editor.getSelection())
  );
}
function newSceneAtSelectionCommand(a: App): void {
  const editor = a.editor;
  const id = newSceneAtSelection(a.session, editor?.getSelection() ?? null);
  editor?.revealParagraph(id, { select: true, ifNeeded: true });
  editor?.focus();
}
const BUTTON = 24,
  /** The least height of a blank line that takes the button. */
  BLANK = 14;
interface Room {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Which end of the room the button stands at. */
  at: "start" | "end";
}
/**
 * Room for the button that has no text in it: the page's left margin beside the line a selection starts on (`rect`), or
 * on a page scrolled sideways past its margin, the blank line above that passage. Null when there is neither.
 */
function roomBeside(line: HTMLElement, rect: { left: number; top: number; bottom: number }): Room | null {
  const pm = line.closest(".editor-pm"),
    sheet = line.closest(".editor-sheet"),
    scroll = line.closest(".editor-scroll");
  if (!pm || !sheet || !scroll) return null;
  const area = scroll.getBoundingClientRect(),
    top = Math.max(area.top + 2, (rect.top + rect.bottom - BUTTON) / 2),
    bottom = top + BUTTON;
  const textLeft = (el: HTMLElement) => {
    const style = getComputedStyle(el),
      // Their # and = stand 0.3 inch before the text, which is 1.8 of its 12 points.
      marked = el.matches(".editor-t-section, .editor-t-synopsis") ? parseFloat(style.fontSize) * 1.8 : 0;
    return el.getBoundingClientRect().left + parseFloat(style.paddingLeft) + Math.min(0, parseFloat(style.textIndent)) - marked;
  };
  const lines = document.createTreeWalker(pm, NodeFilter.SHOW_ELEMENT, (el) =>
    (el as Element).matches(".editor-p") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP);
  // Two columns of dialogue have one margin, left of both.
  const blockLeft = (el: HTMLElement) => Math.min(...Array.from(el.closest(".editor-dual")?.querySelectorAll<HTMLElement>(".editor-p") ?? [el], textLeft));
  let text = blockLeft(line);
  for (const step of ["previousNode", "nextNode"] as const) {
    lines.currentNode = line;
    for (let el = lines[step]() as HTMLElement | null; el; el = lines[step]() as HTMLElement | null) {
      const box = el.getBoundingClientRect();
      if (box.bottom <= top || box.top >= bottom) break;
      text = Math.min(text, blockLeft(el));
    }
  }
  // The frame trims the sheet's own margin in a narrow window. Without pages it has no box.
  const frame = sheet.closest(".editor-frame")?.getBoundingClientRect(),
    left = Math.max(sheet.getBoundingClientRect().left, frame?.width ? frame.left : 0, area.left) + 2;
  // A margin note's marker stands just before the text.
  const gap = 4 + (sheet.querySelector(".editor-note-marker") ? parseFloat(getComputedStyle(pm).fontSize) * 0.6 : 0);
  const width = text - gap - left;
  if (width >= BUTTON - 2) return { left, top, width, height: BUTTON, at: "end" };
  lines.currentNode = line;
  for (let below = line, above = lines.previousNode() as HTMLElement | null; above; below = above, above = lines.previousNode() as HTMLElement | null) {
    const end = below.getBoundingClientRect().top,
      height = Math.min(BUTTON, end - above.getBoundingClientRect().bottom);
    if (end - height < area.top) break;
    if (height >= BLANK) return { left: Math.max(left, Math.min(rect.left, area.right - 160)), top: end - height, width: 150, height, at: "start" };
  }
  return null;
}
/**
 * "New scene here", in the page margin beside the line a selection starts on, where it covers no text. Not shown
 * while a selection is being dragged, while the script does not have focus, for a selection inside one word or reaching
 * into another scene, or in a read-only script. Escape or typing in the script puts it away until the selection changes.
 */
function NewSceneButton() {
  const editor = useEditor(),
    session = useSession(),
    { readOnly } = useSessionState();
  const active = useApp((a) => a.ui.view === "script" && !a.ui.modal);
  const [place, setPlace] = useState<Room | null>(null);
  const shown = useRef(false);
  useEffect(() => {
    if (!editor || !active || readOnly) return setPlace(null);
    let selected = "",
      dismissed = false,
      hasTarget = false;
    const update = () => {
      const selection = editor.getSelection(),
        key = JSON.stringify(selection);
      if (key !== selected) ((selected = key), (dismissed = false));
      const target = dismissed ? null : newSceneTarget(session.doc.paragraphs(), selection);
      hasTarget = !!target;
      const rect = target && editor.selectionRectAt?.(target.at),
        line = rect && document.querySelector<HTMLElement>(`.editor-pm [data-id="${CSS.escape(target.at.paragraphId)}"]`);
      const room = rect && line ? roomBeside(line, rect) : null;
      shown.current = !!room;
      setPlace((prev) => (prev && room && (Object.keys(room) as (keyof Room)[]).every((key) => prev[key] === room[key]) ? prev : room));
    };
    const onScroll = (event: Event) => {
      if (!hasTarget) return;
      const node = event.target;
      if (node instanceof Element && !node.classList.contains("editor-scroll") && !node.querySelector(".editor-pm")) return;
      update();
    };
    const dismiss = () => {
      dismissed = true;
      hasTarget = false;
      shown.current = false;
      setPlace(null);
    };
    const key = (event: KeyboardEvent) => {
      // Keys meant for another control (a field, a dialog) are left alone.
      if (!shown.current || event.isComposing || !editor.hasFocus?.()) return;
      if (event.key === "Escape") {
        // Escape only puts the button away; it does not also leave focus mode or close something else.
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      } else if (
        !event.metaKey &&
        !event.ctrlKey &&
        (event.key.length === 1 || ["Backspace", "Delete", "Enter", "Tab"].includes(event.key))
      )
        dismiss();
    };
    const off = editor.onSelectionChange(update),
      // A co-writer's edit further up moves the lines the button sits beside.
      offChange = session.onChange(update);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", update);
    update();
    return () => {
      off();
      offChange();
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", update);
      shown.current = false;
    };
  }, [editor, session, active, readOnly]);
  if (!place) return null;
  return createPortal(
    <div className="scene-split-room" style={{ left: place.left, top: place.top, width: place.width, height: place.height, justifyContent: place.at }}>
      <button
        className="scene-split-float"
        aria-label="New scene here"
        title="Start a new scene before the selection"
        // Keep the selection and the caret in the script: a click must not move focus away from the editor.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void app.runCommand("scenes.newAtSelection")}
      >
        <span>New scene here</span>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M6 1.5v9M1.5 6h9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </div>,
    document.body,
  );
}
const feature: Feature = {
  id: "scene-operations",
  commands: [
    {
      id: "scenes.operations",
      label: "Duplicate, Move, Split or Merge Scene…",
      menu: "Script",
      group: "structure",
      enabled: (a) => !a.session.readOnly && !starterHeading({ paragraphs: a.session.doc.paragraphs() }),
      run: (a) => {
        a.flushPending();
        a.openModal("scenes.operations");
      },
    },
    {
      id: "scenes.newAtSelection",
      label: "New Scene at Selection",
      menu: "Script",
      group: "structure",
      enabled: canSplitAtSelection,
      run: newSceneAtSelectionCommand,
    },
  ],
  modals: [{ id: "scenes.operations", title: "Edit Scene", width: 640, component: Operations }],
  toolbar: [{ id: "scene-operations.new-scene-button", order: 998, component: NewSceneButton }],
  activate(a) {
    // The Script menu's New Scene at Selection follows the selection.
    let editor = a.editor,
      enabled = canSplitAtSelection(a),
      offSelection = () => {};
    const check = () => {
      const next = canSplitAtSelection(a);
      if (next !== enabled) ((enabled = next), a.refreshMenu());
    };
    const watch = () => {
      offSelection();
      offSelection = editor?.onSelectionChange(check) ?? (() => {});
      check();
    };
    watch();
    a.subscribe(() => {
      if (a.editor !== editor) ((editor = a.editor), watch());
      else check();
    });
  },
};
export default feature;
