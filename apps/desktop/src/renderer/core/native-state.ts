import * as Y from "yjs";
import { sealOfflineEdits, type pendingOfflineEdits } from "./offline-edits.ts";

export interface CapturedDraft {
  base?: Uint8Array;
  update: Uint8Array;
  edits: ReturnType<typeof pendingOfflineEdits>;
}

// Local Undo keeps replaced text, including rejected wording. A fresh replica drops those
// payloads but keeps the IDs and deletion history needed to merge with other writers.
export function compactState(update: Uint8Array, change?: (copy: Y.Doc) => void): Uint8Array {
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, update);
    change?.(copy);
    return Y.encodeStateAsUpdate(copy);
  } finally { copy.destroy(); }
}

export function packDraft({ base, update, edits }: CapturedDraft) {
  const state = base ? compactState(base, copy => Y.applyUpdate(copy, update)) : compactState(update);
  return { state, localEdits: sealOfflineEdits(edits, state) };
}
