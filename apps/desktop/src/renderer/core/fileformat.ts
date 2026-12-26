// The app's own file format (.screenplay): an 8-byte magic, a 4-byte header length, a JSON header, then the
// Yjs document state. The state carries the whole collaborative document, so co-writing and sync history
// survive saving and reopening. The header is this Mac's own: nothing in it is synced to co-writers.
import { ScreenplayDoc, SCHEMA_VERSION } from "@screenplay/engine";
import { toBase64 } from "lib0/buffer";
import * as Y from "yjs";

import { compactState, packDraft, type CapturedDraft } from "./native-state.ts";
import { pendingOfflineEdits, restoreOfflineEdits, sealOfflineEdits } from "./offline-edits.ts";
import { packInWorker } from "./save-worker.ts";
import { HISTORY_ID_KEY, validHistoryId } from "./session.ts";

const MAGIC = new TextEncoder().encode("SCRNPLY1");

// Each launch uses a fresh Yjs client ID. Remember the old ones on this Mac only, so the Mac
// where offline typing started can still take it along with an incoming scene move after a restart.
const WRITERS = "screenplay.localWriters";
function localWriters(doc: ScreenplayDoc, saving: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    const { store, clientID } = doc.ydoc, clock = Y.getState(store, clientID);
    const entries: unknown = JSON.parse(localStorage.getItem(WRITERS) ?? "[]");
    const writers = new Map<number, number>();
    if (Array.isArray(entries)) for (const pair of entries) {
      if (Array.isArray(pair) && pair.length === 2 && pair.every(Number.isSafeInteger)) writers.set(pair[0], pair[1]);
    }
    if (saving) {
      if (!clock || writers.get(clientID) === clock) return;
      writers.delete(clientID);
      writers.set(clientID, clock);
      localStorage.setItem(WRITERS, JSON.stringify([...writers].slice(-1024)));
    } else {
      for (const [id, end] of writers) if (store.clients.has(id)) doc.previousWrites.set(id, Math.min(end, Y.getState(store, id)));
    }
  } catch { /* Local storage can be unavailable. The file itself still opens and saves. */ }
}

export interface FileHeader {
  localEdits?: string;
  format: 1;
  schema: number;
  title?: string;
  /**
   * The ID the saving window used for this script's Draft History, or null when it had none. Kept here and not
   * only in the document's metadata, which a co-writer or a sync folder log can change: the window that opens the
   * file takes its ID from the header. Absent in files saved before this field existed.
   */
  historyId?: string | null;
  savedAt: string;
  app: string;
}

/**
 * `historyId` is the ID the saving window uses for this script's local history (DocumentSession.historyId), or
 * null when it has none yet. It goes in the header and the document is written as it is: putting the ID back into
 * the document's metadata on save would add a change to the file that every other window on the script then
 * merges, so two windows with their own IDs would overwrite the shared value, and grow the document, on each save.
 */
export function encodeNative(doc: ScreenplayDoc, title?: string, historyId?: string | null): Uint8Array {
  return nativeBytes(packDraft(capture(doc)), title, historyId);
}

function capture(doc: ScreenplayDoc): CapturedDraft {
  localWriters(doc, true);
  return { update: doc.encodeState(), edits: pendingOfflineEdits(doc, Y.getState(doc.ydoc.store, doc.ydoc.clientID)) };
}

/** Capture before yielding, including the local edits that belong to this exact document version. */
export async function encodeForSave(doc: ScreenplayDoc, title?: string, historyId?: string | null): Promise<Uint8Array> {
  const draft = capture(doc);
  let packed: ReturnType<typeof packDraft>;
  if (typeof Worker === "undefined") packed = packDraft(draft);
  else {
    try {
      packed = await packInWorker(draft);
    } catch {
      // An unavailable worker must not prevent saving or include edits made since Save was pressed.
      packed = packDraft(draft);
    }
  }
  return nativeBytes(packed, title, historyId);
}

function nativeBytes({ state, localEdits }: ReturnType<typeof packDraft>, title?: string, historyId?: string | null) {
  const json = headerBytes(localEdits, title, historyId);
  const out = new Uint8Array(MAGIC.length + 4 + json.length + state.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(MAGIC.length, json.length, false);
  out.set(json, MAGIC.length + 4);
  out.set(state, MAGIC.length + 4 + json.length);
  return out;
}

/** Measure a proposed change on the compacted copy, without touching the live document, Undo or co-writers. */
export function sizeWithMetadata(doc: ScreenplayDoc, key: string, value: string, title?: string, historyId?: string | null) {
  let clock = 0;
  const state = compactState(doc.encodeState(), copy => {
    // This replica never syncs. Measure the next operation by the same writer as the real edit.
    copy.clientID = doc.ydoc.clientID;
    const meta = copy.getMap("meta");
    meta.set(key, value);
    // A first native save also gives the script a history ID, unless a co-writer already did.
    if (historyId === null) {
      historyId = crypto.randomUUID();
      if (!validHistoryId(meta.get(HISTORY_ID_KEY))) meta.set(HISTORY_ID_KEY, historyId);
    }
    clock = Y.getState(copy.store, doc.ydoc.clientID);
  });
  const localEdits = sealOfflineEdits(pendingOfflineEdits(doc, clock), state);
  const json = headerBytes(localEdits, title, historyId);
  return MAGIC.length + 4 + json.length + state.byteLength;
}

function headerBytes(localEdits?: Uint8Array, title?: string, historyId?: string | null) {
  const header: FileHeader = {
    format: 1, schema: SCHEMA_VERSION, savedAt: new Date().toISOString(), app: "screenplay-desktop 0.1",
    ...(localEdits ? { localEdits: toBase64(localEdits) } : {}), ...(title ? { title } : {}), ...(historyId !== undefined ? { historyId } : {}),
  };
  return new TextEncoder().encode(JSON.stringify(header));
}

export function isNative(data: Uint8Array): boolean {
  return data.length >= MAGIC.length + 4 && MAGIC.every((byte, i) => data[i] === byte);
}

/** The saved title and date are useful even when we don't need to open a second copy of the document. */
export function nativeContents(data: Uint8Array): { header: FileHeader; state: Uint8Array } {
  if (!isNative(data)) throw new Error("This is not a screenplay file.");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const length = view.getUint32(MAGIC.length, false);
  const headerEnd = MAGIC.length + 4 + length;
  if (headerEnd > data.length) throw new Error("This file is damaged and can't be opened.");
  const header = JSON.parse(new TextDecoder().decode(data.subarray(MAGIC.length + 4, headerEnd))) as FileHeader;
  if (header.schema > SCHEMA_VERSION) throw new Error("This file was saved by a newer version of Cold Open. Update Cold Open to open it.");
  return { header, state: data.subarray(headerEnd) };
}

/**
 * `historyId` is the Draft History ID a window opening this file starts with: the header's, or for a file saved
 * before the header carried one, the ID in the document's metadata (so existing histories stay reachable).
 */
export function decodeNative(data: Uint8Array): { header: FileHeader; doc: ScreenplayDoc; historyId: string | null } {
  const { header, state } = nativeContents(data);
  const doc = ScreenplayDoc.fromUpdate(state);
  localWriters(doc, false);
  restoreOfflineEdits(doc, header.localEdits, state);
  const historyId = validHistoryId(Object.hasOwn(header, "historyId") ? header.historyId : doc.meta.get(HISTORY_ID_KEY));
  return { header, doc, historyId };
}

/** How a .screenplay file on disk relates to an open document. */
export type DiskMerge = "contained" | "merged" | "unrelated";

/**
 * Bring in a .screenplay file that was saved over the one this document came from: by another Mac syncing through
 * the same folder, or by another window. If the two share Yjs history, the disk state merges into the document with
 * nothing lost and the result says whether it brought anything new. A file with no history in common (a different
 * script saved at the same path) is left alone, since merging it would duplicate the script.
 */
export function mergeNativeFromDisk(doc: ScreenplayDoc, data: Uint8Array, origin: unknown): DiskMerge {
  if (!isNative(data)) return "unrelated";
  const { doc: disk } = decodeNative(data);
  try {
    if (!historyInCommon(doc, disk)) return "unrelated";
    let changed = false;
    const onUpdate = () => { changed = true; };
    doc.ydoc.on("update", onUpdate);
    try {
      Y.applyUpdate(doc.ydoc, Y.encodeStateAsUpdate(disk.ydoc, Y.encodeStateVector(doc.ydoc)), origin);
    } finally {
      doc.ydoc.off("update", onUpdate);
    }
    return changed ? "merged" : "contained";
  } finally {
    disk.ydoc.destroy();
  }
}

/** Whether a .screenplay file's state descends from the same document as `doc`, so merging it cannot duplicate it. */
export function sharesHistory(doc: ScreenplayDoc, data: Uint8Array): boolean {
  if (!isNative(data)) return false;
  const { doc: disk } = decodeNative(data);
  try {
    return historyInCommon(doc, disk);
  } finally {
    disk.ydoc.destroy();
  }
}

// Every window that ever edited a document leaves its Yjs client ID in the state, and reopening keeps them, so two
// copies of one script share at least the first one. Independent scripts get independent random IDs.
function historyInCommon(doc: ScreenplayDoc, other: ScreenplayDoc): boolean {
  const theirs = Y.decodeStateVector(Y.encodeStateVector(other.ydoc));
  const ours = Y.decodeStateVector(Y.encodeStateVector(doc.ydoc));
  return [...theirs.keys()].some((client) => ours.has(client));
}
