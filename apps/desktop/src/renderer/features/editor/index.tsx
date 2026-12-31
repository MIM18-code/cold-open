// The script editor feature: the Script view, Final Draft's element and formatting commands, Undo and
// Redo on the shared document, Find and Replace, dual dialogue, zoom, and the element picker.
import { MARKS, type ElementType, type Mark } from "@screenplay/engine";

import { CHANNELS } from "../../../shared/api.ts";
import type { App, Command, Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { canUndoInField, clearFieldUndo, installFieldUndo, undoInField } from "../../core/field-undo.ts";
import { inOtherTextField, installComposition } from "../../core/keyboard.ts";
import { starterHeading } from "../navigator/structure-model.ts";
import { canUndoDecision, undoDecision } from "../revisions/decisions.ts";
import { find } from "./find.ts";
import { DEFAULT_NEXT, ELEMENT_LABELS, ELEMENT_SHORTCUTS, dualDialogueChanges, repairMessage } from "./rules.ts";
import { ElementPicker, MarkButtons, ScriptView, ZOOM_STEPS } from "./view.tsx";
import "./editor.css";

/** A dialog covers the script, and may have a Find of its own. */
const canFind = (a: App) => !!a.editor && !a.ui.modal;
/** Cards, Beats and the other views have their own sizes. The zoom would change a page that isn't on screen. */
const showsScript = (a: App) => a.ui.view === "script";
const canEdit = (a: App) => !!a.editor && a.ui.view === "script" && !a.session.readOnly && !a.ui.modal && !inOtherTextField();

/** Find Next goes on with the last search, or searches for the words selected on one line. */
function canFindNext(a: App): boolean {
  if (!canFind(a)) return false;
  const selection = find.state.query ? null : a.editor!.getSelection();
  return !!find.state.query || !!selection && selection.anchor.paragraphId === selection.head.paragraphId && selection.anchor.offset !== selection.head.offset;
}

function setZoom(a: App, direction: 1 | -1 | 0): void {
  // Fit Width draws the page at its own size, not the last fixed one. The next step is from what is on screen.
  const fit = a.setting("editor.zoomMode", "fit") === "fit";
  const drawn = Number(document.querySelector<HTMLElement>(".editor-view")?.style.getPropertyValue("--editor-zoom"));
  const zoom = fit && drawn || a.setting("editor.zoom", 1);
  // A requested percentage means fixed magnification. Opening a sidebar must never override it.
  void a.setSetting("editor.zoomMode", "fixed");
  if (direction === 0) return void a.setSetting("editor.zoom", 1);
  const step = direction > 0 ? ZOOM_STEPS.find((step) => step > zoom + 0.001) : ZOOM_STEPS.findLast((step) => step < zoom - 0.001);
  void a.setSetting("editor.zoom", step ?? ZOOM_STEPS.at(direction > 0 ? -1 : 0)!);
}
function ZoomControl() {
  const onScript = useApp((a) => a.ui.view === "script");
  const [zoom, setZoomValue] = useSetting("editor.zoom", 1);
  const [mode, setMode] = useSetting<"fit" | "fixed">("editor.zoomMode", "fit");
  if (!onScript) return null;
  return <label className="editor-zoom-control">
    <select aria-label="Script zoom" title="Zoom" value={mode === "fit" ? "fit" : String(zoom)} onChange={(event) => {
      const value = event.target.value;
      if (value === "fit") void setMode("fit");
      else { void setZoomValue(Number(value)); void setMode("fixed"); }
    }}>
      <option value="fit">Fit width</option>
      {ZOOM_STEPS.map((step) => <option key={step} value={step}>{Math.round(step * 100)}%</option>)}
    </select>
  </label>;
}

/**
 * Undo and Redo on the script, or on the text field that has focus. Undoing the script from another field would change
 * text the writer is not looking at, except right after a replacement, which leaves the keyboard in the Find bar. A
 * read-only script takes nothing back.
 */
function undo(a: App, action: "undo" | "redo"): void {
  if (find.canUndo(action)) return find.undo(action);
  if (canUndoDecision(action)) return undoDecision(action);
  if (inOtherTextField()) { undoInField(action); return; }
  if (a.session.readOnly) return;
  if (action === "undo") a.session.undo.undo();
  else a.session.undo.redo();
}

/**
 * In a dialog, only its fields have Undo: the script behind it would change out of sight. Edit Character Dialogue shows
 * the script it edits, and Scene Move Conflicts the scenes, so what was decided there can go back.
 */
const undoInDialogs = (action: "undo" | "redo") => (a: App) => inOtherTextField() || canUndoDecision(action) || a.ui.modal?.id === "dialogue.review" && !a.ui.paletteOpen;

function canUndo(a: App, action: "undo" | "redo"): boolean {
  if (canUndoDecision(action)) return true;
  if (inOtherTextField()) return find.canUndo(action) || canUndoInField(action);
  return !a.session.readOnly && a.session.undo[`${action}Stack`].length > 0;
}

/** Make Dual Dialogue: pair the dialogue block at the caret with its neighbour, or split a dual block apart. */
function toggleDualDialogue(a: App): void {
  const selection = a.editor?.getSelection();
  if (!selection) return;
  const doc = a.session.doc;
  const paragraphs = doc.paragraphs();
  const ends = [doc.indexOf(selection.anchor.paragraphId), doc.indexOf(selection.head.paragraphId)].sort((x, y) => x - y);
  const changes = dualDialogueChanges(paragraphs, ends[0]!, ends[1]!);
  if (!changes) {
    a.toast("Put the cursor in a character's dialogue that sits next to another character's.", "info");
    return;
  }
  a.session.edit(() => {
    for (const change of changes) doc.setField(change.id, "dual", change.dual);
  });
}

const elementCommands: Command[] = (Object.keys(ELEMENT_LABELS) as ElementType[]).map((type) => {
  const key = ELEMENT_SHORTCUTS.find(([shortcut]) => shortcut === type)?.[1];
  return {
    id: `editor.element.${type}`,
    label: ELEMENT_LABELS[type],
    menu: "Format",
    group: key ? "elements" : "more-elements",
    ...(key ? { accelerator: `CmdOrCtrl+${key}` } : {}),
    enabled: canEdit,
    checked: (a) => a.editor?.currentElementType() === type,
    run: (a) => a.editor?.setElementType(type),
  };
});

const markCommand = (mark: Mark, label: string, key: string): Command => ({
  id: `editor.${mark}`, label, menu: "Format", group: "marks", accelerator: `CmdOrCtrl+${key}`, enabled: canEdit,
  run: (a) => a.editor?.toggleMark(mark),
  checked: (a) => !!a.editor?.activeMarks?.()[mark],
});

function EditorSettings() {
  const [zoom, setZoomSetting] = useSetting("editor.zoom", 1);
  const [zoomMode, setZoomMode] = useSetting<"fit" | "fixed">("editor.zoomMode", "fit");
  const [tips, setTips] = useSetting("editor.writingTips", true);
  const [next, setNext] = useSetting<Partial<Record<ElementType, ElementType>>>("editor.nextElement", {});
  const types = Object.keys(ELEMENT_LABELS) as ElementType[];
  return (
    <div className="editor-settings">
      <label className="field">
        <span>Zoom</span>
        <select value={zoomMode === "fit" ? "fit" : String(zoom)} onChange={(event) => {
          if (event.target.value === "fit") void setZoomMode("fit");
          else { void setZoomSetting(Number(event.target.value)); void setZoomMode("fixed"); }
        }}>
          <option value="fit">Fit width</option>
          {ZOOM_STEPS.map((step) => <option key={step} value={step}>{Math.round(step * 100)}%</option>)}
        </select>
      </label>
      <label className="check"><input type="checkbox" checked={tips} onChange={(event) => setTips(event.target.checked)} /><span>Show what Return and Tab do in a new script</span></label>
      <div className="field">
        <span>What Return starts next</span>
        <table className="data">
          <tbody>
            {types.map((type) => (
              <tr key={type}>
                <td>{ELEMENT_LABELS[type]}</td>
                <td>
                  <select aria-label={`After ${ELEMENT_LABELS[type]}`} value={next[type] ?? DEFAULT_NEXT[type]}
                    onChange={(event) => setNext({ ...next, [type]: event.target.value as ElementType })}>
                    {types.map((option) => <option key={option} value={option}>{ELEMENT_LABELS[option]}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const feature: Feature = {
  id: "editor",
  views: [{ id: "script", title: "Write", order: 0, component: ScriptView }],
  commands: [
    { id: "editor.undo", label: "Undo", menu: "Edit", group: "undo", accelerator: "CmdOrCtrl+Z", inDialogs: undoInDialogs("undo"), enabled: (a) => canUndo(a, "undo"), run: (a) => undo(a, "undo") },
    { id: "editor.redo", label: "Redo", menu: "Edit", group: "undo", accelerator: "CmdOrCtrl+Shift+Z", inDialogs: undoInDialogs("redo"), enabled: (a) => canUndo(a, "redo"), run: (a) => undo(a, "redo") },
    { id: "editor.find", label: "Find…", menu: "Edit", group: "find", accelerator: "CmdOrCtrl+F", enabled: canFind, run: () => find.show(false) },
    { id: "editor.findNext", label: "Find Next", menu: "Edit", group: "find", accelerator: "CmdOrCtrl+G", enabled: canFindNext, run: () => find.next() },
    { id: "editor.findPrevious", label: "Find Previous", menu: "Edit", group: "find", accelerator: "CmdOrCtrl+Shift+G", enabled: canFindNext, run: () => find.next(true) },
    { id: "editor.replace", label: "Find and Replace…", menu: "Edit", group: "find", accelerator: "CmdOrCtrl+Alt+F", enabled: canFind, run: () => find.show(true) },
    ...elementCommands,
    markCommand("bold", "Bold", "B"),
    markCommand("italic", "Italic", "I"),
    markCommand("underline", "Underline", "U"),
    { id: "editor.dualDialogue", label: "Make Dual Dialogue", menu: "Script", group: "dialogue", accelerator: "CmdOrCtrl+D", enabled: canEdit, run: toggleDualDialogue },
    { id: "editor.zoomIn", label: "Zoom In", menu: "View", group: "zoom", accelerator: "CmdOrCtrl+=", inDialogs: true, enabled: showsScript, run: (a) => setZoom(a, 1) },
    { id: "editor.zoomOut", label: "Zoom Out", menu: "View", group: "zoom", accelerator: "CmdOrCtrl+-", inDialogs: true, enabled: showsScript, run: (a) => setZoom(a, -1) },
    // Cmd+0 is General, as in Final Draft, so Actual Size adds Option.
    { id: "editor.zoomReset", label: "Actual Size", menu: "View", group: "zoom", accelerator: "CmdOrCtrl+Alt+0", inDialogs: true, enabled: showsScript, run: (a) => setZoom(a, 0) },
    { id: "editor.zoomFit", label: "Fit Width", menu: "View", group: "zoom", inDialogs: true, enabled: showsScript, run: (a) => a.setSetting("editor.zoomMode", "fit") },
  ],
  toolbar: [{ id: "editor.element", order: 0, component: ElementPicker }, { id: "editor.marks", order: 1, component: MarkButtons }],
  status: [{ id: "editor.zoom", order: 99, component: ZoomControl }],
  settings: [{ id: "editor", title: "Page", order: 10, component: EditorSettings }],
  activate(a) {
    installFieldUndo();
    installComposition();
    a.onSession(clearFieldUndo);
    find.subscribe(() => update());
    // The menus follow the element and the text style at the caret, and whether there is something to undo, to find or to number yet.
    let offSelection: (() => void) | null = null;
    let editor = a.editor;
    let shown = "";
    const update = () => {
      const marks = editor?.activeMarks?.() ?? {};
      const current = [editor?.currentElementType(), ...MARKS.filter((mark) => marks[mark]), canUndo(a, "undo"), canUndo(a, "redo"), canFindNext(a),
        !!starterHeading({ paragraphs: a.session.doc.paragraphs() })].join(" ");
      if (current !== shown) (shown = current, a.refreshMenu());
    };
    const watch = () => {
      offSelection?.();
      offSelection = editor?.onSelectionChange(update) ?? null;
    };
    watch();
    for (const event of ["input", "focusin", "focusout"]) window.addEventListener(event, update);
    a.subscribe(() => {
      update();
      if (a.editor === editor) return;
      editor = a.editor;
      watch();
      a.refreshMenu();
    });
    desktop.on(CHANNELS.pasteMatchStyle, () => {
      const current = a.editor;
      if (!current?.hasFocus?.() || !current.pasteLiteral || a.ui.modal || inOtherTextField()) {
        void desktop.invoke("clipboard:paste-match-style-native");
        return;
      }
      if (a.session.readOnly) return;
      current.pasteLiteral(desktop.invoke<string>("clipboard:read-text")).catch((error) => a.toast(errorMessage(error), "error"));
    });
    // A read-only follower leaves repairing repeated paragraph IDs to its writers.
    let offState = () => {};
    const follow = (session: DocumentSession) => {
      offState();
      const apply = () => session.doc.setRepairs(!session.readOnly);
      apply();
      const offStateChange = session.onState(apply);
      session.undo.on("stack-item-added", update);
      session.undo.on("stack-item-popped", update);
      session.undo.on("stack-cleared", update);
      // Let the move finish before announcing a copy. Identical moves can collapse into one scene.
      const offRepair = session.doc.onRepair((report) => queueMicrotask(() => {
        if (a.session !== session || report.scenes?.every(([copy]) => !session.doc.has(copy))) return;
        const message = repairMessage(report);
        if (message) a.toast(message, "info");
      }));
      offState = () => {
        offStateChange();
        offRepair();
        session.undo.off("stack-item-added", update);
        session.undo.off("stack-item-popped", update);
        session.undo.off("stack-cleared", update);
      };
    };
    follow(a.session);
    a.onSession(follow);
  },
};

export default feature;
