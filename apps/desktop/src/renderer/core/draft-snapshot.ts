import type { ScreenplayDoc } from "@screenplay/engine";
import * as Y from "yjs";

// Each open document owns its last complete state. A save and a review
// can both capture changes since then without walking the whole script.
interface SavedState { vector: Uint8Array; state: Uint8Array }
const saved = new WeakMap<ScreenplayDoc, SavedState>();

export function rememberOpened(doc: ScreenplayDoc, vector: Uint8Array, state: Uint8Array): void {
  saved.set(doc, { vector, state: new Uint8Array(state) });
}

function snapshot(doc: ScreenplayDoc, previous?: SavedState) {
  // An update includes cuts even when no client's clock has advanced.
  const update = previous ? Y.encodeStateAsUpdate(doc.ydoc, previous.vector) : doc.encodeState();
  return { base: previous?.state, update };
}

/** The script as it was opened, saved or backed up last with nothing missing. */
export const lastComplete = (doc: ScreenplayDoc): Uint8Array | undefined => saved.get(doc)?.state;

export function captureForSave(doc: ScreenplayDoc) {
  // A state vector includes only integrated changes. Until missing changes
  // arrive, save in full and keep the last complete starting point.
  const vector = !doc.isWaiting ? Y.encodeStateVector(doc.ydoc) : undefined;
  const previous = vector && saved.get(doc);
  return {
    snapshot: snapshot(doc, previous),
    remember(state: Uint8Array) {
      // Another save may have finished first.
      if (vector && saved.get(doc) === previous) saved.set(doc, { vector, state });
    },
  };
}

/** Review needs no local recovery data and cannot write to the saved state. */
export function reviewSnapshot(doc: ScreenplayDoc) {
  const { base, update } = snapshot(doc, !doc.isWaiting ? saved.get(doc) : undefined);
  return { base: base?.slice(), update };
}
