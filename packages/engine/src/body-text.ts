import * as Y from "yjs";

/**
 * How the script writes into its Y.Text.
 *
 * Formatting in a Y.Text is a row of markers. Each sets one key from there on, until the next marker of that key. Yjs
 * shares them between writers: it leaves a marker out where the value is already current, lets a co-writer's marker end
 * a range, and deletes those that look redundant in this copy. When the co-writer then takes out what their marker was
 * for, the value runs on: every line below becomes General, or gets the same scene ID.
 *
 * Here each edit writes all of its markers itself. Any value that it sets, it also ends. Another edit's markers it takes
 * out only together, once their text is gone or all has a new value, so that Undo brings back both ends. So whichever
 * edits are undone, deleted or merged, no value goes further than the edit that set it.
 */
type Attributes = Record<string, unknown>;
type Op = { retain?: number; insert?: string | object; delete?: number; attributes?: Attributes };
type Marker = Y.Item & { content: Y.ContentFormat };

const isMarker = (item: unknown): item is Marker => item instanceof Y.Item && item.content instanceof Y.ContentFormat;
const isText = (item: Y.Item) => item.countable && !item.deleted;
const valueOf = (marker?: Marker) => marker?.content.value ?? null;
/** The last marker of that key before an item. */
const markerBefore = (item: Y.Item, key: string) => {
  let { left } = item;
  while (left && !(isMarker(left) && !left.deleted && left.content.key === key)) left = left.left;
  return (left ?? undefined) as Marker | undefined;
};
/** Letters or line breaks to which an edit gave another value, the one they had, and this writer's clock from then on. */
export interface Formatted { chars: [client: number, clock: number, length: number][]; key: string; value: unknown; was: unknown; clock: number }
export const formatted = new WeakMap<Y.Transaction, Formatted[]>();

interface Place { left: Y.Item | null; current: Map<string, unknown> }
/**
 * A place somewhat before the last edit of a transaction, for the next one to start from: Restore can change every line,
 * and to go to each from the start of the script takes seconds. It holds while only edits further on change the text.
 */
const near = new WeakMap<Y.Transaction, Place & { index: number; length: number; state: number }>();
const NEAR = 5_000;
const sum = <T>(items: Iterable<T>, size: (item: T) => number) => { let total = 0; for (const item of items) total += size(item); return total; };
/** Grows with everything that is written or deleted. */
const stateOf = ({ doc, deleteSet }: Y.Transaction) => sum(doc.store.clients.keys(), client => Y.getState(doc.store, client)) + sum(deleteSet.clients.values(), spans => spans.length);
const isEqual = (a: unknown, b: unknown) => a === b || typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b);

class Writer {
  private left: Y.Item | null = null;
  private right: Y.Item | null;
  private current = new Map<string, unknown>();
  private readonly gaps: Y.Item[] = [];
  private readonly body: Y.Text;
  private readonly transaction: Y.Transaction;
  private near?: Place & { index: number; length: number };

  constructor(body: Y.Text, transaction: Y.Transaction, left: Y.Item | null = null) {
    this.body = body;
    this.transaction = transaction;
    this.left = left;
    this.right = left ? left.right : body._start;
  }

  private value(key: string): unknown { return this.current.get(key) ?? null; }

  get attributes(): Attributes { return Object.fromEntries(this.current); }

  private get place(): Place { return { left: this.left, current: new Map(this.current) }; }

  private set place({ left, current }: Place) {
    this.left = left;
    this.right = left ? left.right : this.body._start;
    this.current = new Map(current);
  }

  private forward(): void {
    const item = this.right!;
    if (isMarker(item) && !item.deleted) {
      if (item.content.value === null) this.current.delete(item.content.key);
      else this.current.set(item.content.key, item.content.value);
    }
    this.left = item;
    this.right = item.right;
  }

  /** Goes on for that many characters, to directly after the last one. */
  seek(count: number, visit?: (text: Y.Item) => void): void {
    while (count > 0 && this.right) {
      if (isText(this.right)) {
        const { client, clock } = this.right.id;
        if (count < this.right.length) Y.getItemCleanStart(this.transaction, Y.createID(client, clock + count));
        count -= this.right.length;
        visit?.(this.right);
      }
      this.forward();
    }
  }

  /** To where an edit starts. */
  start(index: number): void {
    const { transaction } = this, last = near.get(transaction);
    near.delete(transaction);
    let at = 0;
    if (last && last.index < index && last.state === stateOf(transaction) && last.left!.length === last.length) [this.place, at] = [last, last.index];
    for (let { right } = this; right && at + (isText(right) ? right.length : 0) < index - NEAR; { right } = this) {
      if (isText(right)) at += right.length;
      this.forward();
    }
    if (at) this.near = { ...this.place, index: at, length: this.left!.length };
    this.seek(index - at);
  }

  finish(): void {
    this.tidy();
    if (this.near) near.set(this.transaction, { ...this.near, state: stateOf(this.transaction) });
  }

  private write(content: Y.Item["content"]): void {
    const { left, right, transaction: { doc: { clientID, store } } } = this;
    const item = new Y.Item(Y.createID(clientID, Y.getState(store, clientID)), left, left && left.lastId, right, right && right.id, this.body, null, content);
    item.integrate(this.transaction, 0);
    this.right = item;
    this.forward();
  }

  private mark(key: string, value: unknown): void { this.write(new Y.ContentFormat(key, value as object)); }

  /**
   * To where new text goes: the place before the next text with the fewest attributes that it must end, and then those
   * that it must set. Of several, that is the first for typing, so that a deleted line comes back below it, and the last
   * for a line break, directly before the next line.
   */
  private approach(attributes: Attributes, isBreak: boolean): void {
    const differences = () => {
      const count = { ends: 0, sets: 0 };
      for (const key of new Set([...this.current.keys(), ...Object.keys(attributes)])) {
        const value = this.value(key);
        if (!isEqual(attributes[key] ?? null, value)) count[value === null ? "sets" : "ends"]++;
      }
      return count;
    };
    let { place } = this, least = differences(), count = least;
    while (this.right && !isText(this.right) && (isBreak || least.ends || least.sets && !this.right.deleted)) {
      const { deleted } = this.right;
      this.forward();
      if (!deleted) count = differences();
      if (count.ends < least.ends || count.ends === least.ends && (isBreak || count.sets < least.sets)) [place, least] = [this.place, count];
    }
    this.place = place;
  }

  endAll(keys: Iterable<string>): void { for (const key of keys) this.mark(key, null); }

  insert(insert: string | object, attributes: Attributes): void {
    const isBreak = typeof insert === "string" && insert.includes("\n") && attributes.soft !== true;
    this.approach(isBreak ? {} : attributes, isBreak);
    const before = new Map<string, unknown>();
    for (const key of new Set([...this.current.keys(), ...Object.keys(attributes)])) {
      const value = attributes[key] ?? null, was = this.value(key);
      if (isEqual(value, was) && !(isBreak && value !== null)) continue;
      before.set(key, was);
      this.mark(key, value);
    }
    this.write(typeof insert === "string" ? new Y.ContentString(insert) : new Y.ContentEmbed(insert));
    for (const [key, was] of before) this.end(key, was);
  }

  format(length: number, attributes: Attributes): void {
    const { place, transaction } = this, { clientID, store } = transaction.doc, changes = formatted.get(transaction) ?? [];
    formatted.set(transaction, changes);
    for (const [key, value] of Object.entries(attributes)) {
      const { length: before } = changes, clock = Y.getState(store, clientID) + 1;
      this.place = place;
      this.seek(length, ({ id, length }) => {
        const was = this.value(key);
        if (!isEqual(was, value)) changes.push({ chars: [[id.client, id.clock, length]], key, value, was, clock });
      });
      if (changes.length === before) continue;
      this.place = place;
      const covered = new Set<Marker>();
      let was = this.value(key), isOpen = false, gap: Marker[] = [];
      for (let rest = length; rest > 0 && this.right;) {
        const item = this.right;
        if (isText(item)) {
          const isNeeded = !isOpen || !isEqual(this.value(key), value);
          if (isNeeded) this.mark(key, value);
          for (const marker of gap) if (isNeeded || valueOf(marker) === null) covered.add(marker);
          gap = [];
          isOpen = true;
          rest -= item.length;
        } else if (isMarker(item) && !item.deleted && item.content.key === key) {
          was = item.content.value;
          gap.push(item);
        }
        this.forward();
      }
      for (let next = this.right; next && !isText(next); next = next.right) if (isMarker(next) && !next.deleted && next.content.key === key && valueOf(next) === null) covered.add(next);
      this.end(key, was);
      // The value of another edit whose text all has this one now. Backlot's Yjs would take out half of it, for good.
      for (const end of covered) {
        const own = valueOf(end) === null ? this.upTo(end) : [];
        if (own.length > 1 && own.every(marker => covered.has(marker))) for (const marker of own) marker.delete(this.transaction);
      }
    }
  }

  /** Ends the value that this edit gave a key. The one from before it, `was`, goes on, and is ended where it ended. */
  private end(key: string, was: unknown): void {
    const value = this.value(key);
    let hasText = false, { left, right } = this;
    if (was !== null) for (; right && !(isMarker(right) && !right.deleted && right.content.key === key && right.content.value === null); right = right.right) {
      hasText ||= isText(right);
      left = right;
    }
    if (!hasText) {
      if (value !== null) this.mark(key, null);
      return;
    }
    if (!isEqual(value, was)) this.mark(key, was);
    const { place } = this;
    this.place = { left, current: this.current };
    this.mark(key, null);
    this.place = place;
  }

  delete(length: number): void {
    let first: Y.Item | undefined;
    this.seek(length, text => {
      text.delete(this.transaction);
      first ??= text;
    });
    if (first) this.gaps.push(first);
  }

  /** Takes out the markers of edits that have no text left, unless the text after them depends on one. */
  tidy(): void {
    const done = new Set<Y.Item>(), isLive = ({ deleted }: Y.Item) => !deleted;
    for (let first of this.gaps) {
      while (first.left && !isText(first.left)) first = first.left;
      if (done.has(first)) continue;
      done.add(first);
      const markers = new Map<string, Set<Marker>>();
      for (let item: Y.Item | null = first; item && !isText(item); item = item.right) if (isMarker(item) && !item.deleted) {
        const { key } = item.content;
        markers.set(key, (markers.get(key) ?? new Set()).add(item));
      }
      for (const [key, here] of markers) {
        const all = [...here];
        for (const end of all) {
          const own = end.content.value === null ? this.upTo(end) : [];
          if (own.length < 2 || !own.every(marker => here.has(marker))) continue;
          const last = all.findLast(isLive), next = all.findLast(marker => isLive(marker) && !own.includes(marker));
          if (isEqual(valueOf(last), valueOf(next ?? markerBefore(first, key)))) for (const marker of own) marker.delete(this.transaction);
        }
      }
    }
  }

  /** `end` and the markers that it ends: those one edit wrote before it, one after the other, with at most the text it inserted between. */
  private upTo(end: Marker): Marker[] {
    const structs = this.transaction.doc.store.clients.get(end.id.client)!, own = [end];
    let hasText = false;
    for (let index = Y.findIndexSS(structs, end.id.clock) - 1; index >= 0; index--) {
      const item = structs[index];
      if (!isMarker(item)) {
        // A marker that another edit replaced, collected since.
        if (item instanceof Y.Item && !item.countable) continue;
        if (hasText) break;
        hasText = true;
      } else if (item.content.key === end.content.key) {
        if (item.content.value === null) break;
        if (!item.deleted) own.push(item);
      }
    }
    return own;
  }
}

/**
 * Two writers can both be first to edit text whose line break was deleted. Give that one repair the same Yjs
 * identity on both Macs. The seven items below depend only on the first character, never on this writer's ID,
 * the nearby formatting, or which other updates have arrived. Later typing and field changes remain ordinary edits.
 *
 * Yjs assigns writers unsigned 32-bit IDs. Pack the character's clock above those bits, reserving the low range
 * for writers. If the pair cannot fit losslessly, or that repair was already used and undone, leave it to the
 * ordinary, non-deleting duplicate repair. Never reuse an ID to write different content.
 */
export function mendBreak(body: Y.Text, transaction: Y.Transaction): boolean {
  let first = body._start;
  while (first && (!isText(first) || !(first.content instanceof Y.ContentString))) first = first.right;
  if (!first) return false;
  const { client, clock } = first.id, width = 2 ** 32, author = (clock + 1) * width + client;
  const { store } = transaction.doc;
  if (client >= width || !Number.isSafeInteger(author) || author === transaction.doc.clientID || store.clients.has(author)) return false;

  // Anchor before the original chain, including any opening run marks. Its origin links are immutable, unlike
  // first.left, which can include a concurrent edit. Do not change the local client ID even inside a transaction.
  let right = first;
  while (right.origin) right = Y.getItem(store, right.origin);
  const id = `y${client}-${clock}`;
  let left: Y.Item | null = null;
  const write = (content: Y.Item["content"]) => {
    const item = new Y.Item(Y.createID(author, Y.getState(store, author)), left, left?.lastId ?? null, right, right.id, body, null, content);
    item.integrate(transaction, 0);
    left = item;
  };
  const attributes: Attributes = { id, type: "general", mend: id };
  const mark = (key: string, value: unknown) => write(new Y.ContentFormat(key, value as object));
  for (const [key, value] of Object.entries(attributes)) mark(key, value);
  write(new Y.ContentString("\n"));
  for (const key of Object.keys(attributes)) mark(key, null);
  return true;
}

/** A scene ID assigned to a single existing heading has two consecutive markers, one pointing
 * right to the heading's break, the other left to it. A new line between them isn't that heading. */
export function sceneIdForAnotherLine(doc: Y.Doc, at: Y.ID): boolean {
  const line = Y.getItem(doc.store, at);
  const marker = markerBefore(line, "sceneId");
  if (!marker?.rightOrigin || Y.compareIDs(marker.rightOrigin, at)) return false;
  // Undo restores the intended break immediately before its original.
  if (Y.compareIDs(marker.rightOrigin, line.rightOrigin)) return false;
  const structs = doc.store.clients.get(marker.id.client)!;
  const end = structs[Y.findIndexSS(structs, marker.id.clock) + 1];
  return isMarker(end) && end.content.key === "sceneId" && end.content.value === null && Y.compareIDs(end.origin, marker.rightOrigin);
}

/** The inserts and deletes of a change, as in YTextEvent.delta, which would delete markers that look redundant. */
export function deltaOf(event: Y.YTextEvent): Op[] {
  const delta: Op[] = [], current = new Map<string, unknown>();
  let last: Op | undefined;
  const add = (kind: "retain" | "delete", length: number) => {
    if (last?.[kind] === undefined) delta.push(last = { [kind]: 0 });
    last[kind]! += length;
  };
  for (let item = event.target._start; item; item = item.right) {
    if (isMarker(item)) {
      if (item.deleted) continue;
      current.set(item.content.key, item.content.value);
      if (last?.insert !== undefined) last = undefined;
    } else if (!item.countable) continue;
    else if (event.adds(item)) {
      if (item.deleted) continue;
      const [insert] = item.content instanceof Y.ContentString ? [item.content.str] : item.content.getContent();
      if (typeof insert === "string" && typeof last?.insert === "string") last.insert += insert;
      else {
        const attributes = Object.fromEntries([...current].filter(([, value]) => value !== null));
        delta.push(last = { insert, ...(Object.keys(attributes).length ? { attributes } : {}) });
      }
    } else if (event.deletes(item)) add("delete", item.length);
    else if (!item.deleted) add("retain", item.length);
  }
  if (last?.retain !== undefined) delta.pop();
  return delta;
}

/** Makes all edits of this text, and all readers of its changes, follow the rules at the top of this file. */
export function ownMarkers(body: Y.Text): void {
  const edit = (change: (writer: Writer) => void) => body.doc!.transact(transaction => {
    const writer = new Writer(body, transaction);
    change(writer);
    writer.finish();
  });
  body.applyDelta = (delta: Op[]) => edit(writer => {
    for (const [i, { insert, retain, delete: length, attributes }] of delta.entries()) {
      if (insert !== undefined) { if (insert !== "") writer.insert(insert, attributes ?? {}); }
      else if (length) writer.delete(length);
      else if (retain && attributes && Object.keys(attributes).length) writer.format(retain, attributes);
      else if (retain) i ? writer.seek(retain) : writer.start(retain);
    }
  });
  body.insert = (index, text, attributes) => edit(writer => {
    writer.start(index);
    if (text) writer.insert(text, attributes as Attributes ?? writer.attributes);
  });
  body.delete = (index, length) => edit(writer => {
    writer.start(index);
    writer.delete(length);
  });
  body.format = (index, length, attributes) => edit(writer => {
    writer.start(index);
    writer.format(length, attributes as Attributes);
  });
  // Yjs would also tidy up after each change of a co-writer.
  Object.defineProperty(body, "_hasFormatting", { get: () => false, set() {} });
  // The first to observe: all others get the same event.
  body.observe(event => { Object.defineProperty(event, "delta", { get: () => event._delta ??= deltaOf(event) }); });
}

/** A format change between the old character and the new lines can move their insertion
 * point along a run of markers. It is still the same gap until the next visible character. */
function endsInGap(left: Y.Item, origin: Y.ID | null): boolean {
  for (let item: Y.Item | null = left; item; item = item.left) {
    if (Y.compareIDs(item.lastId, origin)) return true;
    if (isText(item)) break;
  }
  return false;
}

/**
 * New lines can arrive from a co-writer between the text that this writer has just marked and the end of the mark, and
 * with them a whole scene. They aren't part of what was marked, so the mark ends before them.
 */
export function endMarks(body: Y.Text, { beforeState, afterState }: Y.Transaction, repair: Y.Transaction): void {
  const { clientID, store } = repair.doc, isNew = ({ client, clock }: Y.ID) => clock >= (beforeState.get(client) ?? 0);
  const ends: [Y.Item, Set<string>][] = [];
  for (const [client, to] of afterState) {
    const from = beforeState.get(client) ?? 0, structs = to > from && client !== clientID ? store.clients.get(client)! : [];
    for (let index = structs.length && Y.findIndexSS(structs, from); index < structs.length; index++) {
      const first = structs[index]!;
      if (!(first instanceof Y.Item) || first.parent !== body || !first.origin || isNew(first.origin) || !Y.compareIDs(first.left!.lastId, first.origin)) continue;
      const keys = new Set<string>();
      let hasBreak = false, isSoft = false;
      for (let item: Y.Item | null = first; item && !(isText(item) && !isNew(item.id)); item = item.right) {
        if (isText(item)) hasBreak ||= !isSoft && item.content instanceof Y.ContentString && item.content.str.includes("\n");
        else if (!isMarker(item) || item.deleted) continue;
        else if (item.content.key === "soft") isSoft = item.content.value === true;
        else if (hasBreak && item.id.client === clientID && item.content.value === null && endsInGap(first.left!, item.origin)) keys.add(item.content.key);
      }
      if (keys.size) ends.push([first.left!, keys]);
    }
  }
  for (const [left, keys] of ends) new Writer(body, repair, left).endAll(keys);
}
