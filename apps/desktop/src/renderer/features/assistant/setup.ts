import { app } from "../../core/app.ts";
import { desktop } from "../../core/platform.ts";
import { AI_CHANNELS, type AiStatus, type ProviderId } from "../../../shared/channels/ai.ts";

let shown = false;
const retries = new Map<object, () => void>();

export function openAiSetup(): void {
  openAiSetupFor();
}
export function openAiSetupFor(purpose?: string): void {
  shown = true;
  void desktop.invoke(AI_CHANNELS.offerSetup).catch(() => undefined);
  openOverSettings("ai.setup", purpose);
}
let returning = false;
/** Open a dialog. One opened from Settings goes back there once it, and any dialog it led to, has closed. */
export function openOverSettings(id: string, props?: unknown): void {
  const from = app.ui.modal?.id === "workspace.settings";
  app.openModal(id, props);
  if (!from || returning) return;
  returning = true;
  const off = app.subscribe(() => {
    if (app.ui.modal && app.ui.modal.id !== "workspace.settings") return;
    off();
    returning = false;
    // After whatever else was waiting for the dialog to close.
    if (!app.ui.modal) queueMicrotask(() => { if (!app.ui.modal) app.openModal("workspace.settings", { section: "ai" }); });
  });
}
export function offerAiSetup(): void {
  if (shown) return;
  shown = true;
  // Main owns the session gate because each document has its own renderer.
  void desktop.invoke<boolean>(AI_CHANNELS.offerSetup).then((offer) => { if (offer && app.ui.modal?.id !== "ai.setup") app.openModal("ai.setup"); }, () => undefined);
}
export function retryWhenAiReady(owner: object, retry: () => void): void { retries.set(owner, retry); }
export function cancelAiRetry(owner: object): void { retries.delete(owner); }
export function aiSetupReady(): void {
  const waiting = [...retries.values()];
  retries.clear();
  for (const retry of waiting) retry();
  if (!waiting.length) app.toast("AI is ready. Try again.", "success");
}

/**
 * For a click that needs AI. Runs `action` when the provider it uses is ready. Otherwise the click only opens the setup
 * sheet, every time, and `action` runs if the writer finishes setup there; closing the sheet drops it.
 */
export async function withAi(action: () => void, provider: (status: AiStatus) => ProviderId = (status) => status.active.provider): Promise<void> {
  const session = app.session, status = await desktop.invoke<AiStatus>(AI_CHANNELS.status).catch(() => null);
  if (app.session !== session) return;
  // With no answer the action goes ahead, and its own request says what is wrong.
  if (!status || status.providers.some((p) => p.provider === provider(status) && p.ready)) { action(); return; }
  if (app.ui.modal?.id === "ai.setup") return;
  openAiSetup();
  const waiting = {};
  retryWhenAiReady(waiting, () => { if (app.session === session) action(); });
  const off = app.subscribe(() => {
    if (app.ui.modal?.id === "ai.setup") return;
    off();
    cancelAiRetry(waiting);
  });
}
