import * as Y from "yjs";

/**
 * A co-writer can insert text into hundreds of lines in one update. Yjs splits each
 * original string at its insertion point, shifting every later item in that
 * client's array forward once per split.
 * Prepare the same splits as the array grows, then let Yjs integrate the update
 * normally. Observers still see one transaction and its original origin.
 */
export function applyTextUpdate(body: Y.Text, update: Uint8Array, origin: unknown): void {
  const doc = body.doc!;
  // Skip ordinary edits and whole-document loads. No extra decode on the typing path.
  if (update.length < 4096 || update.length > 512 * 1024 || body.length < 100_000) {
    return Y.applyUpdate(doc, update, origin);
  }
  Y.transact(doc, tx => {
    const cuts = splitPoints(body, update);
    if (cuts) splitStrings(tx, cuts);
    Y.applyUpdate(doc, update, origin);
  }, origin, false);
}

type Points = Map<number, Map<Y.Item | Y.GC, Y.ID[]>>;

function splitStrings(tx: Y.Transaction, cuts: Points): void {
  const { doc } = tx;
  for (const [client, points] of cuts) {
    if (points.size < 128) continue;
    const original = doc.store.clients.get(client)!;
    const parts: typeof original = [];
    // getItemCleanEnd updates the links, Undo flags and transaction's merge list.
    // Give it an array whose last entry is the one it needs to split.
    const store = { ...doc.store, clients: new Map([[client, parts]]) };
    for (const item of original) {
      parts.push(item);
      const positions = points.get(item);
      if (positions) for (const at of positions) Y.getItemCleanEnd(tx, store, at);
    }
    doc.store.clients.set(client, parts);
  }
}

type Edit = { retain?: number; insert?: string; delete?: number; attributes?: Record<string, unknown> };

/** A long rename can split one string several times. Retains and deletes
 * consume the original text in order, so each item's cuts are in clock order.
 * Leave all insertions, deletions and formatting to the ordinary writer. */
export function applyEditDelta(body: Y.Text, delta: Edit[]): void {
  const doc = body.doc!;
  if (delta.length < 256 || body.length < 100_000 || doc.store.pendingDs || doc.store.pendingStructs) {
    return body.applyDelta(delta);
  }
  Y.transact(doc, tx => {
    const cuts: Points = new Map();
    let item = body._start, start = 0, at = 0;
    for (const op of delta) {
      const length = op.retain ?? op.delete;
      if (!length) continue;
      at += length;
      while (item) {
        if (!item.deleted && item.countable) {
          if (start + item.length > at) break;
          start += item.length;
        }
        item = item.right;
      }
      if (!item) break;
      if (at === start || item.redone || !(item.content instanceof Y.ContentString)) continue;
      const offset = at - start;
      if (item.content.str.codePointAt(offset - 1)! > 0xffff) continue;
      const { client, clock } = item.id;
      let points = cuts.get(client);
      if (!points) cuts.set(client, points = new Map());
      let positions = points.get(item);
      if (!positions) points.set(item, positions = []);
      positions.push(Y.createID(client, clock + offset - 1));
    }
    splitStrings(tx, cuts);
    body.applyDelta(delta);
  });
}

/** Only consecutive text insertions from a single writer. Each reference must
 * already exist or come from an earlier insertion in this same update. */
function splitPoints(body: Y.Text, update: Uint8Array): Points | undefined {
  const { store, clientID } = body.doc!;
  if (store.pendingDs || store.pendingStructs) return;
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try { decoded = Y.decodeUpdate(update); } catch { return; }
  const { structs, ds } = decoded;
  if (ds.clients.size || structs.length < 128) return;
  const writer = structs[0]!.id.client;
  if (writer === clientID) return;
  const start = Y.getState(store, writer);
  let next = start;
  const cuts: Points = new Map();
  const known = (id: Y.ID | null): id is Y.ID => !!id && id.clock >= 0 &&
    id.clock < (id.client === writer ? next : Y.getState(store, id.client));
  for (const item of structs) {
    if (!(item instanceof Y.Item) || !(item.content instanceof Y.ContentString) || !item.length ||
      item.id.client !== writer || item.id.clock !== next || !known(item.origin) || !known(item.rightOrigin)) return;
    next += item.length;
    const left = item.origin, right = item.rightOrigin;
    if (left.client !== right.client || left.clock + 1 !== right.clock || left.client === writer && right.clock >= start) continue;
    const target = Y.getItem(store, left);
    if (!(target instanceof Y.Item) || target.parent !== body || target.deleted || target.redone ||
      !(target.content instanceof Y.ContentString)) continue;
    const offset = right.clock - target.id.clock;
    // A split inside a surrogate pair would change the text before integration.
    if (offset >= target.length || target.content.str.codePointAt(offset - 1)! > 0xffff) continue;
    let points = cuts.get(left.client);
    if (!points) cuts.set(left.client, points = new Map());
    points.set(target, [left]);
  }
  return cuts;
}
