import { useEffect, useState } from "react";
import type { OpenedFile } from "../../../shared/api.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import type { ImportChoice } from "./editor-import.ts";
import { ImportActions, useCancelImport } from "./import-actions.tsx";
import { ScriptPreview } from "./script-preview.tsx";

const count = (n: number, label: string) => `${n} ${label}${n === 1 ? "" : "s"}`;

export function EditorImport({ props: { file, session }, close, dismissRef }: ModalProps<{ file: OpenedFile; session: DocumentSession }>) {
  const [result, setResult] = useState<{ choices: ImportChoice[]; create: (choice: ImportChoice) => DocumentSession }>();
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const cancel = useCancelImport(session, close, dismissRef);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    void import("./editor-import.ts").then(async ({ inspectEditorFile, importedSession }) => {
      const choices = await inspectEditorFile(file, signal);
      if (!signal.aborted) setResult({ choices, create: importedSession });
    }).catch(reason => {
      if (!signal.aborted) setError(`Couldn’t import this file. ${errorMessage(reason)}`);
    });
    return () => controller.abort();
  }, [file]);
  const choice = result?.choices[index];
  const open = () => {
    if (!choice || !result) return;
    app.flushPending();
    if (session !== app.session || !session.pristine || session.readOnly) {
      setError("The open script changed. Close this preview and import again.");
      return;
    }
    try {
      const copy = result.create(choice);
      close();
      app.setSession(copy);
      app.setView("script");
    } catch (reason) { setError(errorMessage(reason)); }
  };
  return <div className="pdf-import">
    <strong>{file.name}</strong>
    {!result && !error && <p role="status">Reading the script…</p>}
    {result && choice && <>
      {result.choices.length > 1 && <label><span>Script</span>
        <select className="input" value={index} onChange={e => setIndex(Number(e.target.value))}>
          {result.choices.map((item, i) => <option value={i} key={i}>{i + 1}. {item.name}</option>)}
        </select>
      </label>}
      <p role="status">{choice.format} · {count(choice.scenes, "scene")} · {count(choice.notes, "note")} · {count(choice.revisions?.sets.length ?? 0, "revision set")}</p>
      <ScriptPreview script={choice.script} />
      {choice.script.paragraphs.length > 150 && <p>Showing the first 150 of {choice.script.paragraphs.length} elements.</p>}
      {choice.warnings.map(text => <p key={text}>{text}</p>)}
      <p>The copy opens as a new script. Your original file stays unchanged.</p>
    </>}
    {error && <p role="alert">{error}</p>}
    <ImportActions ready={!!choice && !error} cancel={cancel} open={open} />
  </div>;
}
