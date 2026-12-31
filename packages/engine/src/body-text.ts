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
/** The format just after a known item, valid until a change reaches it. */
interface Position extends Place { index: number; length: number }
interface Sample extends Position { next?: Sample }
// Earlier samples count characters from the start, later ones from the end.
// Only a jump past a sample needs to convert its offset.
interface Cursor extends Position { earlier?: Sample; later?: Sample }
function across({ left, length, current, index }: Sample, size: number, next?: Sample): Sample {
  return { left, length, current, index: size - index, next };
}
type Checkpoint = Cursor & { state: number; deleted?: Map<Y.Item, Y.Item> };
const near = new WeakMap<Y.Transaction, Checkpoint>();
const previous = new WeakMap<Y.Text, Checkpoint>();
// One body splice can share a transaction with a review decision.
// Another deletion or a write outside the maps invalidates the shortcut.
const splice = new WeakMap<Y.Transaction, { body: Y.Text; clock: number; deleted: number; delta: Op[] }>();
// Leave room for Backspace and a short move up the page. In a revised passage
// each character can have several formatting items to walk past.
const NEAR = 256;
// When jumping back several pages, reuse formatting we already passed.
// Space the snapshots by visible characters, regardless of revision history.
const SPACING = 2_048;
const sum = <T>(items: Iterable<T>, size: (item: T) => number) => { let total = 0; for (const item of items) total += size(item); return total; };
/** Sum of every client's clock. Inserts and formatting advance it. Deletes do not. */
export function clockOf({ store }: Y.Doc): number {
  let clock = 0;
  for (const structs of store.clients.values()) {
    const last = structs[structs.length - 1];
    if (last) clock += last.id.clock + last.length;
  }
  return clock;
}

// Yjs appends spans to each writer's list until the local transaction ends.
// Reject All reads the count between replacements. Start at the first new
// span each time, then recount after Yjs sorts and merges them for observers.
const counted = new WeakMap<readonly { len: number }[], { through: number; total: number }>();

export function deletions(transaction: Y.Transaction): number {
  const writing = transaction.local && transaction.doc._transaction === transaction;
  let total = 0;
  for (const spans of transaction.deleteSet.clients.values()) {
    if (!writing || spans.length < 32) {
      for (const span of spans) total += span.len;
      continue;
    }
    let count = counted.get(spans);
    if (!count || count.through > spans.length) {
      count = { through: 0, total: 0 };
      counted.set(spans, count);
    }
    while (count.through < spans.length) count.total += spans[count.through++]!.len;
    total += count.total;
  }
  return total;
}

/** The caller checks deletion counts separately. Only metadata may have been added. */
export function onlyMapWritesSince(tx: Y.Transaction, before: number, clock: number): boolean {
  if (clock === before) return true;
  if (clock < before) return false;
  const ydoc = tx.doc;
  // A nested observer or merged update can advance several writers' clocks.
  if (!tx.local || ydoc._transactionCleanups.length !== 1 || ydoc._transactionCleanups[0] !== tx) return false;
  const { store, clientID } = ydoc;
  const from = Y.getState(store, clientID) - (clock - before);
  const items = store.clients.get(clientID);
  if (!items || from < (tx.beforeState.get(clientID) ?? 0)) return false;
  for (let i = Y.findIndexSS(items, from); i < items.length; i++) {
    const item = items[i]!;
    if (!(item instanceof Y.Item && item.parent instanceof Y.Map)) return false;
  }
  return true;
}

const stateOf = (transaction: Y.Transaction) => clockOf(transaction.doc) + deletions(transaction);
const isEqual = (a: unknown, b: unknown) => a === b || typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b);

function intact(body: Y.Text, point: Position): point is Position & { left: Y.Item } {
  const { left } = point;
  return left?.parent === body && left.length === point.length && left.right?.left === left;
}

function lastPlace(body: Y.Text) {
  const point = previous.get(body);
  if (point && intact(body, point) && point.state === clockOf(body.doc!)) return point;
}

/** Read near a recent edit without building an index for the rest of the script. */
export function nearText(body: Y.Text, index: number) {
  const point = lastPlace(body);
  if (point && point.index <= index && index - point.index <= NEAR * 2) return { item: point.left.right, start: point.index };
}

function setMarker(current: Map<string, unknown>, { key, value }: Y.ContentFormat): void {
  if (value === null) current.delete(key);
  else current.set(key, value);
}

/**
 * Read a long draft once on opening. Keep the leading breaks and a few places
 * to resume writing while collecting the same runs as a plain Y.Text.toDelta().
 * Let Yjs handle embeds, snapshot attributes and unusual marker keys.
 */
export function indexedText(body: Y.Text) {
  if (body.length < 100_000 || body.doc!._transaction) return;
  const byId = new Map<string, Y.Item>(), byItem = new WeakMap<Y.Item, string>();
  const current = new Map<string, unknown>();
  const runs: { insert: string; attributes?: Attributes }[] = [];
  let earlier: Sample | undefined, at = 0, next = SPACING;
  let run: typeof runs[number] | undefined;
  for (let item = body._start; item; item = item.right) {
    if (item.deleted) continue;
    if (isMarker(item)) {
      if (item.content.key === "ychange" || item.content.key === "__proto__") return;
      setMarker(current, item.content);
      run = undefined;
      continue;
    }
    if (!(item.content instanceof Y.ContentString)) return;
    const text = item.content.str;
    if (text === "\n" && current.get("soft") !== true) {
      const id = current.get("id");
      if (typeof id === "string") {
        byId.set(id, item);
        byItem.set(item, id);
      }
    }
    if (run) run.insert += text;
    else if (text) {
      run = current.size ? { insert: text, attributes: Object.fromEntries(current) } : { insert: text };
      runs.push(run);
    }
    at += item.length;
    if (at >= next) {
      earlier = { left: item, length: item.length, current: new Map(current), index: at, next: earlier };
      next = at + SPACING;
    }
  }
  if (earlier) previous.set(body, { ...earlier, earlier, state: clockOf(body.doc!) });
  return { runs, byId, byItem };
}

/** Capture the formatting before several replacements in one forward walk.
 * The caller writes only the supplied ranges, from the end back to the start.
 * An earlier point stays valid because there is live text before each edit. */
export function replaceBackwards<T extends { from: number }>(
  body: Y.Text, transaction: Y.Transaction, parts: readonly T[], write: (part: T) => void,
): void {
  const points: (Place & { index: number; length: number } | undefined)[] = [];
  const current = new Map<string, unknown>();
  let right = body._start, at = 0;
  for (const { from } of parts) {
    while (right && at + (isText(right) ? right.length : 0) < from) {
      if (isText(right)) at += right.length;
      else if (isMarker(right) && !right.deleted) setMarker(current, right.content);
      right = right.right;
    }
    const left = right?.left;
    points.push(left && at ? { left, index: at, length: left.length, current: new Map(current) } : undefined);
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    const point = points[i];
    if (point) near.set(transaction, { ...point, state: stateOf(transaction) });
    write(parts[i]!);
  }
}

class Writer {
  private left: Y.Item | null = null;
  private right: Y.Item | null;
  private current = new Map<string, unknown>();
  private readonly gaps: Y.Item[] = [];
  private readonly body: Y.Text;
  private readonly transaction: Y.Transaction;
  private near?: Cursor;
  private single?: Op[];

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
    if (isMarker(item) && !item.deleted) setMarker(this.current, item.content);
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
  start(index: number, before = index): void {
    const { transaction } = this, last = near.get(transaction);
    near.delete(transaction);
    let at = 0;
    let earlier: Sample | undefined, later: Sample | undefined;
    if (last && last.state === stateOf(transaction)) {
      ({ earlier, later } = last);
      const size = this.body.length;
      while (earlier && earlier.index >= index) {
        later = across(earlier, size, later);
        earlier = earlier.next;
      }
      while (later && size - later.index < index) {
        earlier = across(later, size, earlier);
        later = later.next;
      }
      const point = last.left && last.index < index && last.index >= (earlier?.index ?? 0) ? last : earlier;
      if (point && intact(this.body, point)) {
        this.place = point;
        at = point.index;
      } else if (point) earlier = later = undefined;
    }
    const stop = Math.min(index - NEAR, before);
    let sample = (earlier?.index ?? 0) + SPACING;
    for (let { right } = this; right && at + (isText(right) ? right.length : 0) < stop; { right } = this) {
      if (isText(right)) at += right.length;
      this.forward();
      if (at >= sample && isText(right)) {
        earlier = { ...this.place, index: at, length: right.length, next: earlier };
        sample = at + SPACING;
      }
    }
    if (at || later) this.near = { ...this.place, index: at, length: this.left?.length ?? 0, earlier, later };
    this.seek(index - at);
  }

  // Keep only samples on untouched characters past an insertion or a
  // formatting change. The distance from the end is still correct there.
  private keepAfter(end?: number): void {
    if (!this.near?.later) return;
    if (end === undefined || !Number.isSafeInteger(end)) this.near.later = undefined;
    else {
      const remaining = this.body.length - end;
      while (this.near.later && this.near.later.index >= remaining) this.near.later = this.near.later.next;
    }
  }

  finish(): void {
    // Removing a line break can retire its formatting markers too. They count toward the
    // transaction's state, but they don't change the number of characters deleted.
    this.tidy();
    if (!this.near && !this.single) return;
    const clock = clockOf(this.transaction.doc), deleted = deletions(this.transaction);
    if (this.near && (this.near.index || this.single)) near.set(this.transaction, { ...this.near, state: clock + deleted });
    if (this.single) splice.set(this.transaction, { body: this.body, clock, deleted, delta: this.single });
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
    // An empty line can lose its fields in the same paste that supplies its
    // new text. Keep that text past the old closing markers too. If Undo
    // restores them, a co-writer's split in the paste stays outside them.
    while (this.right?.deleted && isMarker(this.right) && this.right.content.value === null) this.forward();
  }

  endAll(keys: Iterable<string>): void { for (const key of keys) this.mark(key, null); }

  private first(index: number | undefined): index is number {
    return index !== undefined && Number.isSafeInteger(index) && index >= 0 && index <= this.body.length &&
      !(this.transaction.changed as Map<unknown, unknown>).has(this.body);
  }

  private report(index: number, change: Op): void {
    this.single = index ? [{ retain: index }, change] : [change];
  }

  insert(insert: string | object, attributes: Attributes, index?: number): void {
    const single = typeof insert === "string" && this.first(index);
    this.keepAfter(single ? index : undefined);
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
    const values = single && this.current.size ? this.attributes : undefined;
    for (const [key, was] of before) this.end(key, was);
    if (single) this.report(index, values ? { insert, attributes: values } : { insert });
  }

  format(length: number, attributes: Attributes, index?: number): void {
    // Our delta reports text changes. A standalone format only changes
    // markers, even when it changes a paragraph's type or several fields.
    if (this.first(index)) this.single = [];
    this.keepAfter(index !== undefined && length > 0 ? index + length : undefined);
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
    // This value continues across later text. Its closing marker
    // can be past a sample, so read those places again.
    this.keepAfter();
    if (!isEqual(value, was)) this.mark(key, was);
    const { place } = this;
    this.place = { left, current: this.current };
    this.mark(key, null);
    this.place = place;
  }

  delete(length: number, index?: number): void {
    this.keepAfter();
    const size = this.body.length, single = this.first(index);
    let first: Y.Item | undefined;
    this.seek(length, text => {
      text.delete(this.transaction);
      first ??= text;
    });
    if (first) this.gaps.push(first);
    if (single && size > this.body.length) this.report(index, { delete: size - this.body.length });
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

/** A co-writer's first revised letter arrives with both color markers.
 * They must wrap just the new text and restore our value, which may
 * have changed since the co-writer last saw it. */
export function markedInsertion(added: Y.Item[]): Y.Item | undefined {
  if (added.length !== 3) return;
  const text = added.find(({ content }) => content instanceof Y.ContentString && !content.str.includes("\n"));
  if (!text) return;
  const { left, right } = text;
  if (!isMarker(left) || !isMarker(right) || !added.includes(left) || !added.includes(right)) return;
  const { key } = left.content;
  if (right.content.key === key && right.content.value === valueOf(markerBefore(left, key))) return text;
}

/**
 * Like YTextEvent.delta, without deleting markers that look redundant. When a co-writer
 * changed just one text item, count the preceding text and read its formatting, then stop.
 */
export function deltaOf(event: Y.YTextEvent, only?: Y.Item): Op[] {
  const delta: Op[] = [], current = new Map<string, unknown>();
  let last: Op | undefined;
  const add = (kind: "retain" | "delete", length: number) => {
    if (last?.[kind] === undefined) delta.push(last = { [kind]: 0 });
    last[kind]! += length;
  };
  for (let item = event.target._start; item; item = item.right) {
    if (isMarker(item)) {
      if (item.deleted) continue;
      // Like toDelta, drop ended marks. If the same key opens again it
      // follows the other active marks in a saved replacement or cut.
      setMarker(current, item.content);
      if (last?.insert !== undefined) last = undefined;
    } else if (!item.countable) continue;
    else if (only && item !== only) {
      if (!item.deleted) add("retain", item.length);
    } else if (event.adds(item)) {
      if (item.deleted) continue;
      const [insert] = item.content instanceof Y.ContentString ? [item.content.str] : item.content.getContent();
      if (typeof insert === "string" && typeof last?.insert === "string") last.insert += insert;
      else {
        delta.push(last = { insert, ...(current.size ? { attributes: Object.fromEntries(current) } : {}) });
      }
    } else if (event.deletes(item)) add("delete", item.length);
    else if (!item.deleted) add("retain", item.length);
    if (item === only) break;
  }
  if (last?.retain !== undefined) delta.pop();
  return delta;
}

// Bound the search by live items and the step itself. Old deletions in one
// heavily revised line can outnumber the visible items in several scenes.
const UNDO_ITEMS = 4096;

/** A place from which Undo can read every mark in a step, in script order. */
export function beforeMarks(body: Y.Text, items: ReadonlyMap<unknown, unknown>) {
  const point = lastPlace(body);
  let remaining = items.size, budget = UNDO_ITEMS;
  if (!point || !remaining || remaining > budget) return;
  for (let item = point.left.right; item && budget > 0; item = item.right) {
    const wanted = items.has(item);
    if (!wanted && item.deleted) continue;
    budget--;
    if (wanted && --remaining === 0) return { start: point.left.right, attributes: Object.fromEntries(point.current) };
  }
}

/** Undo writes directly to Yjs. Read a single affected line only if every change is
 * accounted for after the checkpoint and the next line still has the same formatting. */
export function undoLine(body: Y.Text, transaction: Y.Transaction, items: Y.Item[]) {
  const point = near.get(transaction);
  if (!point || !items.length || items.length > UNDO_ITEMS || transaction.doc._transactionCleanups.length !== 1 || !intact(body, point)
    || point.state !== sum(transaction.beforeState.values(), clock => clock)) return;
  const pending = new Set(items), before = new Map(point.current), after = new Map(point.current);
  const same = () => {
    if (before.size !== after.size) return false;
    for (const [key, value] of before) if (!after.has(key) || after.get(key) !== value) return false;
    return true;
  };
  let line: { start: number; attributes: Attributes; runs: { text: string; attributes: Attributes; item: Y.Item }[] } | undefined;
  let at = point.index, touched = false, budget = UNDO_ITEMS;
  const deleted = new Map<Y.Item, Y.Item>();
  for (let item = point.left.right; item; item = item.right) {
    const change = pending.delete(item);
    if (!change && item.deleted) {
      // Repeating Undo leaves a chain of discarded copies between live
      // characters. Skip only old deletions. A new item inside a skipped
      // chain stays in pending and forces a full read below.
      let end: Y.Item = item;
      for (;;) {
        const last = point.deleted?.get(end);
        if (last && Y.getItem(transaction.doc.store, last.id) === last) end = last;
        if (!end.right?.deleted || pending.has(end.right)) break;
        end = end.right;
      }
      if (item !== end) deleted.set(item, end);
      item = end;
      continue;
    }
    if (budget-- === 0) return;
    const existed = !change || item.id.clock < (transaction.beforeState.get(item.id.client) ?? 0);
    if (isMarker(item)) {
      if (existed) setMarker(before, item.content);
      if (!item.deleted) setMarker(after, item.content);
      continue;
    }
    if (!(item.content instanceof Y.ContentString)) return;
    const text = item.content.str;
    if (text.includes("\n")) {
      if (change || text !== "\n" || before.get("soft") === true || after.get("soft") === true) return;
      if (touched) {
        if (!same()) return;
        break;
      }
      line = { start: at, attributes: Object.fromEntries(after), runs: [] };
    } else if (!item.deleted && line) line.runs.push({ text, attributes: Object.fromEntries(after), item });
    if (change || !same()) {
      if (!line) return;
      touched = true;
    }
    if (!item.deleted) at += item.length;
  }
  if (!line || !touched || pending.size) return;
  previous.set(body, { ...point, later: undefined, deleted, state: clockOf(transaction.doc) });
  return { ...line, end: at, deleted };
}

/** Only the edited text can have new formatting. An edit wholly before our
 * checkpoint shifts its offset but leaves the formatting there alone. If the edit touches
 * the checkpoint, or another transaction is already waiting, start over on the next key. */
export function followTyping(body: Y.Text, transaction: Y.Transaction, delta: Op[]): void {
  const point = near.get(transaction);
  if (!point || point.left?.parent !== body || transaction.doc._transactionCleanups.length !== 1
    || point.state !== sum(transaction.beforeState.values(), clock => clock)) return;
  let at = 0, shift = 0;
  for (const op of delta) {
    if (op.retain) at += op.retain;
    else if (at > point.index) break;
    else if (at === point.index) return;
    else if (typeof op.insert === "string") shift += op.insert.length;
    else if (op.delete && at + op.delete < point.index) {
      at += op.delete;
      shift -= op.delete;
    } else return;
  }
  // Only the most recent position has been checked. Even a zero net
  // shift can leave an old position between an insertion and a deletion.
  previous.set(body, { ...point, earlier: undefined, later: undefined, deleted: undefined, index: point.index + shift, state: clockOf(transaction.doc) });
}

/** Makes all edits of this text, and all readers of its changes, follow the rules at the top of this file. */
export function ownMarkers(body: Y.Text, keepBefore?: (index: number) => number | undefined): void {
  // Pass one checkpoint to the next edit, including the revision mark that follows a keystroke.
  // Outside Writer, only verified edits in followTyping and undoLine can keep it.
  // Observers can start several transactions before Yjs reports them. Only the last one counts.
  let latest: Y.Transaction | undefined;
  const completed = (transaction: Y.Transaction) => {
    const point = near.get(transaction);
    if (!point) return;
    if ((transaction.changed as Map<unknown, unknown>).has(body) && (!transaction.local || point.state !== stateOf(transaction))) return;
    return { ...point, state: clockOf(transaction.doc) };
  };
  body.doc!.on("beforeTransaction", transaction => {
    // Clearing Redo can start before the observers of a revision mark have run.
    const point = previous.get(body) ?? (latest && completed(latest));
    if (point) near.set(transaction, point);
    previous.delete(body);
    latest = transaction;
  });
  body.doc!.on("beforeObserverCalls", transaction => {
    if (latest !== transaction) return;
    const point = completed(transaction);
    if (point) previous.set(body, point);
  });
  body.doc!.on("afterAllTransactions", () => { latest = undefined; });

  const edit = (change: (writer: Writer) => void) => body.doc!.transact(transaction => {
    const writer = new Writer(body, transaction);
    change(writer);
    writer.finish();
  });
  body.applyDelta = (delta: Op[]) => edit(writer => {
    let at = delta.length === 1 ? 0 : undefined;
    for (const [i, { insert, retain, delete: length, attributes }] of delta.entries()) {
      if (insert !== undefined) {
        if (insert !== "") writer.insert(insert, attributes ?? {}, at);
      } else if (length) writer.delete(length, at);
      else if (retain && attributes && Object.keys(attributes).length) writer.format(retain, attributes);
      else if (retain && !i) {
        writer.start(retain, keepBefore?.(retain));
        if (delta.length === 2) at = retain;
      } else if (retain) writer.seek(retain);
    }
  });
  body.insert = (index, text, attributes) => edit(writer => {
    writer.start(index, keepBefore?.(index));
    if (text) writer.insert(text, attributes as Attributes ?? writer.attributes, index);
  });
  body.delete = (index, length) => edit(writer => {
    writer.start(index, keepBefore?.(index));
    writer.delete(length, index);
  });
  body.format = (index, length, attributes) => edit(writer => {
    writer.start(index, keepBefore?.(index));
    writer.format(length, attributes as Attributes, index);
  });
  // Yjs would also tidy up after each change of a co-writer.
  Object.defineProperty(body, "_hasFormatting", { get: () => false, set() {} });
  // The first to observe: all others get the same event.
  body.observe(event => {
    Object.defineProperty(event, "delta", { get() {
      if (event._delta) return event._delta;
      const { transaction } = event, one = splice.get(transaction);
      const valid = latest === transaction && one?.body === body && one.deleted === deletions(transaction) &&
        onlyMapWritesSince(transaction, one.clock, clockOf(transaction.doc));
      event._delta = valid ? one.delta : deltaOf(event);
      return event._delta;
    } });
  });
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
export function endMarks(body: Y.Text, { beforeState, afterState }: Pick<Y.Transaction, "beforeState" | "afterState">, repair: Y.Transaction): void {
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
        else if (hasBreak && item.id.client === clientID && item.id.clock < (afterState.get(clientID) ?? 0) && item.content.value === null && endsInGap(first.left!, item.origin)) keys.add(item.content.key);
      }
      if (keys.size) ends.push([first.left!, keys]);
    }
  }
  for (const [left, keys] of ends) new Writer(body, repair, left).endAll(keys);
}
