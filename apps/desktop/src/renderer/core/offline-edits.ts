// A co-writer can move words while this Mac is offline. Only this Mac should repeat its own
// cuts or formatting on the incoming copy. Keep each draft's record with its exact saved state.
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { managedNonce, randomBytes } from "@noble/ciphers/utils.js";
import { isElementType, MARKS, type MoveSpan, type ScreenplayDoc } from "@screenplay/engine";
import { fromBase64, toBase64 } from "lib0/buffer";
import * as Y from "yjs";

const seal = managedNonce(xchacha20poly1305);
const KEY_PREFIX = "screenplay.offlineEdits.key.";

// Usually there is one key. If two windows make their very first save at once, each writes
// to a distinct slot so neither can invalidate the other window's file. Shared files carry no key ID.
function* profileKeys(): Generator<Uint8Array> {
  for (let i = 0; i < localStorage.length; i++) {
    const name = localStorage.key(i);
    if (!name?.startsWith(KEY_PREFIX)) continue;
    try {
      const key = fromBase64(localStorage.getItem(name) ?? "");
      if (key.length === 32) yield key;
    } catch { /* Ignore a damaged slot. */ }
  }
}

function savingKey(): Uint8Array {
  for (const key of profileKeys()) return key;
  const key = randomBytes(32);
  localStorage.setItem(KEY_PREFIX + crypto.randomUUID(), toBase64(key));
  return key;
}

const isStyle = (key: string, value: unknown) => key === "type" ? isElementType(value)
  : MARKS.some(mark => mark === key) && (value === true || value === null);

type Mark = { chars: MoveSpan[]; key: string; value: unknown; writer: number; clock: number };
interface Edits { writers: [number, number][]; cuts: MoveSpan[]; carried: MoveSpan[]; marks: Mark[] }

function rangesOf(set: ReturnType<typeof Y.createDeleteSet>): MoveSpan[] {
  const spans: MoveSpan[] = [];
  for (const [client, ranges] of set.clients) for (const { clock, len } of ranges) spans.push([client, clock, len]);
  return spans;
}

// Take these at the same instant as the Yjs update. More edits may arrive during compaction.
export function pendingOfflineEdits(doc: ScreenplayDoc, clock: number) {
  try {
    if (typeof localStorage === "undefined") return;
    const writers = new Map(doc.previousWrites);
    const { clientID } = doc.ydoc;
    if (clock) writers.set(clientID, clock);
    const cuts = rangesOf(doc.localCuts), carried = rangesOf(doc.carriedCuts);
    // No words, comments, FDX extras or Undo contents.
    const marks = doc.localMarks.flatMap(({ key, value, writer = clientID, clock, chars }) =>
      isStyle(key, value) && chars.length ? [{ key, value, writer, clock, chars }] : []);
    if (!writers.size && !cuts.length && !carried.length && !marks.length) return;
    const data: Edits = { writers: [...writers], cuts, carried, marks };
    return { key: savingKey(), bytes: new TextEncoder().encode(JSON.stringify(data)) };
  } catch { return; } // Storage limits never prevent a normal Save.
}

export function sealOfflineEdits(edits: ReturnType<typeof pendingOfflineEdits>, state: Uint8Array): Uint8Array | undefined {
  if (edits) return seal(edits.key, state).encrypt(edits.bytes);
}

function readEdits(record: string, state: Uint8Array): Edits | undefined {
  const bytes = fromBase64(record);
  for (const key of profileKeys()) {
    try {
      const data = seal(key, state).decrypt(bytes);
      return JSON.parse(new TextDecoder().decode(data));
    } catch { /* A different profile, another draft or damaged data. */ }
  }
  return;
}

export function restoreOfflineEdits(doc: ScreenplayDoc, record: unknown, state: Uint8Array): void {
  if (typeof record !== "string" || !record) return;
  try {
    const edits = readEdits(record, state);
    if (!edits) return;
    const { writers, cuts, carried, marks } = edits;
    const store = doc.ydoc.store;
    const present = (span: MoveSpan) => Array.isArray(span) && span.length === 3 && span.every(Number.isSafeInteger)
      && span[0] >= 0 && span[1] >= 0 && span[2] > 0 && span[1] + span[2] <= Y.getState(store, span[0]);
    const deleted = Y.createDeleteSetFromStructStore(store);
    const readCuts = (spans: MoveSpan[]) => {
      const local = Y.createDeleteSet();
      // Both sets have sorted ranges per writer. Scan each once, even after thousands of cuts.
      const positions = new Map<number, number>();
      for (const span of spans) {
        if (!present(span)) return;
        const [client, clock, len] = span;
        const ranges = local.clients.get(client), last = ranges?.at(-1);
        if (last && last.clock + last.len > clock) return;
        const removed = deleted.clients.get(client);
        if (!removed) return;
        let i = positions.get(client) ?? 0;
        while (i + 1 < removed.length && removed[i + 1]!.clock <= clock) i++;
        const d = removed[i];
        if (!d || d.clock > clock || d.clock + d.len < clock + len) return;
        positions.set(client, i);
        if (ranges) ranges.push({ clock, len });
        else local.clients.set(client, [{ clock, len }]);
      }
      return local;
    };
    const local = readCuts(cuts), repeated = readCuts(carried);
    if (!local || !repeated) return;
    for (const [writer, end] of writers) {
      if (end > (doc.previousWrites.get(writer) ?? 0) && end <= Y.getState(store, writer)) doc.previousWrites.set(writer, end);
    }
    const valid = marks.filter(({ chars, writer, clock, key, value }) => Array.isArray(chars) && chars.every(present)
      && isStyle(key, value) && Number.isSafeInteger(writer) && Number.isSafeInteger(clock) && clock > 0
      // Removing a style can delete a marker without allocating an item. Its clock names the
      // next item the writer would make, one beyond the saved state in that case.
      && clock <= (doc.previousWrites.get(writer) ?? 0) + 1);
    doc.localCuts = local;
    doc.carriedCuts = repeated;
    for (const mark of valid) doc.localMarks.push({ ...mark, was: undefined });
  } catch { /* Missing or malformed recovery data must not keep a file from opening. */ }
}
