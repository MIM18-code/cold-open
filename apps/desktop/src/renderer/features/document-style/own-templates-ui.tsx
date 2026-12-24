// File > Save as Template…, and My templates at the top of New from Template.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { TEMPLATES, templateName, type TemplateEntry, type TemplateWrite } from "../../../shared/channels/templates.ts";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { encodeTemplate, sessionFromTemplate } from "./own-templates.ts";
import "./own-templates.css";

/** A new script from one of the writer's templates. */
export async function openTemplate(name: string): Promise<DocumentSession> {
  const data = await desktop.invoke<Uint8Array>(TEMPLATES.read, name);
  try {
    return sessionFromTemplate(data);
  } catch {
    throw new Error(`The template “${name}” is damaged.`);
  }
}

/** The script's name as a first suggestion, when it can be one. */
function suggestedName(): string {
  try { return app.session.name === "Untitled" ? "" : templateName(app.session.name); } catch { return ""; }
}

export function SaveTemplateDialog({ close }: ModalProps) {
  const [name, setName] = useState(suggestedName), [keepText, setKeepText] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const save = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const clean = templateName(name);
      app.flushPending();
      const data = encodeTemplate(app.session.doc, clean, keepText);
      if (await desktop.invoke<TemplateWrite>(TEMPLATES.save, clean, data, false) === "exists") {
        const answer = await messageBox({
          type: "warning", message: `Replace the template “${clean}”?`, detail: "A template with this name already exists.",
          buttons: ["Cancel", "Replace"], defaultId: 0, cancelId: 0,
        });
        if (answer !== 1) return;
        await desktop.invoke(TEMPLATES.save, clean, data, true);
      }
      close();
      app.toast(`Saved the template “${clean}”.`, "info");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return <form className="save-template" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label className="field"><span>Name</span>
      <input className="input" autoFocus value={name} maxLength={80} onFocus={(event) => event.target.select()} onChange={(event) => { setName(event.target.value); setError(""); }} />
    </label>
    <fieldset aria-label="What to keep">
      <label><input type="radio" name="keep" checked={!keepText} onChange={() => setKeepText(false)} />Layout and title page only</label>
      <label><input type="radio" name="keep" checked={keepText} onChange={() => setKeepText(true)} />Keep the text too</label>
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions">
      <button type="button" className="button" disabled={busy} onClick={close}>Cancel</button>
      <button className="button primary" disabled={busy || !name.trim()}>Save</button>
    </div>
  </form>;
}

let stopRenaming: (() => void) | null = null;

/** Escape in the rename field leaves the field, not the dialog, whose own Escape listener is added later than this. */
export function installRenameEscape(): void {
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !stopRenaming) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stopRenaming();
  }, true);
}

let known: TemplateEntry[] = [];

/** Read the list before the dialog opens, so it opens at its full size with the first of the writer's templates focused. */
export async function loadTemplates(): Promise<TemplateEntry[]> {
  known = await desktop.invoke<TemplateEntry[]>(TEMPLATES.list);
  return known;
}

export function MyTemplates({ busy, onChoose, onError }: { busy: boolean; onChoose: (name: string) => void; onError: (message: string) => void }) {
  const [entries, setEntries] = useState(known), [renaming, setRenaming] = useState<string | null>(null), [draft, setDraft] = useState("");
  const root = useRef<HTMLElement>(null);
  const load = async () => {
    try { setEntries(await loadTemplates()); } catch (failure) { onError(errorMessage(failure)); }
  };
  useEffect(() => { void load(); }, []);
  // After a change the row's buttons are new ones, so focus is put back by name once they are drawn.
  const [target, focus] = useState<{ name?: string } | null>(null);
  useLayoutEffect(() => {
    if (!target) return;
    const rows = [...(root.current?.querySelectorAll<HTMLElement>("[data-template]") ?? [])];
    const row = rows.find((element) => element.dataset.template === target.name);
    (row?.querySelector<HTMLElement>(".template-rename") ?? document.querySelector<HTMLElement>(".template-groups .file-choice:not(:disabled)"))?.focus();
  }, [target]);
  const finish = (name: string) => { setRenaming(null); focus({ name }); };
  useEffect(() => {
    stopRenaming = renaming === null ? null : () => finish(renaming);
    return () => { stopRenaming = null; };
  }, [renaming]);
  const rename = async (from: string) => {
    onError("");
    try {
      const to = templateName(draft);
      if (await desktop.invoke<TemplateWrite>(TEMPLATES.rename, from, to) === "exists") throw new Error(`There is already a template named “${to}”.`);
      await load();
      finish(to);
    } catch (failure) {
      onError(errorMessage(failure));
    }
  };
  const remove = async (name: string) => {
    onError("");
    const answer = await messageBox({
      type: "warning", message: `Delete the template “${name}”?`, detail: "Scripts made from it are not changed.",
      buttons: ["Cancel", "Delete"], defaultId: 0, cancelId: 0,
    });
    if (answer !== 1) return;
    try {
      const at = entries.findIndex((entry) => entry.name === name), next = entries[at + 1] ?? entries[at - 1];
      await desktop.invoke(TEMPLATES.remove, name);
      await load();
      focus({ name: next?.name });
    } catch (failure) {
      onError(errorMessage(failure));
    }
  };
  if (!entries.length) return null;
  return <section ref={root} aria-labelledby="my-templates"><h3 id="my-templates">My templates</h3>
    <ul>{entries.map(({ name, damaged }) => <li key={name} className="own-template" data-template={name}>
      {renaming === name ? <form onSubmit={(event) => { event.preventDefault(); void rename(name); }}>
        <input className="input" autoFocus aria-label={`New name for ${name}`} value={draft} maxLength={80} onFocus={(event) => event.target.select()} onChange={(event) => setDraft(event.target.value)} />
        <button className="button" disabled={!draft.trim()}>Rename</button>
        <button type="button" className="button" onClick={() => finish(name)}>Cancel</button>
      </form> : <>
        <button type="button" className="list-row file-choice" disabled={busy || damaged} onClick={() => onChoose(name)}>
          <strong>{name}</strong>{damaged && <span>This file is damaged.</span>}
        </button>
        <button type="button" className="button template-rename" disabled={busy} aria-label={`Rename ${name}`} onClick={() => { onError(""); setDraft(name); setRenaming(name); }}>Rename</button>
        <button type="button" className="button" disabled={busy} aria-label={`Delete ${name}`} onClick={() => void remove(name)}>Delete</button>
      </>}
    </li>)}</ul>
  </section>;
}
