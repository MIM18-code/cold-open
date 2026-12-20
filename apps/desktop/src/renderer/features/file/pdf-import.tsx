import { plainText, ScreenplayDoc, scriptFromPdf, type InspectedPdf } from "@screenplay/engine";
import { useEffect, useMemo, useState } from "react";
import type { OpenedFile } from "../../../shared/api.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { DocumentSession } from "../../core/session.ts";
import { ELEMENT_LABELS } from "../editor/rules.ts";
import { baseName } from "./formats.ts";
import "./pdf-import.css";

export function PdfImport({ props: { file, session }, close }: ModalProps<{ file: OpenedFile; session: DocumentSession }>) {
  const [status, setStatus] = useState("Opening PDF…");
  const [error, setError] = useState("");
  const [pdf, setPdf] = useState<InspectedPdf>();
  const [title, setTitle] = useState(false);
  const [headers, setHeaders] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void import("./pdf-reader.ts").then(reader => reader.readPdf(file.data, signal, setStatus)).then(result => {
      if (!signal.aborted) {
        setTitle(result.titlePage);
        setPdf(result);
      }
    }).catch(reason => { if (!signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [file]);
  const script = useMemo(() => pdf && scriptFromPdf(pdf, title, headers), [pdf, title, headers]);

  const open = () => {
    if (!script?.paragraphs.length) return;
    app.flushPending();
    if (session !== app.session || !session.pristine || session.readOnly) {
      setError("The open script changed. Close this preview and import the PDF again.");
      return;
    }
    const copy = new DocumentSession(ScreenplayDoc.fromScript(script), { name: baseName(file.name) });
    copy.markDirty();
    close();
    app.setSession(copy);
    app.setView("script");
  };

  return <div className="pdf-import">
    <strong>{file.name}</strong>
    {!pdf && !error && <p role="status">{status}</p>}
    {pdf && script && <>
      <p>Check the formatting below. The editable copy will open as a new script. Your PDF stays untouched.</p>
      {pdf.rows.length > 1 && <label><input type="checkbox" checked={title} onChange={e => setTitle(e.target.checked)} /> First page is a title page</label>}
      {!!pdf.furniture.size && <label><input type="checkbox" checked={headers} onChange={e => setHeaders(e.target.checked)} /> Remove page numbers and repeated headers or footers ({pdf.furniture.size} lines)</label>}
      {!!pdf.emptyPages.length && <p role="alert">No script text on PDF pages {pdf.emptyPages.join(", ")}. Scans need OCR before import.</p>}
      <div className="pdf-import-preview" role="region" aria-label="Screenplay preview" tabIndex={0}>
        {script.titlePage.map(field => <div key={field.key}><span>{field.key}</span><b>{field.values.join("\n")}</b></div>)}
        {script.paragraphs.slice(0, 150).map(p => <div key={p.id}><span>{ELEMENT_LABELS[p.type]} {p.sceneNumber}</span><div>{plainText(p.runs)}</div></div>)}
      </div>
      <p role="status">{pdf.rows.length} PDF {pdf.rows.length === 1 ? "page" : "pages"} · {script.paragraphs.length} elements
        {script.paragraphs.length > 150 && " · Showing the first 150"}
        {!script.paragraphs.length && " · No script text to import. Check the options above."}</p>
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions">
      <button className="button" onClick={close}>Cancel</button>
      <button className="button primary" disabled={!script?.paragraphs.length || !!error} onClick={open}>Open editable copy</button>
    </div>
  </div>;
}
