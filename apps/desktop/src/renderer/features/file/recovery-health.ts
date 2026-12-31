// How the recovery copy of each open script is doing. The status bar shows a failure, and the title bar's Save button
// says when the last copy was made. Recovery is separate from saving the original document.
import { useSyncExternalStore } from "react";

export interface SavedRecovery {
  state: "saved";
  at: number;
  version: number;
  title: string;
  historyId: string | null;
  bytes: number;
  hash: string;
}
export type RecoveryHealth = { state: "waiting" } | SavedRecovery | { state: "error"; reason: string };

const waiting: RecoveryHealth = { state: "waiting" };
const results = new Map<string, RecoveryHealth>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

export const recoveryHealth = (sessionId: string): RecoveryHealth => results.get(sessionId) ?? waiting;
export function setRecoveryHealth(sessionId: string, value: RecoveryHealth): void { results.set(sessionId, value); changed(); }
export function forgetRecoveryHealth(sessionId: string): void { if (results.delete(sessionId)) changed(); }

const subscribe = (onChange: () => void) => { listeners.add(onChange); return () => { listeners.delete(onChange); }; };
export const useRecoveryHealth = (sessionId: string) => useSyncExternalStore(subscribe, () => recoveryHealth(sessionId));

/** "Backed up on this Mac at 3:04 PM", with the day when it was not today. */
export function backupNote(at: number, now = new Date()): string {
  const made = new Date(at), time = made.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = made.toDateString() === now.toDateString() ? "" : `on ${made.toLocaleDateString(undefined, { month: "short", day: "numeric" })} `;
  return `Backed up on this Mac ${day}at ${time}`;
}

/** Whether the recovery list found at launch waits in this window for an import preview to close. */
export const recoveryOffer = { waiting: false };
