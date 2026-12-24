// The save sheet for a file made from the open script. A sheet can stay up for minutes, and a script can take that long
// to open, so what the writer chose to save may not be what this window holds when the answer comes.
import { CHANNELS, type FileFilter } from "../../shared/api.ts";
import { app, type App } from "./app.ts";
import { desktop } from "./platform.ts";
import { fileName, type DocumentSession } from "./session.ts";

/** A window that is still opening a file holds a blank page meanwhile, which must never be written anywhere. */
export function assertOpened(session: DocumentSession): void {
  if (session.opening) throw new Error(`${fileName(session.opening)} is still opening. Try again once it's open.`);
}

/** Call after a sheet or a question: Revert, Reload or an Open can have put another document in the window meanwhile. */
export function assertStillOpen(session: DocumentSession, action: "save" | "export", target: App = app): void {
  if (target.session === session) return;
  const [done, again] = action === "save" ? ["saved", "Save"] : ["exported", "Export"];
  throw new Error(`This window loaded another version or script while you were deciding. Nothing was ${done}. ${again} again.`);
}

/** Ask where to write. Null when the writer cancels. */
export async function chooseDestination(
  session: DocumentSession, options: { title: string; defaultPath: string; filters: FileFilter[] }, action: "save" | "export" = "export", target: App = app,
): Promise<string | null> {
  assertOpened(session);
  const path = await desktop.invoke<string | null>(CHANNELS.saveDialog, options);
  if (path) assertStillOpen(session, action, target);
  return path;
}
