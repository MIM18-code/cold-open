import { applyTag, removeTag, plainText, TAG_CATEGORIES, tagDefinitions } from "@screenplay/engine";
import { useState } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { textIn } from "../smart-paste/model.ts";
function TagDialog({ close }: ModalProps) {
  const [session] = useState(app.session),
    [selection] = useState(() => app.editor?.getSelection()),
    [text] = useState(() => selection && textIn(session.doc, selection));
  const [category, setCategory] = useState("Props"),
    [label, setLabel] = useState(() => {
      if (!selection || selection.anchor.paragraphId !== selection.head.paragraphId) return "";
      const p = session.doc.paragraph(selection.anchor.paragraphId);
      return plainText(p.runs)
        .slice(Math.min(selection.anchor.offset, selection.head.offset), Math.max(selection.anchor.offset, selection.head.offset))
        .slice(0, 200);
    });
  const [replace, setReplace] = useState(false),
    [error, setError] = useState("");
  const definitions = tagDefinitions(session.script()),
    categories = [
      ...new Set([...TAG_CATEGORIES.map((c) => c[0]), ...definitions.map((d) => d.category).filter((c) => c !== "Unresolved category")]),
    ];
  const change = (remove = false) => {
    try {
      // The editor's own selection follows what a co-writer types.
      const selection = app.editor?.getSelection();
      if (!selection || app.session !== session || textIn(session.doc, selection) !== text || session.readOnly)
        throw new Error("The selection or draft changed. Select the text and open Tag Selected Text again.");
      session.undo.stopCapturing();
      session.edit(() =>
        remove
          ? removeTag(session.doc, selection.anchor, selection.head)
          : applyTag(session.doc, selection.anchor, selection.head, category, label, replace),
      );
      session.undo.stopCapturing();
      close();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <div className="roadmap-dialog">
      <label className="field">
        <span>Category</span>
        <select aria-label="Breakdown category" value={category} onChange={(e) => setCategory(e.target.value)}>
          {categories.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Element name</span>
        <input
          aria-label="Breakdown element name"
          list="breakdown-existing"
          value={label}
          maxLength={200}
          onChange={(e) => setLabel(e.target.value)}
        />
        <datalist id="breakdown-existing">
          {definitions
            .filter((d) => d.category === category)
            .map((d) => (
              <option value={d.label} key={d.number} />
            ))}
        </datalist>
      </label>
      <label className="check">
        <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
        <span>Replace other tags inside this selection</span>
      </label>
      <p>Locations come from scene headings. Tags carry over to Final Draft files.</p>
      <p>Removing a tag keeps the text and the element name.</p>
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="button" onClick={close}>
          Cancel
        </button>
        <button className="button" onClick={() => change(true)}>
          Remove tags from selection
        </button>
        <button className="button primary" onClick={() => change()}>
          Apply breakdown tag
        </button>
      </div>
    </div>
  );
}
const feature: Feature = {
  id: "breakdown-tags",
  commands: [
    {
      id: "tags.selection",
      label: "Tag Selected Text…",
      menu: "Tools",
      group: "production",
      enabled: () => !app.session.readOnly,
      run: (a) => {
        a.flushPending();
        const selection = a.editor?.getSelection();
        if (
          !selection ||
          (selection.anchor.paragraphId === selection.head.paragraphId && selection.anchor.offset === selection.head.offset)
        ) {
          a.toast("Select text in the script before tagging.", "info");
          return;
        }
        a.openModal("tags.selection");
      },
    },
  ],
  modals: [{ id: "tags.selection", title: "Tag Selected Text", width: 620, component: TagDialog }],
};
export default feature;
