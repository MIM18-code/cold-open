// File > Title Page…: edit the title page fields. They are stored in the document meta (Fountain keys) and, for
// a script opened from FDX, written into Final Draft's TitlePage XML as well, so FDX export carries the edit.
import { resolveLayout, storedFdx, type Pagination, type TitleField } from "@screenplay/engine";
import { useMemo, useState } from "react";

import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useSessionState } from "../../core/hooks.ts";
import type { DocumentSession } from "../../core/session.ts";
import { printOptions, readPrintSettings } from "../print/options.ts";
import { drawPages, pageSvg } from "../print/pages.ts";
import { FIELDS, fdxTitlePage, mergeFields, titleFields, titlePageLines, valuesOf, withTitlePage, type TitleValues } from "./titlepage.ts";
import "./title-page.css";

/** Store title page fields as one undoable edit. */
export function saveTitlePage(session: DocumentSession, fields: TitleField[]): void {
  session.edit(() => {
    session.doc.meta.set("titlePage", fields);
    // Through the engine's guard: the value is shared, and a co-writer can have set it to any shape.
    const fdx = storedFdx(session.doc);
    if (fdx) session.doc.meta.set("fdx", withTitlePage(fdx, fields));
  });
}

/** The page as it would print with these fields. Null fields draw the page as it is now, in Final Draft's own layout when it has one. */
function TitlePreview({ fields }: { fields: TitleField[] | null }) {
  const { page, svg } = useMemo(() => {
    const script = app.session.script(), layout = resolveLayout(printOptions(script, readPrintSettings(app.settings)));
    const shown = !fields ? script : { titlePage: fields, ...(script.fdx ? { fdx: withTitlePage(script.fdx, fields) } : {}) };
    const [drawing] = drawPages(script, { layout, pages: [] } as unknown as Pagination, { sceneNumbers: "both", header: "", titlePage: titlePageLines(shown, layout.page) ?? [] });
    return { page: layout.page, svg: pageSvg(drawing!, layout.page) };
  }, [fields]);
  return <div className="title-page-preview" role="img" aria-label="Title page preview" style={{ aspectRatio: `${page.width} / ${page.height}` }} dangerouslySetInnerHTML={{ __html: svg }} />;
}

function TitlePageModal({ close }: ModalProps) {
  const [opened] = useState(() => {
    const script = app.session.script();
    const fields = titleFields(script);
    const values = valuesOf(fields);
    // A new title page starts with the usual credit line.
    const initial = Object.values(values).some(Boolean) ? values : { ...values, Credit: "Written by" };
    return { session: app.session, fields, initial, finalDraft: !!fdxTitlePage(script) };
  });
  const [values, setValues] = useState<TitleValues>(opened.initial);
  const { readOnly } = useSessionState();
  const set = (key: string, value: string) => setValues((current) => ({ ...current, [key]: value }));
  const changed = FIELDS.some((field) => (values[field.key] ?? "") !== (opened.initial[field.key] ?? ""));
  const blank = !opened.fields.length;
  const drawn = useMemo(() => changed || blank ? mergeFields(opened.fields, values) : null, [changed, blank, opened, values]);
  const save = () => {
    // Saving unchanged fields would still replace a Final Draft title page with the generated layout.
    if (changed && !readOnly && opened.session === app.session) saveTitlePage(app.session, mergeFields(opened.fields, values));
    close();
  };
  return (
    <form className="title-page-form" onSubmit={(event) => (event.preventDefault(), save())}>
      <div className="title-page-columns">
      <fieldset className="title-page-fields" disabled={readOnly}>
        {FIELDS.map((field) => (
          <label key={field.key} className="field">
            <span>{field.label}</span>
            {field.multiline
              ? <textarea name={field.key} rows={field.key === "Contact" ? 4 : 2} value={values[field.key] ?? ""} placeholder={field.placeholder}
                  onChange={(event) => set(field.key, event.target.value)} />
              : <input name={field.key} value={values[field.key] ?? ""} placeholder={field.placeholder}
                  autoFocus={field.key === "Title"} onChange={(event) => set(field.key, event.target.value)} />}
          </label>
        ))}
      </fieldset>
      <TitlePreview fields={drawn} />
      </div>
      {readOnly || opened.finalDraft ? <p className="title-page-note">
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
};

export default feature;
