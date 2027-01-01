import { app } from "../../core/app.ts";
import { desktop } from "../../core/platform.ts";
import { activeReady } from "./setup-state.ts";
import { AI_CHANNELS, type AiStatus, type LocalAiSetup, type ProviderId } from "../../../shared/channels/ai.ts";

let shown = false;
const retries = new Map<object, { run: () => void; ready: (status: AiStatus) => boolean }>();
/** Waits that end when the setup sheet closes. */
const clicks = new Set<object>();
/** The trip to Settings for an API key that the writer isn't back from yet. */
let visit: object | null = null;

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
/** Open Ollama again after it stopped, and wait until it answers. */
export async function startLocalAi(): Promise<void> {
  for (let tries = 0; tries < 20; tries++) {
    if ((await desktop.invoke<LocalAiSetup>(AI_CHANNELS.localSetup)).running) return;
    if (!tries) await desktop.invoke(AI_CHANNELS.startOllama);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("AI on this Mac didn't start. Open Ollama from Applications, then try again.");
}
export function retryWhenAiReady(owner: object, run: () => void, ready: (status: AiStatus) => boolean = activeReady): void { retries.set(owner, { run, ready }); }
export function cancelAiRetry(owner: object): void { retries.delete(owner); clicks.delete(owner); }
export function aiSetupReady(): void {
  const waiting = [...retries];
  for (const [owner] of waiting) cancelAiRetry(owner);
  for (const [, wait] of waiting) wait.run();
  if (!waiting.length) app.toast("AI is ready. Try again.", "success");
}
/** Go from the setup sheet to Settings for an API key. What was waiting for setup runs once Settings closes with a provider ready. */
export function setUpInSettings(): void {
  const mine = visit = {};
  app.openModal("workspace.settings", { section: "ai" });
  let closing = false;
  const off = app.subscribe(() => {
    if (app.ui.modal || closing) return;
    closing = true;
    // A dialog opened from Settings goes back there a moment after it closes.
    setTimeout(async () => {
      if (app.ui.modal) { closing = false; return; }
      off();
      // The writer can start something else before the status comes back. That has its own setup to wait for.
      const waiting = [...retries], status = await desktop.invoke<AiStatus>(AI_CHANNELS.status).catch(() => null);
      if (visit === mine) visit = null;
      for (const [owner, wait] of waiting) {
        if (retries.get(owner) !== wait) continue;
        const run = !!status && wait.ready(status);
        if (run || clicks.has(owner)) cancelAiRetry(owner);
        if (run) wait.run();
      }
    });
  });
}

/**
 * For a click that needs AI. Runs `action` when the provider it uses is ready. Otherwise the click only opens the setup
 * sheet, every time, and `action` runs if the writer finishes setup there or in Settings, where the sheet sends them for
 * an API key; closing either without a working provider drops it. `owner` is what last called retryWhenAiReady for the same feature.
 */
export async function withAi(action: () => void, provider: (status: AiStatus) => ProviderId = (status) => status.active.provider, owner?: object): Promise<void> {
  const session = app.session, status = await desktop.invoke<AiStatus>(AI_CHANNELS.status).catch(() => null);
  if (app.session !== session) return;
  // With no answer the action goes ahead, and its own request says what is wrong.
  if (!status || status.providers.some((p) => p.provider === provider(status) && p.ready)) { action(); return; }
  if (app.ui.modal?.id === "ai.setup") return;
  openAiSetup();
  // An older request from the same place would go first and could block this one.
  if (owner) cancelAiRetry(owner);
  const waiting = {};
  clicks.add(waiting);
  retryWhenAiReady(waiting, () => { if (app.session === session) action(); }, (now) => now.providers.some((p) => p.provider === provider(now) && p.ready));
  const off = app.subscribe(() => {
    if (retries.has(waiting) && (app.ui.modal?.id === "ai.setup" || visit)) return;
    off();
    cancelAiRetry(waiting);
  });
}
