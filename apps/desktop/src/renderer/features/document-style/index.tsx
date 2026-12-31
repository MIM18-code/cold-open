import { TEMPLATE_IDS, TEMPLATE_NAMES, TEMPLATE_NOTES, underlineEntrances } from "@screenplay/engine";
import { useState } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { ownTemplateRef } from "../../../shared/channels/templates.ts";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, isDesktop, messageBox } from "../../core/platform.ts";
import { DocumentSession } from "../../core/session.ts";
import { PageLayoutDialog } from "./layout-dialog.tsx";
import { installRenameEscape, loadTemplates, MyTemplates, openTemplate, SaveTemplateDialog } from "./own-templates-ui.tsx";

/** Show the new script with the keyboard in it. The dialog would otherwise give the focus back to the button that opened it. */
function startWriting(session: DocumentSession, close: () => void): void {
  app.setSession(session);
  close();
  // The page behind the dialog takes no focus until the dialog is gone.
  requestAnimationFrame(() => app.editor?.focus());
}

function NewTemplateDialog({ close }: ModalProps) {
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const start = async (make: () => DocumentSession | Promise<DocumentSession>, ref: string) => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      // Made before anything opens or closes, so a template that cannot be read says so here.
      const session = await make();
      if (app.session.pristine) return startWriting(session, close);
      if (isDesktop) {
        // Another document stays open in this window; the new script gets its own.
        session.destroy();
        await desktop.invoke(CHANNELS.newWindow, undefined, "open", ref);
        close();
        return;
      }
      const response = await messageBox({
        type: "warning", message: "Start a new script from this template?",
        detail: "The script open in this window will close. Save it first if you need it.",
        buttons: ["New Script", "Cancel"], defaultId: 0, cancelId: 1,
      });
      if (response !== 0) return;
      startWriting(session, close);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return <div className="template-groups">
    {error && <p role="alert">{error}</p>}
    {isDesktop && <MyTemplates busy={busy} onError={setError} onChoose={(name) => void start(() => openTemplate(name), ownTemplateRef(name))} />}
    <section aria-labelledby="built-in-templates"><h3 id="built-in-templates">Built-in templates</h3>
      <div className="file-choice-list">{TEMPLATE_IDS.map((id) => (
        <button type="button" key={id} className="list-row file-choice" disabled={busy} onClick={() => void start(() => DocumentSession.untitled(id), id)}>
          <strong>{TEMPLATE_NAMES[id]}</strong><span>{TEMPLATE_NOTES[id]}</span>
        </button>
      ))}</div>
    </section>
    <div className="modal-actions"><button className="button" disabled={busy} onClick={close}>Cancel</button></div>
  </div>;
}

const feature: Feature = {
  id: "document-style",
  commands: [
    { id: "template.new", label: "New from Template…", menu: "File", group: "template", run: async (a) => {
      a.flushPending();
      // The dialog reads the list again and reports a failure there.
      if (isDesktop) await loadTemplates().catch(() => undefined);
      a.openModal("template.new");
    } },
    { id: "layout.edit", label: "Page Layout…", menu: "Format", group: "layout", enabled: () => !app.session.readOnly, run: (a) => { a.flushPending(); a.openModal("layout.edit"); } },
    { id: "layout.underlineEntrances", label: "Underline Entrances", menu: "Format", group: "layout", enabled: () => !app.session.readOnly, run: (a) => {
      a.flushPending();
      let count = 0;
      // Its own undo step, apart from typing just before or after.
      a.session.undo.stopCapturing();
      a.session.edit(() => { count = underlineEntrances(a.session.doc); });
      a.session.undo.stopCapturing();
      a.toast(count ? `Underlined ${count} ${count === 1 ? "entrance or exit" : "entrances and exits"}.` : "No entrances or exits to underline.", "info");
    } },
  ],
  modals: [
    { id: "template.new", title: "New from Template", width: 620, component: NewTemplateDialog },
    { id: "template.save", title: "Save as Template", width: 420, component: SaveTemplateDialog },
    { id: "layout.edit", title: "Page Layout", width: 880, component: PageLayoutDialog },
  ],
  activate: installRenameEscape,
};
export default feature;
