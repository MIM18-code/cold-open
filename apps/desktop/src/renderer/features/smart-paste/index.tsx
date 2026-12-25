import { useMemo, useState } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import { inOtherTextField } from "../../core/keyboard.ts";
import { ScriptExcerpt } from "../../shell/ScriptExcerpt.tsx";
import { holdSelection, selectionNow } from "../editor/positions.ts";
import { applyPaste, pageFurniture, preparePaste, screenplayPaste, textIn, type PasteMode } from "./model.ts";
interface Captured {
  session: DocumentSession;
  replaced: string;
  inId: string;
  text: string;
  mode: PasteMode;
}
async function open(mode: PasteMode, preview: boolean): Promise<void> {
  app.flushPending();
  const session = app.session, before = app.editor?.getSelection();
  if (!before || session.readOnly) throw new Error("Place the cursor in an editable screenplay first.");
  const replaced = textIn(session.doc, before), inId = before.anchor.paragraphId, held = holdSelection(session.doc, before);
  const text = isDesktop ? await desktop.invoke<string>("clipboard:read-text") : await navigator.clipboard.readText();
  // A co-writer's edits take the selection along; the writer moving it or going to another field, or anyone
  // changing its words, stops the paste.
  const selection = app.editor?.getSelection(), at = held && selectionNow(session.doc.ydoc, held);
  if (app.session !== session || !selection || !at || inOtherTextField() || !session.doc.has(inId) || textIn(session.doc, selection) !== replaced
    || session.doc.bodyIndex(selection.anchor) !== at.anchor || session.doc.bodyIndex(selection.head) !== at.head) throw new Error("The document changed while reading the clipboard. Paste again.");
  if (preview) app.openModal("paste.review", { session, replaced, inId, text, mode });
  else {
    applyPaste(session, replaced, inId, selection, text, mode);
    app.editor?.focus();
  }
}
function PasteReview({ props, close }: ModalProps<Captured>) {
  const [mode, setMode] = useState(props.mode),
    [text, setText] = useState(props.text),
    [removed, setRemoved] = useState(new Set<number>()),
    [unwrap, setUnwrap] = useState(false),
    [error, setError] = useState("");
  const candidates = useMemo(() => pageFurniture(text), [text]);
  const result = useMemo(() => preparePaste(text, removed, unwrap), [text, removed, unwrap]);
  const paragraphs = useMemo(() => (mode === "screenplay" ? screenplayPaste(result) : []), [mode, result]);
  const apply = () => {
    try {
      // The editor's own selection follows what a co-writer types.
      const selection = app.editor?.getSelection();
      if (app.session !== props.session || !selection) throw new Error("The open script changed. Nothing was pasted.");
      const ids = applyPaste(props.session, props.replaced, props.inId, selection, result, mode);
      close();
      app.editor?.focus();
      if (ids.at(-1)) app.editor?.revealParagraph(ids.at(-1)!, { select: false });
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <div className="roadmap-dialog">
      <p>Nothing is removed unless you check it below. One Undo restores your draft.</p>
      <label className="field">
        <span>Paste mode</span>
        <select aria-label="Paste mode" value={mode} onChange={(e) => setMode(e.target.value as PasteMode)}>
          <option value="screenplay">Detect screenplay elements</option>
          <option value="plain">Paste as plain text in the current element</option>
        </select>
      </label>
      <label className="field">
        <span>Clipboard text</span>
        <textarea
          aria-label="Paste source"
          rows={8}
          maxLength={500000}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setRemoved(new Set());
          }}
        />
      </label>
      <details>
        <summary>Review possible PDF headers, footers, and page numbers ({candidates.length})</summary>
        <p>These are guesses, including continuation labels that may be intentional. Check only the exact lines to remove.</p>
        {candidates.map((c) => (
          <label className="roadmap-check" key={c.line}>
            <input
              type="checkbox"
              checked={removed.has(c.line)}
              onChange={() =>
                setRemoved((old) => {
                  const next = new Set(old);
                  next.has(c.line) ? next.delete(c.line) : next.add(c.line);
                  return next;
                })
              }
            />
            {c.reason} · line {c.line + 1}: {c.text || "[blank]"}
          </label>
        ))}
      </details>
      <label className="check">
        <input type="checkbox" checked={unwrap} onChange={(e) => setUnwrap(e.target.checked)} />
        <span>Join indented lines that continue a sentence</span>
      </label>
      <div aria-label="Paste preview" className="roadmap-preview">
        {mode === "plain" ? <pre>{result}</pre> : <ScriptExcerpt labels paragraphs={paragraphs.slice(0, 200)} />}
      </div>
      <p>
        {removed.size} {removed.size === 1 ? "line" : "lines"} selected for removal.{" "}
        {mode === "screenplay"
          ? `${paragraphs.length} ${paragraphs.length === 1 ? "element" : "elements"}.${paragraphs.length > 200 ? " Showing the first 200." : ""}`
          : "Line breaks stay inside the current element."}
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="button" onClick={close}>
          Cancel
        </button>
        <button className="button primary" onClick={apply}>
          Paste reviewed text
        </button>
      </div>
    </div>
  );
}
const feature: Feature = {
  id: "smart-paste",
  modals: [{ id: "paste.review", title: "Paste and Clean Up", width: 850, component: PasteReview }],
  commands: [
    {
      id: "paste.plain",
      label: "Paste as Plain Text",
      menu: "Edit",
      group: "paste-modes",
      enabled: () => !!app.editor && !app.session.readOnly && !inOtherTextField(),
      run: () => open("plain", false),
    },
    {
      id: "paste.smart",
      label: "Paste and Clean Up…",
      menu: "Edit",
      group: "paste-modes",
      accelerator: desktop.platform === "darwin" ? "CmdOrCtrl+Shift+V" : "CmdOrCtrl+Alt+Shift+V",
      enabled: () => !!app.editor && !app.session.readOnly && !inOtherTextField(),
      run: () => open("screenplay", true),
    },
  ],
};
export default feature;
