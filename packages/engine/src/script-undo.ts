import * as Y from "yjs";
import { formatted } from "./body-text.ts";
import type { ScreenplayDoc } from "./doc.ts";
import { applyMarks, type Change, hasMoved, keepLooks, keepMarks, MarkHistory, takeBackMarks, transferredMarks, turnedMarks, turnMarks } from "./moved-marks.ts";
import {
  cutParts, deleteSetOf, follow, isIn, lead, leadLine, linkMoves, MOVE_KNOWLEDGE_PREFIX, newMoves, recordedMoves, recordMove, recordRestored,
  type DeleteSet, type MoveSpan, type Pair, type RecordedMove, type Unwanted,
} from "./move-knowledge.ts";
import { deleteCharacters, lostText, putBack, putInPlace, straysOf, type Carried, type LostText } from "./structural-move-conflicts.ts";

type Step = Y.UndoManager["undoStack"][number];
type Part = ReturnType<typeof follow>[number];
const isSame = ({ from, to }: Part) => String(from) === String(to);
const isWhole = (doc: Y.Doc, [client, clock, length]: MoveSpan) => {
  const { id, length: size } = Y.getItem(doc.store, Y.createID(client, clock));
  return id.clock === clock && size === length;
};
const lastOf = ({ id, length }: Y.Item): MoveSpan => [id.client, id.clock + length - 1, 1];
/** With a step that moved scenes: whether text was in the script then and stayed where it was. */
const STAYS = "stays";
/** With each step: how many moves there had been. One that no move came after is as it was left. */
const MOVES = "moves";
/** With a step made while part of an update was missing: the values it replaced that a co-writer had deleted by then. */
const KEPT = "kept";

function staysAfter(doc: ScreenplayDoc, moved: Step["insertions"]): Carried["stays"] {
  const lines = new Set<unknown>(), known = Y.decodeStateVector(Y.encodeStateVector(doc.ydoc));
  let paragraphId: unknown;
  for (let item = doc.body._start; item; item = item.right) if (!item.deleted) {
    if (item.content instanceof Y.ContentFormat && item.content.key === "id") paragraphId = item.content.value;
    else if (item.content instanceof Y.ContentString && item.content.str.includes("\n") && !Y.isDeleted(moved, item.id)) lines.add(paragraphId);
  }
  // Undo by a co-writer brings a line back with new characters.
  return ({ client, clock }, line) => clock < (known.get(client) ?? 0) || lines.has(line);
}

/**
 * Undo and Redo of a script in which others move scenes: a step changes its own characters wherever they are now. What
 * was written in a moved scene stays with it when the move is undone, and the co-writers are told what went where, as
 * with a move: only this app knows which characters came back. A step that no move has touched is left to Yjs.
 */
export class ScriptUndoManager extends Y.UndoManager {
  /** To be taken out by placeTyping(). */
  unwanted: Unwanted[] = [];
  private lost: LostText[] = [];
  private dropped = Y.createDeleteSet();
  /** Cuts repeated on an arriving copy, as distinct from cutting just one of two visible copies. */
  private repeated = Y.createDeleteSet();
  /** The characters that this app deleted. */
  private deleted = Y.createDeleteSet();
  /** The characters that moves deleted and those they inserted, also when their records are gone. */
  private taken = Y.createDeleteSet();
  private made = Y.createDeleteSet();
  private moves = 0;
  private shared = false;
  /** Every change of formatting by this app, also by Undo, in their order. */
  private readonly marks: MarkHistory;
  private pendingMarks: Change[] = [];
  /** What takes back the formatting of the step that is being undone or redone. */
  private turned: ReturnType<typeof turnedMarks> = [];
  /** For each deleted text, by the ID of its first character: the character before it. */
  private readonly before = new Map<string, MoveSpan>();
  private readonly script: ScreenplayDoc;
  /** Puts the steps back that wait while one is undone. */
  private putBack = () => {};

  constructor(script: ScreenplayDoc, options: ConstructorParameters<typeof Y.UndoManager>[1]) {
    super([script.body, script.meta, script.scriptNoteAnchors, script.sceneCopies], options);
    this.script = script;
    this.repeated = script.carriedCuts;
    this.deleted = Y.mergeDeleteSets([script.localCuts, script.carriedCuts]);
    this.marks = new MarkHistory(script.localMarks);
    this.learn(recordedMoves(script));
    this.doc.on("beforeObserverCalls", this.link);
    this.on("stack-item-added", ({ stackItem }) => { stackItem.meta.set(MOVES, this.moves); });
    // A move directly after typing joins its step.
    for (const name of ["stack-item-added", "stack-item-updated"] as const) this.on(name, ({ stackItem, changedParentTypes }) => {
      const events = (changedParentTypes as Map<unknown, unknown[]>).get(script.meta) as Y.YMapEvent<unknown>[] | undefined;
      if (events?.some(({ keysChanged }) => keysChanged.has(MOVE_KNOWLEDGE_PREFIX + this.doc.clientID))) stackItem.meta.set(STAYS, staysAfter(script, stackItem.insertions));
      if (events?.length) this.keepValues(stackItem, events[0]!);
      const body = (changedParentTypes as Map<unknown, Y.YTextEvent[]>).get(script.body)?.[0];
      if (body) keepMarks(stackItem, body.transaction);
    });
  }

  private learn(moves: RecordedMove[]): void {
    this.moves += moves.length;
    this.taken = Y.mergeDeleteSets([this.taken, ...moves.map(({ chars }) => deleteSetOf(chars))]);
    this.made = Y.mergeDeleteSets([this.made, ...moves.map(({ copy = [] }) => deleteSetOf(copy))]);
  }

  private link = (transaction: Y.Transaction): void => {
    this.putBack();
    if (!transaction.local) this.shared = true;
    // Ordinary Undo also makes new characters. Only the window doing it has Yjs's links to them.
    if (transaction.origin === this && this.currStackItem) {
      this.returnValues(transaction, this.currStackItem);
      this.publishRestored(transaction, this.currStackItem.deletions);
      turnMarks(transaction, this.turned);
    }
    if (this.trackedOrigins.has(transaction.origin)) this.marks.append(formatted.get(transaction) ?? []);
    const moves = newMoves(this.script, transaction), moved = moves.filter(({ restored }) => !restored);
    if (moved.length) this.learn(moved);
    const lost: Pair[] = [], unwanted = linkMoves(this.script, transaction, moves, transaction.local ? undefined : this.deleted, lost, this.repeated);
    if (lost.length) this.lost.push(...lostText(this.script, transaction, lost));
    if (moves.length) this.pendingMarks.push(...transferredMarks(this.script, this.marks, moves, unwanted));
    if (unwanted.length) {
      this.dropped = Y.mergeDeleteSets([this.dropped, deleteSetOf(unwanted.map(([copy]) => copy))]);
      this.repeated = Y.mergeDeleteSets([this.repeated, deleteSetOf(unwanted.flatMap(([copy, kept]) => kept ? [] : [copy]))]);
    }
    this.unwanted.push(...unwanted);
    const deleted: MoveSpan[] = [];
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, item => {
      if (!(item instanceof Y.Item) || item.parent !== this.script.body || !item.countable) return;
      if (transaction.local) deleted.push([item.id.client, item.id.clock, item.length]);
      if (item.redone) return;
      const left = this.script.previousCharacter(item, transaction);
      if (left) this.before.set(`${item.id.client} ${item.id.clock}`, lastOf(left));
    });
    if (deleted.length) {
      const cut = deleteSetOf(deleted);
      this.deleted = Y.mergeDeleteSets([this.deleted, cut]);
      // A co-writer can move a scene again before seeing our cut. Keep the
      // ranges removed from each incoming copy too, but never record a move's
      // own source, a peer's deletion or an unrelated repair as our edit.
      if (!moved.length && this.trackedOrigins.has(transaction.origin)) {
        this.script.localCuts = Y.mergeDeleteSets([this.script.localCuts, cut]);
      } else if (this.repeated.clients.size) {
        const carried = deleted.flatMap(span => cutParts(this.repeated, span));
        if (carried.length) this.script.carriedCuts = Y.mergeDeleteSets([this.script.carriedCuts, deleteSetOf(carried)]);
      }
    }
  };

  /**
   * A co-writer's replacement can delete a value before it is there itself (see ScreenplayDoc.stored). A step made then
   * deletes nothing that Undo could bring back, and would leave the script without its page layout or title page.
   */
  private keepValues(step: Step, { keysChanged }: Y.YMapEvent<unknown>): void {
    if (!this.script.deletedMeanwhile) return;
    for (const key of ["fdx", "titlePage"] as const) {
      const item = this.script.meta._map.get(key), kept = (step.meta.get(KEPT) ?? {}) as Record<string, unknown>;
      if (!keysChanged.has(key) || !item || item.deleted || key in kept) continue;
      const value = this.script.deletedValue(key, step.insertions, item.left);
      if (value !== undefined) step.meta.set(KEPT, { ...kept, [key]: structuredClone(value) });
    }
  }

  private returnValues({ deleteSet, afterState }: Y.Transaction, step: Step): void {
    const { meta } = this.script, { clientID, store } = this.doc;
    for (const [key, value] of Object.entries((step.meta.get(KEPT) ?? {}) as Record<string, unknown>)) {
      const item = meta._map.get(key);
      if (item?.deleted && Y.isDeleted(deleteSet, item.id)) meta.set(key, structuredClone(value));
    }
    // Part of the step that takes this Undo back. Yjs had counted up to here.
    if (step.meta.has(KEPT)) afterState.set(clientID, Y.getState(store, clientID));
  }

  followMarks(): void {
    const marks = this.pendingMarks.splice(0);
    applyMarks(this.script, marks);
    this.marks.append(marks);
  }

  /** Text that is gone from both of its places, because two writers each left the other one's copy: only this one can tell. */
  bringBack(): void { if (this.lost.length) putBack(this.script, this.lost.splice(0)).forEach(pairs => recordRestored(this.script, pairs)); }

  /** A losing copy may have been moved more than once before reconnecting. Check the whole chain
   * before retiring any steps. Undoing even an earlier one could otherwise erase the surviving copy. */
  withdrawMoves(moves: RecordedMove[]): boolean {
    const { clientID, store } = this.doc;
    const steps = new Set<number>();
    for (const move of moves) {
      if (!Number.isSafeInteger(move.mover) || move.mover < 0 || move.at < 0) return false;
      // An earlier session on this Mac has no Undo stack left.
      if (move.mover !== clientID) {
        if (move.at >= (this.script.previousWrites.get(move.mover) ?? 0)) return false;
        continue;
      }
      const index = this.undoStack.findIndex(step => step.meta.has(STAYS) && isIn(step.insertions, [clientID, move.at, 1]));
      const spans = this.undoStack[index]?.insertions.clients.get(clientID);
      if (spans?.length !== 1 || spans[0]!.clock !== (move.known.get(clientID) ?? 0)) return false;
      // Follow-up review entries may have joined the step. Another edit must keep its Undo.
      for (let at = move.at + 1; at < spans[0]!.clock + spans[0]!.len; at++) {
        const item = Y.getItem(store, Y.createID(clientID, at));
        if (item.parent !== this.script.meta || !item.parentSub?.startsWith("trackChanges.")) return false;
      }
      steps.add(index);
    }
    for (const index of [...steps].sort((a, b) => b - a)) this.undoStack.splice(index, 1);
    return true;
  }

  private publishRestored(transaction: Y.Transaction, deletions: DeleteSet, moved = false): void {
    if (!this.shared && !moved) return;
    const start = transaction.beforeState.get(this.doc.clientID) ?? 0;
    // Only characters can stand in for one another. A restored format marker belongs to
    // its own edit. A co-writer undoing a cut needs both ends of their own marker pair.
    recordRestored(this.script, this.partsOf(deletions).flatMap(({ from, to, live }): Pair[] => {
      const [client, clock] = to;
      if (!live || client !== this.doc.clientID || clock < start) return [];
      return Y.getItem(this.doc.store, Y.createID(client, clock)).countable ? [[from, to]] : [];
    }));
  }

  override destroy(): void {
    this.doc.off("beforeObserverCalls", this.link);
    super.destroy();
  }

  override undo(): Step | null { return this.step("undoing", this.undoStack, () => super.undo()); }
  override redo(): Step | null { return this.step("redoing", this.redoStack, () => super.redo()); }

  /** Undo or redo the last step alone. When nothing is left of it, no earlier step goes in its place. */
  onlyLast(action: "undo" | "redo"): Step | null {
    return action === "undo" ? this.step("undoing", this.undoStack, () => super.undo(), true) : this.step("redoing", this.redoStack, () => super.redo(), true);
  }

  /** Yjs says that a step is done when change() is not, so step() does it. */
  override emit(...event: Parameters<Y.UndoManager["emit"]>): void {
    if (event[0] !== "stack-item-popped" || !this.doc._transaction) super.emit(...event);
  }

  private step(state: "undoing" | "redoing", stack: Step[], pop: () => Step | null, isOnlyLast = false) {
    let done: Step | null = null;
    // Yjs keeps this after an error, and would then take the next step for done.
    this.currStackItem = null;
    while (!done && stack.length) {
      this.turned = turnedMarks(this.script, stack.at(-1)!);
      // Yjs goes on to the next step when there is nothing left of this one.
      const earlier = stack.splice(0, stack.length - 1);
      this.putBack = () => { stack.unshift(...earlier.splice(0)); };
      try {
        const step = stack[0]!;
        this.passLost(step);
        done = this.isTouched(step) || hasMoved(step) ? this.change(state, step, pop) : pop();
      } finally { this.putBack(); }
      if (isOnlyLast) break;
    }
    return done;
  }

  /**
   * When two writers set a value at the same moment, one of the two is lost. Yjs takes that one for a later change, and
   * wouldn't bring back the value that this step replaced.
   */
  private passLost(step: Step): void {
    const lost: MoveSpan[] = [];
    const passed = new Set<Y.Item>();
    for (const { from: [client, clock] } of this.partsOf(step.deletions)) {
      const { parent, parentSub, right } = Y.getItem(this.doc.store, Y.createID(client, clock));
      const now = parentSub && (parent as Y.Map<unknown>)._map.get(parentSub);
      if (!now || now.deleted) continue;
      // Typing replaces the same proposal on each key. Once two walks meet, the rest
      // of the chain leads to the same current value and has already been checked.
      for (let item = right!; item !== now && !passed.has(item); item = item.right!) {
        passed.add(item);
        if (!item.redone) lost.push([item.id.client, item.id.clock, item.length]);
      }
    }
    if (lost.length) step.insertions = Y.mergeDeleteSets([step.insertions, deleteSetOf(lost)]);
  }

  /** Whether a step is a move, or a move has taken some of it along or parted what it brings back from the text before. */
  private isTouched({ insertions, deletions, meta }: Step): boolean {
    if (meta.has(STAYS)) return true;
    // Text that Undo restored can be in more or fewer pieces since. Yjs takes out one whole piece for each one it was.
    if (this.partsOf(insertions).some(part => !isSame(part) && ![part.from, part.to].every(span => isWhole(this.doc, span)))) return true;
    const deleted = this.partsOf(deletions).filter(part => !isIn(insertions, part.from));
    // A co-writer has brought some of it back already.
    if (!deleted.every(isSame)) return true;
    if (meta.get(MOVES) === this.moves) return false;
    const isTaken = ({ clients }: DeleteSet) => [...clients].some(([client, spans]) =>
      this.taken.clients.get(client)?.some(({ clock, len }) => spans.some(span => span.clock < clock + len && clock < span.clock + span.len)));
    return isTaken(insertions) || isTaken(deletions) || this.returning(deleted, insertions).length > 0;
  }

  private partsOf = ({ clients }: DeleteSet) =>
    follow(this.script, [...clients].flatMap(([client, ranges]) => ranges.map(({ clock, len }): MoveSpan => [client, clock, len])));

  /** The character before one, or before it was deleted. */
  private charBefore([client, clock]: MoveSpan): MoveSpan | undefined {
    const item = Y.getItem(this.doc.store, Y.createID(client, clock));
    let { left } = item;
    while (left && !(left.countable && (item.deleted || !left.deleted))) left = left.left;
    // Undo by a co-writer puts new characters directly before the deleted ones.
    if (item.deleted && left?.rightOrigin && Y.compareIDs(left.rightOrigin, Y.createID(client, clock))) return lastOf(left);
    const known = this.before.get(`${client} ${clock}`);
    if (known || item.id.clock < clock) return known ?? [client, clock - 1, 1];
    // Yjs split this off when the text before it came back.
    if (item.deleted && !(item.content instanceof Y.ContentFormat) && item.left?.deleted && Y.compareIDs(item.left.lastId, Y.createID(client, clock - 1))) return lastOf(item.left);
    return left && !item.deleted ? lastOf(left) : undefined;
  }

  /**
   * For each text that a step will bring back, if a move may have parted it from the text before: the character it
   * belongs after, and the one it would come after. What else comes back or goes in this step doesn't count, except as
   * `after`: a character that comes back in its own place, between `place` and the text.
   */
  private returning(parts: readonly Part[], leaving: DeleteSet, swapped: readonly Part[] = []): { from: MoveSpan; place: MoveSpan; left?: MoveSpan; after?: MoveSpan }[] {
    const ends = new Map<string, { place?: MoveSpan; after?: MoveSpan; isMoved: boolean }>(), lefts = new Map<Y.Item, MoveSpan | undefined>();
    const itemOf = ([client, clock]: MoveSpan) => Y.getItem(this.doc.store, Y.createID(client, clock));
    const isParted = ({ place, isMoved }: { place?: MoveSpan; isMoved: boolean }, left?: MoveSpan) =>
      !!place && (isMoved || !!left && isIn(this.made, left)) && String(place) !== String(left);
    const back = new Set(parts.map(({ from }) => itemOf(from)));
    const [coming, swappedFor] = [deleteSetOf(swapped.map(({ from }) => from)), deleteSetOf(swapped.map(({ to }) => to))];
    let last: MoveSpan | undefined;
    for (let item = parts.length ? this.script.body._start : null; item; item = item.right) {
      if (item.countable && (item.deleted ? Y.isDeleted(coming, item.id) : !Y.isDeleted(leaving, item.id))) last = lastOf(item);
      else if (item.deleted) lefts.set(item, last);
    }
    return parts.flatMap(({ from }) => {
      // Formatting follows the text separately. A marker has no position among
      // the characters that a later Undo takes out with deleteCharacters().
      const source = itemOf(from);
      if (!source.countable) return [];
      const way: { char: MoveSpan; to: MoveSpan }[] = [];
      let char: MoveSpan | undefined = from, end = ends.get(String(char));
      while (char && !end) {
        // Scenes that changed places could lead in circles.
        ends.set(String(char), { isMoved: false });
        const { to, live } = follow(this.script, [[char[0], char[1], 1]])[0]!;
        way.push({ char, to });
        char = this.charBefore(to);
        end = live && (!isIn(leaving, to) || isIn(swappedFor, to)) ? { place: to, isMoved: false } : char && ends.get(String(char));
      }
      end ??= { isMoved: false };
      for (const { char, to } of way.reverse()) {
        const item = itemOf(to);
        end = { ...end, isMoved: end.isMoved || isIn(this.taken, char) };
        if (back.has(item) && !isParted(end, lefts.get(item))) end.after = to;
        ends.set(String(char), end);
      }
      const { place, after } = end, left = lefts.get(source);
      return place && isParted(end, left) ? [{ from, place, left, after }] : [];
    });
  }

  private change(state: "undoing" | "redoing", step: Step, pop: () => Step | null) {
    const doc = this.script;
    let done: Step | null = null, changedParentTypes: Y.Transaction["changedParentTypes"] = new Map();
    try {
      // One transaction, so that one Redo takes all of it back.
      this.doc.transact(transaction => {
        changedParentTypes = transaction.changedParentTypes;
        // Yjs splits the text where the spans begin and end, so that each part has either all of it or nothing in a span.
        for (const set of [step.insertions, step.deletions]) Y.iterateDeletedStructs(transaction, set, () => {});
        for (const { from, to } of this.partsOf(step.insertions)) for (const span of [from, to]) Y.iterateDeletedStructs(transaction, deleteSetOf([span]), () => {});
        // Undo the new paragraph without pulling the surviving words back out of the co-writer's scene.
        const own = this.partsOf(step.insertions).filter(part => !part.live || isSame(part) || !leadLine(doc, part.from));
        const wasMoved = (part: Part) => part.live && !isSame(part) && isIn(this.made, part.to);
        const takenOut = deleteSetOf(own.flatMap(({ from, to, live }) => live ? [to] : isIn(step.deletions, from) ? [from] : []));
        // What is in the script already, or was deleted by others where this step put it, doesn't come back.
        const put = deleteSetOf(own.map(({ to }) => to)), stays = step.meta.get(STAYS) as Carried["stays"] | undefined;
        // Of the text of a move that means also what a co-writer had brought back and deleted again.
        const wasDeleted = (part: Part) => isSame(part) || isIn(this.dropped, part.to) || !part.live && !isIn(put, part.to) && (!stays || isIn(this.deleted, part.to));
        const gone = this.partsOf(step.deletions).filter(part => !isIn(step.insertions, part.from) && (wasDeleted(part) || isIn(takenOut, part.to)));
        const led = gone.filter(part => !isSame(part)), swapped = led.filter(part => !wasDeleted(part));
        const back = gone.filter(wasDeleted), returning = step.meta.get(MOVES) === this.moves ? [] : this.returning(back, takenOut, swapped);
        for (const { from } of led) lead(transaction, from);
        // What a move took along goes separately: Yjs would leave its formats, which Redo then doesn't bring back.
        const elsewhere = own.filter(wasMoved);
        // The list of moves stays, and recordMove() adds to it.
        const isList = ({ from: [client, clock] }: Part) => Y.getItem(this.doc.store, Y.createID(client, clock)).parentSub === MOVE_KNOWLEDGE_PREFIX + this.doc.clientID;
        step.insertions = deleteSetOf(own.flatMap(part => wasMoved(part) || isList(part) ? [] : [part.from]));
        step.deletions = deleteSetOf(gone.flatMap(part => isList(part) ? [] : [part.from]));
        const now = (span: MoveSpan) => follow(doc, [span])[0]!.to;
        // What a co-writer changed about a copy stays. What this step did itself goes, and a copy that it deleted has no looks.
        const copies = swapped.filter(({ live }) => live);
        takeBackMarks(doc, step, copies.map(({ to }) => to));
        const follows = keepLooks(doc, copies);
        let away: typeof returning = [];
        recordMove(doc, (_transaction, known) => {
          done = pop() ?? (elsewhere.length ? step : null);
          deleteCharacters(doc, elsewhere.map(({ to }) => to));
          follows();
          if (hasMoved(step) && takeBackMarks(doc, step)) done = step;
          for (const { from, to } of led) lead(transaction, to, from);
          away = returning.filter(({ place, left }) => String(now(place)) !== String(left && now(left)));
          const carried = stays ? [{ stays, chars: deleteSetOf(swapped.map(({ to }) => to)), copy: deleteSetOf(swapped.map(({ from }) => now(from))) }] : [];
          if (!carried.length && !away.length) return;
          const places = new Map(away.map(({ from, place, after = place }) => [String(now(from).slice(0, 2)), now(after)]));
          putInPlace(doc, transaction, straysOf(doc, transaction, carried, places, known).filter(({ place }) => place));
        }, !stays, chars => follow(doc, [...chars, ...away.map(({ from }) => from)])
          .flatMap(({ from, to, live }): Pair[] => live && from[1] < (transaction.beforeState.get(from[0]) ?? 0) ? [[from, to]] : []));
        // A cut may already have followed a move. Undo restores the original and the moved
        // version as the same letters. Other writers can have anchors in either version.
        // Tell them about a move's return to its source too. Another writer may have
        // independently moved and restored some of those same words while offline.
        this.publishRestored(transaction, deleteSetOf([...gone.map(p => p.from), ...back.map(p => p.to)]), swapped.length > 0);
        turnMarks(transaction, this.turned);
        this[state] = true;
      }, this);
    } finally { this[state] = false; }
    if (done) super.emit("stack-item-popped", [{ stackItem: done, type: state === "undoing" ? "undo" : "redo", changedParentTypes, origin: this }, this]);
    return done;
  }
}
