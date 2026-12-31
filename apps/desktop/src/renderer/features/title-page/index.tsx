// File > Title Page…: edit the title page fields. They are stored in the document meta (Fountain keys) and, for
// a script opened from FDX, written into Final Draft's TitlePage XML as well, so FDX export carries the edit.
import { resolveLayout, storedFdx, type Pagination, type ScreenplayDoc, type Script, type TitleField, type XmlNode } from "@screenplay/engine";
import { useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type * as Y from "yjs";

import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useScript, useSessionState } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { printOptions, readPrintSettings } from "../print/options.ts";
import { drawPages, pageSvg } from "../print/pages.ts";
import { FIELDS, fdxTitlePage, mergeFields, titleFields, titlePageLines, titleSheets, valuesOf, withPage, withTitlePage, type TitleLine, type TitleValues } from "./titlepage.ts";
import "./title-page.css";

/** The TitlePage element that belongs to each value of "titlePage" that this window has had. Undo and Redo bring back the value itself. */
const pages = new WeakMap<object, XmlNode | undefined>();
const titleOf = ({ meta }: ScreenplayDoc): object => meta.get("titlePage") as object | undefined ?? meta;

/** Store title page fields as one undoable edit. */
export function saveTitlePage(session: DocumentSession, fields: TitleField[]): void {
  const { doc } = session;
  session.edit(() => {
    // Through the engine's guard: the value is shared, and a co-writer can have set it to any shape.
    const fdx = storedFdx(doc);
    if (fdx) pages.set(titleOf(doc), fdxTitlePage({ fdx }));
    doc.meta.set("titlePage", fields);
    if (!fdx) return;
    const next = withTitlePage(fdx, fields);
    doc.meta.set("fdx", next);
    pages.set(titleOf(doc), fdxTitlePage({ fdx: next }));
  });
}

/**
 * Undo puts the title page back, but the FDX value only if nobody has changed it since, and a co-writer's note does. Then
 * only the page in it goes back, because that is the one that prints.
 */
export function followTitleUndo(session: DocumentSession): () => void {
  const { doc, undo } = session;
  const observe = ({ keysChanged }: Y.YMapEvent<unknown>, { origin }: Y.Transaction) => {
    const fdx = origin === undo && keysChanged.has("titlePage") && !keysChanged.has("fdx") && storedFdx(doc), title = titleOf(doc);
    if (fdx && pages.has(title)) doc.ydoc.transact(() => { doc.meta.set("fdx", withPage(fdx, pages.get(title))); }, "follow-undo");
  };
  doc.meta.observe(observe);
  return () => doc.meta.unobserve(observe);
}

/** The page as it would print with these fields. Null fields draw the page as it is now, in Final Draft's own layout when it has one. */
function TitlePreview({ script, fields }: { script: Script; fields: TitleField[] | null }) {
  const { page, sheets } = useMemo(() => {
    const layout = resolveLayout(printOptions(script, readPrintSettings(app.settings)));
    const shown = !fields ? script : { titlePage: fields, ...(script.fdx ? { fdx: withTitlePage(script.fdx, fields) } : {}) };
    const sheets = titleSheets(titlePageLines(shown, layout.page) ?? [], layout.page);
    const draw = (titlePage: TitleLine[]) => pageSvg(drawPages(script, { layout, pages: [] } as unknown as Pagination, { sceneNumbers: "both", header: "", titlePage })[0]!, layout.page);
    return { page: layout.page, sheets: sheets.map(draw) };
  }, [script, fields]);
  return <div className="title-page-sheets">
    {sheets.length > 1 && <p className="title-page-note" role="status">The title page takes {sheets.length} pages.</p>}
    {sheets.map((svg, i) => <div key={i} className="title-page-preview" role="img" aria-label={i ? `Title page preview, page ${i + 1}` : "Title page preview"}
      style={{ aspectRatio: `${page.width} / ${page.height}` }} dangerouslySetInnerHTML={{ __html: svg }} />)}
  </div>;
}

/** The form's values: what the writer typed, and in the other fields what the script has now. */
function form(script: Script, typed: TitleValues) {
  const fields = titleFields(script), stored = valuesOf(fields);
  // A new title page starts with the usual credit line.
  const now = Object.values(stored).some(Boolean) ? stored : { ...stored, Credit: "Written by" };
  return { fields, now, values: { ...now, ...typed }, changed: Object.keys(typed).some((key) => typed[key] !== now[key]) };
}

function TitlePageModal({ close, dismissRef }: ModalProps) {
  const [session] = useState(() => app.session);
  // Only the fields the writer typed in, so that Save leaves what a co-writer has put in the others.
  const [typed, setTyped] = useState<TitleValues>({});
  const { readOnly } = useSessionState();
  const script = useScript();
  const { fields, now, values, changed } = useMemo(() => form(script, typed), [script, typed]);
  const drawn = useMemo(() => changed || !fields.length ? mergeFields(fields, values) : null, [changed, fields, values]);
  // One that is as in the script again has nothing to save.
  const set = (key: string, value: string) => setTyped(({ [key]: _, ...others }) => value === form(session.script(), {}).values[key] ? others : { ...others, [key]: value });
  const save = () => {
    const { fields, values, changed } = form(session.script(), typed);
    // Saving unchanged fields would still replace a Final Draft title page with the generated layout.
    if (changed && !readOnly && session === app.session) saveTitlePage(session, mergeFields(fields, values));
    close();
  };
  const asking = useRef(false);
  /** False when the writer goes back to the form. */
  const mayClose = async () => {
    if (asking.current) return false;
    if (!changed || readOnly || session !== app.session) return true;
    asking.current = true;
    try {
      const answer = await messageBox({ type: "warning", message: "Save changes to the title page?", buttons: ["Save", "Don't Save", "Cancel"], defaultId: 0, cancelId: 2 });
      if (answer === 0) save();
      return answer !== 2;
    } finally { asking.current = false; }
  };
  useImperativeHandle(dismissRef, () => async () => { if (await mayClose()) close(); });
  // Closing the window or quitting would lose the form too.
  useEffect(() => {
    app.closeGuard = mayClose;
    return () => { if (app.closeGuard === mayClose) app.closeGuard = null; };
  });
  return (
    <form className="title-page-form" onSubmit={(event) => (event.preventDefault(), save())}>
      <div className="title-page-columns">
      <fieldset className="title-page-fields" disabled={readOnly}>
        {FIELDS.map((field) => (
          <label key={field.key} className="field">
            <span>{field.label}</span>
            {/* A one-line field would join the lines of a title that has two. */}
            {field.multiline || now[field.key]?.includes("\n")
              ? <textarea name={field.key} autoFocus={field.key === "Title"} rows={Math.max(field.key === "Contact" ? 4 : 2, Math.min(4, (now[field.key] ?? "").split("\n").length))} value={values[field.key] ?? ""} placeholder={field.placeholder}
                  onChange={(event) => set(field.key, event.target.value)} />
              : <input name={field.key} value={values[field.key] ?? ""} placeholder={field.placeholder}
                  autoFocus={field.key === "Title"} onChange={(event) => set(field.key, event.target.value)} />}
          </label>
        ))}
      </fieldset>
      <TitlePreview script={script} fields={drawn} />
      </div>
      {readOnly || fdxTitlePage(script) ? <p className="title-page-note">
        {readOnly ? "This script is read-only, so the title page can't be changed." : "Saving a change replaces Final Draft's title page layout with the standard one."}
      </p> : null}
      <div className="modal-actions">
        <button type="button" className="button" onClick={close}>{readOnly ? "Close" : "Cancel"}</button>
        <button type="submit" className="button primary" disabled={readOnly}>Save</button>
      </div>
    </form>
  );
}

const feature: Feature = {
  id: "title-page",
  commands: [
    { id: "title-page.edit", label: "Title Page…", menu: "File", group: "title-page", run: (a) => a.openModal("title-page.edit") },
  ],
  modals: [{ id: "title-page.edit", title: "Title Page", width: 860, component: TitlePageModal }],
  activate(a) {
    let stop = followTitleUndo(a.session);
    const off = a.onSession((session) => { stop(); stop = followTitleUndo(session); });
    return () => { stop(); off(); };
  },
};

export default feature;
