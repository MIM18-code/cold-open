// The one voice download of this window, started from Table Read or from Settings and shown in both. It lives outside
// them, so closing either neither stops nor hides it.
import { useEffect, useSyncExternalStore } from "react";

import { TABLE_READ, type ModelProgress } from "../../../shared/channels/table-read.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";

export interface VoiceDownload { packId: string; busy: boolean; failed: boolean; message: string; progress: ModelProgress | null }

const IDLE: VoiceDownload = { packId: "", busy: false, failed: false, message: "", progress: null };
const ENDED = "table-read.download";
let state = IDLE, showing = 0;
const listeners = new Set<() => void>();
const set = (next: VoiceDownload) => { state = next; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const voiceDownload = (): VoiceDownload => state;
export const useVoiceDownload = (): VoiceDownload => useSyncExternalStore(subscribe, voiceDownload);
/** For a place that has the download on screen. When it ends with no such place open, a message says so. */
export function useShowsVoiceDownload(here: boolean): void {
  useEffect(() => {
    if (!here) return;
    showing++;
    return () => { showing--; };
  }, [here]);
}
export const openVoiceSettings = (): void => app.openModal("workspace.settings", { section: "localFeatures" });

/** True once the pack is installed; a pause or a failure stays in the state to be shown beside the pack. */
export async function downloadVoice(packId: string, allowLowMemory: boolean): Promise<boolean> {
  if (state.busy) return false;
  set({ ...IDLE, packId, busy: true });
  const off = desktop.on("table-read:model-progress", (value) => {
    const progress = value as ModelProgress;
    if (state.busy && progress.packId === packId) set({ ...state, progress });
  });
  try {
    await desktop.invoke(TABLE_READ.install, packId, true, allowLowMemory);
    const seen = showing > 0;
    set(IDLE);
    if (!seen) app.toast("Voice downloaded.", "success", ENDED);
    return true;
  } catch (error) {
    const message = errorMessage(error);
    const paused = /^Download cancelled\.?$/i.test(message);
    const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
    set({ ...IDLE, packId, failed: !paused, message: paused ? "Download paused. Resume keeps what's already downloaded."
      : /disk space|verif|again/i.test(message) ? sentence : `${sentence} Resume keeps what's already downloaded.` });
    if (!paused && !showing) app.toast(`Voice download stopped. ${sentence}`, "error", ENDED, { label: "Show", run: openVoiceSettings });
    return false;
  } finally { off(); }
}
export const cancelVoiceDownload = (): Promise<unknown> => desktop.invoke(TABLE_READ.cancel);
/** Stop loading, speaking or exporting. The download shares the channel, and `true` lets it go on. */
export const cancelSpeech = (): Promise<unknown> => desktop.invoke(TABLE_READ.cancel, true);
/** The pack was removed, so what its last download said no longer holds. */
export const forgetVoiceDownload = (packId: string): void => { if (!state.busy && state.packId === packId) set(IDLE); };
