import { plainText, scenesOf } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { app, type App, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useEditor, useSession, useSessionState } from "../../core/hooks.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { applySceneOperation, newSceneAtSelection, newSceneTarget, type SceneOperation } from "./model.ts";
import "./scene-operations.css";
function Operations({ close }: ModalProps) { const [session] = useState(app.session), [version] = useState(app.session.version), [source] = useState(() => app.session.script()), [caret] = useState(() => app.editor?.getSelection()?.head), scenes = scenesOf(source.paragraphs); const [id, setId] = useState(() => scenes.find(s => s.paragraphIds.includes(caret?.paragraphId ?? ""))?.sceneId ?? scenes[0]?.sceneId ?? ""), [kind, setKind] = useState<SceneOperation["kind"]>("duplicate"), [before, setBefore] = useState(""), [heading, setHeading] = useState("INT. NEW LOCATION - DAY"), [copyNotes, setCopyNotes] = useState(true), [error, setError] = useState(""); const scene = scenes.find(s => s.sceneId === id); const applyLabel = kind === "duplicate" ? "Duplicate scene" : kind === "move" ? "Move scene" : kind === "split" ? "Split scene" : "Merge scenes"; const apply = () => { try {
    if (app.session !== session)
        throw new Error("The document changed.");
    const operation: SceneOperation = kind === "duplicate" ? { kind, sceneId: id, copyNotes } : kind === "move" ? { kind, sceneId: id, before: before || null } : kind === "merge" ? { kind, sceneId: id } : { kind, sceneId: id, at: caret!, heading };
    if (kind === "split" && !caret)
        throw new Error("Place the caret at the split point before opening this dialog.");
    const target = applySceneOperation(session, version, operation);
    close();
    revealScene(target);
}
catch (e) {
    setError(errorMessage(e));
} }; return <div className="roadmap-dialog"><label className="field"><span>Source scene</span><select aria-label="Scene operation source" value={id} onChange={e => setId(e.target.value)}>{scenes.map(s => <option key={s.sceneId} value={s.sceneId}>{plainText(source.paragraphs[s.start]!.runs)}</option>)}</select></label><label className="field"><span>Operation</span><select aria-label="Scene operation" value={kind} onChange={e => setKind(e.target.value as SceneOperation["kind"])}><option value="duplicate">Duplicate after this scene</option><option value="move">Move before another scene</option><option value="split">Split at cursor</option><option value="merge">Merge into the preceding scene</option></select></label>{kind === "duplicate" && <label><input type="checkbox" checked={copyNotes} onChange={e => setCopyNotes(e.target.checked)}/>Copy attached notes, replies, and alternatives to the new scene</label>}{kind === "move" && <label className="field"><span>Move before</span><select aria-label="Move scene before" value={before} onChange={e => setBefore(e.target.value)}><option value="">End of draft</option>{scenes.filter(s => s.sceneId !== id).map(s => <option key={s.sceneId} value={s.sceneId}>{plainText(source.paragraphs[s.start]!.runs)}</option>)}</select></label>}{kind === "split" && <label className="field"><span>New scene heading</span><input aria-label="Split scene heading" maxLength={300} value={heading} onChange={e => setHeading(e.target.value)}/></label>}<p>{kind === "duplicate" ? "Creates an independent copy of the scene. Breakdown tags keep pointing to the same elements. Script notes are not duplicated automatically." : kind === "merge" ? "Turns this scene heading into an action line so it joins the preceding scene. No words are deleted." : kind === "split" ? "Inserts a new scene heading at the cursor without deleting any text. Notes on the moved text follow it into the new scene." : "Moves the scene with its notes and formatting intact. This does not change a shoot day in Backlot."}</p><p>Numbered or locked production drafts are refused. Each operation is one Undo. If a co-writer is typing in this scene while you move it, their copy shows them any words left at the old place.</p><pre className="roadmap-preview" tabIndex={0}>{scene ? source.paragraphs.slice(scene.start, scene.end).map(p => plainText(p.runs)).join("\n\n").slice(0, 16000) : "No scene selected."}</pre>{error && <p role="alert">{error}</p>}<div className="modal-actions"><button className="button" onClick={close}>Cancel</button><button className="button primary" disabled={!scene || session.readOnly} onClick={apply}>{applyLabel}</button></div></div>; }
/** New Scene at Selection applies: a script selection that starts in a scene's body and stays in that scene. */
function canSplitAtSelection(a: App): boolean {
    return !!a.editor && a.ui.view === "script" && !a.ui.modal && !a.session.readOnly && !!newSceneTarget(a.session.doc.paragraphs(), a.editor.getSelection());
}
function newSceneAtSelectionCommand(a: App): void {
    const editor = a.editor;
    const id = newSceneAtSelection(a.session, editor?.getSelection() ?? null);
    editor?.revealParagraph(id, { select: true, ifNeeded: true });
    editor?.focus();
}
const BUTTON_HEIGHT = 28, GAP = 6;
/**
 * "New scene here", floating above where a selection starts, like the SmartType list floats under the caret. Not
 * shown while a selection is being dragged, while the script does not have focus, for a selection inside one word
 * or reaching into another scene, or in a read-only script. Escape or typing in the script puts it away until the
 * selection changes.
 */
function NewSceneButton() {
    const editor = useEditor(), session = useSession(), { readOnly } = useSessionState();
    const active = useApp(a => a.ui.view === "script" && !a.ui.modal);
    const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
    const shown = useRef(false);
    useEffect(() => {
        if (!editor || !active || readOnly)
            return setPlace(null);
        let selected = "", dismissed = false, hasTarget = false;
        const update = () => {
            const selection = editor.getSelection(), key = JSON.stringify(selection);
            if (key !== selected)
                (selected = key, dismissed = false);
            const target = dismissed ? null : newSceneTarget(session.doc.paragraphs(), selection);
            hasTarget = !!target;
            const rect = target && editor.selectionRectAt?.(target.at);
            shown.current = !!rect;
            if (!rect)
                return setPlace(null);
            const above = rect.top - GAP - BUTTON_HEIGHT;
            const maxLeft = (rect.areaRight ?? window.innerWidth) - 160;
            const next = { left: Math.max(8, Math.min(rect.left, maxLeft)), top: above >= rect.areaTop + 2 ? above : rect.bottom + GAP };
            setPlace((prev) => prev && prev.left === next.left && prev.top === next.top ? prev : next);
        };
        const onScroll = (event: Event) => {
            if (!hasTarget) return;
            const node = event.target;
            if (node instanceof Element && !node.classList.contains("editor-scroll") && !node.querySelector(".editor-pm")) return;
            update();
        };
        const dismiss = () => { dismissed = true; hasTarget = false; shown.current = false; setPlace(null); };
        const key = (event: KeyboardEvent) => {
            // Keys meant for another control (a field, a dialog) are left alone.
            if (!shown.current || event.isComposing || !editor.hasFocus?.())
                return;
            if (event.key === "Escape") {
                // Escape only puts the button away; it does not also leave focus mode or close something else.
                event.preventDefault();
                event.stopPropagation();
                dismiss();
            }
            else if (!event.metaKey && !event.ctrlKey && (event.key.length === 1 || ["Backspace", "Delete", "Enter", "Tab"].includes(event.key)))
                dismiss();
        };
        const off = editor.onSelectionChange(update);
        window.addEventListener("keydown", key, true);
        window.addEventListener("scroll", onScroll, true);
        window.addEventListener("resize", update);
        update();
        return () => {
            off();
            window.removeEventListener("keydown", key, true);
            window.removeEventListener("scroll", onScroll, true);
            window.removeEventListener("resize", update);
            shown.current = false;
        };
    }, [editor, session, active, readOnly]);
    if (!place)
        return null;
    return createPortal(<button className="scene-split-float" style={{ left: place.left, top: place.top, height: BUTTON_HEIGHT }}
        title="Start a new scene before the selection"
        // Keep the selection and the caret in the script: a click must not move focus away from the editor.
        onMouseDown={event => event.preventDefault()} onClick={() => void app.runCommand("scenes.newAtSelection")}>New scene here</button>, document.body);
}
const feature: Feature = {
    id: "scene-operations",
    commands: [
        { id: "scenes.operations", label: "Duplicate / Move / Split / Merge Scene…", menu: "Script", group: "structure", enabled: () => !app.session.readOnly, run: a => { a.flushPending(); a.openModal("scenes.operations"); } },
        { id: "scenes.newAtSelection", label: "New Scene at Selection", menu: "Script", group: "structure", enabled: canSplitAtSelection, run: newSceneAtSelectionCommand },
    ],
    modals: [{ id: "scenes.operations", title: "Scene operation preview", width: 800, component: Operations }],
    toolbar: [{ id: "scene-operations.new-scene-button", order: 998, component: NewSceneButton }],
    activate(a) {
        // The Script menu's New Scene at Selection follows the selection.
        let editor = a.editor, enabled = canSplitAtSelection(a), offSelection = () => {};
        const check = () => { const next = canSplitAtSelection(a); if (next !== enabled) (enabled = next, a.refreshMenu()); };
        const watch = () => { offSelection(); offSelection = editor?.onSelectionChange(check) ?? (() => {}); check(); };
        watch();
        const offApp = a.subscribe(() => { if (a.editor !== editor) (editor = a.editor, watch()); else check(); });
        return () => { offSelection(); offApp(); };
    },
};
export default feature;
