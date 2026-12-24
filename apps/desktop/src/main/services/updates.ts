// Tells the writer when a newer Cold Open is out. It never downloads or installs anything.
import { app, dialog, shell } from "electron";
import { existsSync } from "node:fs";

import { HOMEBREW_UPGRADE, UPDATES } from "../../shared/channels/updates.ts";
import type { ServiceContext } from "../context.ts";
import { UpdateChecker } from "../updates/checker.ts";

/** The releases here are for the Mac, so other platforms have nothing to check. */
export const CAN_CHECK_FOR_UPDATES = process.platform === "darwin";

const AFTER_LAUNCH = 20_000;
const HOUR = 60 * 60 * 1000;
const CASKROOMS = ["/opt/homebrew/Caskroom/cold-open", "/usr/local/Caskroom/cold-open"];

let checker: UpdateChecker | undefined;

export function register(ctx: ServiceContext): void {
  // Tests never reach the network, even through a button. They answer updates:check themselves.
  const e2e = !!process.env.SCREENPLAY_E2E;
  const updates = checker = new UpdateChecker({
    current: app.getVersion(),
    settings: ctx.settings,
    request: e2e ? () => Promise.reject(new Error("No update checks in tests.")) : fetch,
    homebrew: () => CASKROOMS.some((path) => existsSync(path)),
    changed: (notice) => ctx.broadcast(UPDATES.changed, notice),
  });
  ctx.handle(UPDATES.state, () => updates.state());
  ctx.handle(UPDATES.check, () => updates.check());
  ctx.handle(UPDATES.skip, (_event, version: unknown) => updates.skip(version));
  ctx.handle(UPDATES.openDownload, () => shell.openExternal(updates.downloadUrl()));
  if (!CAN_CHECK_FOR_UPDATES || !app.isPackaged || e2e) return;
  ctx.onFirstWindow(() => {
    setTimeout(() => void updates.checkIfDue(), AFTER_LAUNCH).unref();
    // For an app left open for days. checkIfDue keeps it to once a day.
    setInterval(() => void updates.checkIfDue(), HOUR).unref();
  });
}

/** Check for Updates… when no document window is there to show the answer. */
export async function checkForUpdatesWithoutWindow(): Promise<void> {
  if (!checker) return;
  const result = await checker.check();
  if (result.status !== "available") {
    await dialog.showMessageBox(result.status === "current"
      ? { type: "info", message: "You’re up to date.", detail: `Cold Open ${result.current} is the newest version.`, buttons: ["OK"] }
      : { type: "warning", message: "Couldn’t check for updates.", detail: "Check your internet connection and try again.", buttons: ["OK"] });
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "info", message: `Cold Open ${result.update.label} is available.`,
    detail: `You have ${result.current}.${result.update.homebrew ? `\n\nTo update with Homebrew, run:\n${HOMEBREW_UPGRADE}` : ""}`,
    buttons: ["Download", "Later"], defaultId: 0, cancelId: 1,
  });
  if (response === 0) await shell.openExternal(checker.downloadUrl());
}
