// Which version of the script an exported file came from.
import { HISTORY, type HistoryRecord } from "../../../shared/channels/history.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { encodeNative } from "../../core/fileformat.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import { fileName, type DocumentSession } from "../../core/session.ts";

/**
 * Take the script as it is now, before the save dialog opens and a co-writer can change it. Call the result with the
 * path once the file is written, and Draft History notes the file on that version. Null when automatic history doesn't
 * run for this script: it is off, or the file can't keep the ID its history is filed under.
 */
export function holdExportedVersion(session: DocumentSession): ((path: string) => Promise<void>) | null {
  const documentId = session.historyId;
  if (!isDesktop || session.readOnly || session.format !== "screenplay" || !session.path || !documentId || !app.setting("history.automatic", true)) return null;
  const data = encodeNative(session.doc, session.name, documentId);
  return async (path) => {
    const request: HistoryRecord = { documentId, label: "", named: false, data, exported: fileName(path) };
    await desktop.invoke(HISTORY.record, request).catch((error) =>
      app.toast(`Exported ${fileName(path)}, but Draft History couldn't keep this version: ${errorMessage(error)}`, "error"));
  };
}
