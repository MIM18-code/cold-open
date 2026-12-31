// What to do while Yjs holds back part of an update because an edit it builds on is not here yet. The relay, its
// clients and folder sync all pass changes on, so they share this. docs/sync-protocol.md has the rules.
import { writeVarUint } from "lib0/encoding";
import * as Y from "yjs";

type Ranges = ReturnType<typeof Y.createDeleteSet>;
type Decoded = ReturnType<typeof Y.decodeUpdate>;

/** Whether part of an update is held back until what it builds on arrives. */
export const isWaiting = ({ store }: Y.Doc): boolean => !!(store.pendingStructs || store.pendingDs);

/** Whether a document already has everything in an update. Cheap: it never measures the document. */
export function hasAll({ store }: Y.Doc, update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  if (structs.some((struct) => !(struct instanceof Y.Skip) && struct.id.clock + struct.length > Y.getState(store, struct.id.client))) return false;
  for (const [client, ranges] of ds.clients) for (const { clock, len } of ranges) {
    if (clock + len > Y.getState(store, client)) return false;
    const known = store.clients.get(client)!;
    for (let i = Y.findIndexSS(known, clock); i < known.length && known[i]!.id.clock < clock + len; i++) if (!known[i]!.deleted) return false;
  }
  return true;
}

function joined(...sets: Ranges[]): Ranges { return Y.mergeDeleteSets(sets); }

/** The parts of a range that are not in a set, whose ranges are sorted. */
function outside(set: Ranges, client: number, from: number, to: number): [from: number, to: number][] {
  const parts: [number, number][] = [], ranges = set.clients.get(client) ?? [];
  let next = 0;
  for (let end = ranges.length; next < end;) {
    const middle = (next + end) >> 1, { clock, len } = ranges[middle]!;
    if (clock + len <= from) next = middle + 1; else end = middle;
  }
  for (; next < ranges.length && ranges[next]!.clock < to; next++) {
    const { clock, len } = ranges[next]!;
    if (from < clock) parts.push([from, clock]);
    from = clock + len;
  }
  if (from < to) parts.push([from, to]);
  return parts;
}

type Struct = Decoded["structs"][number];
/** Shorten a decoded struct and return the rest of it, as Yjs splits its own. */
function cut(struct: Struct, length: number): Struct {
  const { id: { client, clock } } = struct, id = Y.createID(client, clock + length), rest = struct.length - length;
  struct.length = length;
  return struct instanceof Y.Item ? new Y.Item(id, null, Y.createID(client, id.clock - 1), null, struct.rightOrigin, null, null, struct.content.splice(length)) : new Y.GC(id, rest);
}

/** What the other side has of the content that is held back here: text by its IDs, and which text is deleted. */
class Known {
  private texts = Y.createDeleteSet();
  private deletions = Y.createDeleteSet();

  get isEmpty(): boolean { return !this.texts.clients.size && !this.deletions.clients.size; }
  clear(): void { this.texts = Y.createDeleteSet(); this.deletions = Y.createDeleteSet(); }

  add({ structs, ds }: Decoded): void {
    const texts = Y.createDeleteSet();
    for (const { id: { client, clock }, length: len, constructor } of structs) if (constructor !== Y.Skip) {
      const list = texts.clients.get(client);
      if (list) list.push({ clock, len } as never); else texts.clients.set(client, [{ clock, len } as never]);
    }
    this.texts = joined(this.texts, texts);
    this.deletions = joined(this.deletions, ds);
  }

  /** An update without what is known, or undefined if that is all of it. */
  without({ structs, ds }: Decoded): Uint8Array | undefined {
    const encoder = new Y.UpdateEncoderV1(), { restEncoder } = encoder, clients = new Map<number, Struct[]>();
    for (let struct of structs) if (struct.constructor !== Y.Skip) {
      // Yjs joins one writer's text into one item, so what is new can be just a part of it.
      const { client, clock } = struct.id;
      for (const [from, to] of outside(this.texts, client, clock, clock + struct.length)) {
        if (from > struct.id.clock) struct = cut(struct, from - struct.id.clock);
        const part = struct, list = clients.get(client);
        if (to < from + struct.length) struct = cut(struct, to - from);
        if (list) list.push(part); else clients.set(client, [part]);
      }
    }
    const deletions = [...ds.clients].flatMap(([client, list]) => {
      const parts = list.flatMap(({ clock, len }) => outside(this.deletions, client, clock, clock + len));
      return parts.length ? [{ client, parts }] : [];
    });
    if (!clients.size && !deletions.length) return undefined;
    writeVarUint(restEncoder, clients.size);
    for (const [client, list] of [...clients].sort(([a], [b]) => b - a)) {
      const start = list[0]!.id.clock, pieces: Struct[] = [];
      let at = start;
      for (const struct of list) {
        if (struct.id.clock > at) pieces.push(new Y.Skip(Y.createID(client, at), struct.id.clock - at));
        pieces.push(struct);
        at = struct.id.clock + struct.length;
      }
      writeVarUint(restEncoder, pieces.length);
      encoder.writeClient(client);
      writeVarUint(restEncoder, start);
      for (const struct of pieces) struct.write(encoder, 0);
    }
    writeVarUint(restEncoder, deletions.length);
    for (const { client, parts } of deletions) {
      encoder.resetDsCurVal();
      writeVarUint(restEncoder, client);
      writeVarUint(restEncoder, parts.length);
      for (const [from, to] of parts) {
        encoder.writeDsClock(from);
        encoder.writeDsLen(to - from);
      }
    }
    return encoder.toUint8Array();
  }
}

/**
 * Pass on what changes in a document, each part once. When an update builds on an edit that is not here, Yjs deletes
 * what it replaces and reports only that, and reports the rest when the edit comes. Passed on like that, the deletions
 * would look like the whole change, and an app would repair a line whose new type is about to come. So the part held
 * back goes out as it arrives, waits on the other side too, and is left out later. It goes in one update with those
 * deletions: another side can have the missing edit, and would see moved text twice between the two.
 *
 * What is held back when this starts must have reached the other side with the whole document, as in the handshake.
 * `isTheirs` says that a change came from there. Returns a function that stops it.
 */
export function passOn(doc: Y.Doc, send: (update: Uint8Array, transaction: Y.Transaction) => void, isTheirs: (origin: unknown) => boolean = () => false): () => void {
  const known = new Known(), { store } = doc;
  let texts: Uint8Array | undefined, deletions: Uint8Array | undefined, held: Uint8Array | undefined;
  /** Take in what is held back now and was not before. Returns what the other side needs of it. */
  const newlyHeld = (isKnown: boolean): Uint8Array | undefined => {
    const pending = [store.pendingStructs?.update, store.pendingDs ?? undefined];
    const fresh = pending.filter((update, i) => update && update !== [texts, deletions][i]) as Uint8Array[];
    [texts, deletions] = pending;
    if (!fresh.length) return undefined;
    // Writing an update out cuts its items up, so what is known is read from another copy.
    const update = fresh.length > 1 ? Y.mergeUpdatesV2(fresh) : fresh[0]!, rest = isKnown ? undefined : known.without(Y.decodeUpdateV2(update));
    if (rest || isKnown) known.add(Y.decodeUpdateV2(update));
    return rest;
  };
  const onTransaction = (transaction: Y.Transaction) => {
    held = newlyHeld(isTheirs(transaction.origin));
    const { deleteSet, beforeState, afterState } = transaction;
    // Yjs reports an update after this only if it applied something.
    if (!held || deleteSet.clients.size || [...afterState].some(([client, clock]) => beforeState.get(client) !== clock)) return;
    send(held, transaction);
    held = undefined;
  };
  const onUpdate = (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (!isTheirs(origin)) {
      const parts = [known.isEmpty ? update : known.without(Y.decodeUpdate(update)), held].filter((part) => !!part);
      if (parts.length) send(parts.length > 1 ? Y.mergeUpdates(parts) : parts[0]!, transaction);
    }
    held = undefined;
    if (!isWaiting(doc)) known.clear();
  };
  newlyHeld(true);
  doc.on("afterTransaction", onTransaction);
  doc.on("update", onUpdate);
  return () => {
    doc.off("afterTransaction", onTransaction);
    doc.off("update", onUpdate);
  };
}

/**
 * Notice a missing edit that doesn't come by itself: ask for it after a fifth of `wait` milliseconds, and tell once the
 * rest has passed without it. Tells again when it is there after all, and until then keeps asking, each time after six times
 * `wait`. Returns a function that stops it.
 */
export function watchMissing(doc: Y.Doc, wait: number, tell: (isMissing: boolean) => void, ask: () => void = () => undefined): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, isTold = false;
  const settle = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!isTold) return;
    isTold = false;
    tell(false);
  };
  // The timer is set first: what is called can bring the edit, or stop this.
  const askAgain = () => {
    timer = setTimeout(askAgain, wait * 6);
    ask();
  };
  const check = () => {
    if (!isWaiting(doc)) return settle();
    timer ??= setTimeout(() => {
      timer = setTimeout(() => {
        timer = setTimeout(askAgain, wait * 6);
        isTold = true;
        tell(true);
      }, wait * 0.8);
      ask();
    }, wait * 0.2);
  };
  doc.on("afterAllTransactions", check);
  check();
  return () => {
    doc.off("afterAllTransactions", check);
    settle();
  };
}
