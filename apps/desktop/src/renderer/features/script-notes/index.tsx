import { changeScriptNote, plainText, type ScriptNoteInfo, type TextPosition } from "@screenplay/engine";
import { useState } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { NOTE_COLOR } from "../rewrite/drafts.ts";
import { shortColor } from "../rewrite/notes.ts";
import { newNote, showNotes } from "../rewrite/panel.tsx";
interface EditProps {
    sessionId: string;
    version: number;
    note?: ScriptNoteInfo;
    attach?: {
        from: TextPosition;
        to: TextPosition;
    };
}
function EditNote({ props, close }: ModalProps<EditProps>) {
    const [text, setText] = useState(props.note?.text ?? ""), [author, setAuthor] = useState(props.note?.author ?? ""), [color, setColor] = useState(props.note?.color ?? NOTE_COLOR), [error, setError] = useState("");
    const apply = () => {
        try {
            const session = app.session;
            if (session.id !== props.sessionId || session.version !== props.version)
                throw new Error("The draft changed. Close this dialog and reopen the script note.");
            session.undo.stopCapturing();
            session.edit(() => changeScriptNote(session.doc, props.note?.key ?? null, { text, author, color }, props.attach));
            session.undo.stopCapturing();
            close();
        }
        catch (e) {
            setError(errorMessage(e));
        }
    };
    return <div className="roadmap-dialog">
    <label className="field"><span>Note text</span><textarea aria-label="Script note text" rows={7} maxLength={20000} value={text} onChange={(e) => setText(e.target.value)}/></label>
    <label className="field"><span>Author</span><input aria-label="Script note author" maxLength={160} value={author} onChange={(e) => setAuthor(e.target.value)}/></label>
    <label className="field"><span>Color</span><input type="color" aria-label="Script note color" value={shortColor(color) ?? "#ffff99"} onChange={(e) => setColor(e.target.value)}/></label>
    {/* A co-writer can delete the passage while this is open; throwing here would lose what the writer typed. */}
    {props.attach && <p>Pinned to: {app.session.doc.has(props.attach.from.paragraphId) ? plainText(app.session.doc.paragraph(props.attach.from.paragraphId).runs).slice(0, 160) : "a passage that was deleted"}</p>}
    {error && <p role="alert">{error}</p>}<div className="dialog-actions"><button className="button" onClick={close}>Cancel</button><button className="button primary" disabled={!text.trim()} onClick={apply}>Save note</button></div>
  </div>;
}
/** Script notes are listed and written in the Notes panel (features/rewrite). These ids stay for saved shortcuts and workspaces. */
const feature: Feature = { id: "fdxNotes", modals: [{ id: "fdxNotes.edit", title: "Script Note", width: 650, component: EditNote }], commands: [
        { id: "fdxNotes.open", label: "Show Notes", hidden: true, run: () => showNotes("all") },
        { id: "panel.fdxNotes", label: "Show Notes", hidden: true, run: (a) => a.togglePanel("fdxNotes") },
        { id: "fdxNotes.new", label: "New Note on Selection", hidden: true, enabled: () => !app.session.readOnly, run: () => newNote() },
    ] };
export default feature;
