import { NATIVE_DRAFT_BYTES } from "../draft-limits.ts";

export const HISTORY = { list: "history:list", record: "history:record", read: "history:read", remove: "history:remove" } as const;
/** A file made from a version: its name and when. */
export interface HistoryExport { name: string; at: string; }
export interface HistoryEntry { id: string; label: string; at: string; bytes: number; hash: string; named: boolean; /** Newest first. */ exports?: HistoryExport[]; }
export interface HistoryRecord { documentId: string; label: string; named: boolean; data: Uint8Array; /** The file this version was just exported to. */ exported?: string; }
/** `exported` versions are kept ahead of automatic ones when history is full; each remembers `exports` file names. */
export const HISTORY_LIMITS = { entries: 64, named: 20, exported: 10, exports: 5, snapshotBytes: NATIVE_DRAFT_BYTES, documentBytes: 128 * 1024 * 1024 } as const;
export const AUTOMATIC_LABEL = "Automatic snapshot";
