import { plainText, scenesOf } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useEditor, useSession, useSessionState } from "../../core/hooks.ts";
import { ScriptExcerpt } from "../../shell/ScriptExcerpt.tsx";
import { revealScene } from "../navigator/structure-data.ts";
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
        <select aria-label="Scene operation source" value={id} onChange={(e) => setId(e.target.value)}>
          {scenes.map((s) => (
            <option key={s.sceneId} value={s.sceneId}>
              {plainText(source.paragraphs[s.start]!.runs)}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Action</span>
        <select aria-label="Scene operation" value={kind} onChange={(e) => setKind(e.target.value as SceneOperation["kind"])}>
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
          <select aria-label="Move scene before" value={before} onChange={(e) => setBefore(e.target.value)}>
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
          <input aria-label="Split scene heading" maxLength={300} value={heading} onChange={(e) => setHeading(e.target.value)} />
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
const BUTTON_HEIGHT = 28,
  GAP = 6;
/**
 * "New scene here", floating above where a selection starts, like the SmartType list floats under the caret. Not
 * shown while a selection is being dragged, while the script does not have focus, for a selection inside one word
 * or reaching into another scene, or in a read-only script. Escape or typing in the script puts it away until the
 * selection changes.
 */
function NewSceneButton() {
  const editor = useEditor(),
    session = useSession(),
    { readOnly } = useSessionState();
  const active = useApp((a) => a.ui.view === "script" && !a.ui.modal);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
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
      const rect = target && editor.selectionRectAt?.(target.at);
      shown.current = !!rect;
      if (!rect) return setPlace(null);
      const above = rect.top - GAP - BUTTON_HEIGHT;
      const maxLeft = (rect.areaRight ?? window.innerWidth) - 160;
      const next = { left: Math.max(8, Math.min(rect.left, maxLeft)), top: above >= rect.areaTop + 2 ? above : rect.bottom + GAP };
      setPlace((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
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
    <button
      className="scene-split-float"
      style={{ left: place.left, top: place.top, height: BUTTON_HEIGHT }}
      title="Start a new scene before the selection"
      // Keep the selection and the caret in the script: a click must not move focus away from the editor.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void app.runCommand("scenes.newAtSelection")}
    >
      New scene here
    </button>,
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
      enabled: () => !app.session.readOnly,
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
