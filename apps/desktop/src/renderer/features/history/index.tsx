import { AUTOMATIC_LABEL, HISTORY, type HistoryEntry } from "../../../shared/channels/history.ts";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSetting } from "../../core/hooks.ts";
import { encodeNative } from "../../core/fileformat.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { historyId } from "./identity.ts";
import { HistoryModal } from "./modal.tsx";
import { automaticSnapshotDue } from "./policy.ts";

export { historyId };
export async function snapshot(session: DocumentSession, label: string, named = false): Promise<HistoryEntry> {
  if (!isDesktop) throw new Error("Draft History requires the desktop app.");
  if (session.readOnly) throw new Error("This script is read-only, so versions can't be saved or restored.");
  const documentId = historyId(session, true)!;
  return recordVersion(documentId, label, encodeNative(session.doc, session.name, session.historyId), named);
}
/** Store an already-encoded version under a history ID. */
export function recordVersion(documentId: string, label: string, data: Uint8Array, named = false): Promise<HistoryEntry> {
  return desktop.invoke<HistoryEntry>(HISTORY.record, { documentId, label, named, data });
}
function HistorySettings() {
  const [automatic, setAutomatic] = useSetting("history.automatic", true);
  return <div><label className="check"><input type="checkbox" checked={automatic} onChange={(e) => void setAutomatic(e.target.checked)} /><span>Keep earlier versions of saved Cold Open files<small>Stored on this Mac. Up to 20 versions you name are never cleared to make room.</small></span></label><button className="button" onClick={() => app.openModal("history.browser")}>Show Draft History…</button></div>;
}
const feature: Feature = {
  id: "history", modals: [{ id: "history.browser", title: "Draft History", width: "wide", component: HistoryModal }],
  commands: [{ id: "history.open", label: "Draft History…", menu: "File", group: "save", accelerator: "CmdOrCtrl+Shift+H", run: (a) => { a.flushPending(); a.openModal("history.browser"); } }],
  settings: [{ id: "history", title: "Draft history", order: 18, component: HistorySettings }],
  activate(a) {
    const versions = new WeakMap<DocumentSession, number>(); let busy = false, lastError = "";
    const timer = setInterval(() => {
      const s = a.session;
      if (busy || !isDesktop || !s.path || s.format !== "screenplay" || s.readOnly || !a.setting("history.automatic", true)) return;
      if (!automaticSnapshotDue(versions, s)) return;
      busy = true; const version = s.version;
      void snapshot(s, AUTOMATIC_LABEL).then(() => { versions.set(s, version); lastError = ""; }, (e) => {
        const message = `Draft History: ${errorMessage(e)}`;
        if (message !== lastError) a.toast(message, "error"); lastError = message;
      }).finally(() => { busy = false; });
    }, 60_000);
    return () => clearInterval(timer);
  },
};
export default feature;
