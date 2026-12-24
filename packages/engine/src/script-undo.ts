import * as Y from "yjs";
import type { ScreenplayDoc } from "./doc.ts";
import { applyMarks, keepMarks, movedMarks, transferredMarks } from "./moved-marks.ts";
import {
  deleteSetOf, follow, isIn, lead, linkMoves, MOVE_KNOWLEDGE_PREFIX, moveHistory, newMoves, recordedMoves, recordMove,
  type DeleteSet, type MoveSpan, type Pair, type RecordedMove, type Unwanted,
} from "./move-knowledge.ts";
import { deleteCharacters, putInPlace, straysOf, type Carried } from "./structural-move-conflicts.ts";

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
  private dropped = Y.createDeleteSet();
  /** The characters that moves deleted and those they inserted, also when their records are gone. */
  private taken = Y.createDeleteSet();
  private made = Y.createDeleteSet();
  private moves = 0;
  private shared = false;
  private pendingMarks: ReturnType<typeof transferredMarks> = [];
  /** For each deleted text, by the ID of its first character: the character before it. */
  private readonly before = new Map<string, MoveSpan>();
  private readonly script: ScreenplayDoc;
  /** Puts the steps back that wait while one is undone. */
  private putBack = () => {};

  constructor(script: ScreenplayDoc, options: ConstructorParameters<typeof Y.UndoManager>[1]) {
    super([script.body, script.meta, script.scriptNoteAnchors, script.sceneCopies], options);
    this.script = script;
    this.learn(recordedMoves(script));
    this.doc.on("beforeObserverCalls", this.link);
    this.on("stack-item-added", ({ stackItem }) => { stackItem.meta.set(MOVES, this.moves); });
    // A move directly after typing joins its step.
    for (const name of ["stack-item-added", "stack-item-updated"] as const) this.on(name, ({ stackItem, changedParentTypes }) => {
      const events = (changedParentTypes as Map<unknown, unknown[]>).get(script.meta) as Y.YMapEvent<unknown>[] | undefined;
      if (events?.some(({ keysChanged }) => keysChanged.has(MOVE_KNOWLEDGE_PREFIX + this.doc.clientID))) stackItem.meta.set(STAYS, staysAfter(script, stackItem.insertions));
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
    if (this.shared && transaction.origin === this && this.currStackItem) this.publishRestored(transaction, this.currStackItem);
    const moves = newMoves(this.script, transaction);
    if (moves.length) this.learn(moves);
    const wasDeleted = (char: MoveSpan) => !transaction.local && !isIn(transaction.deleteSet, char)
      && (isIn(this.dropped, char) || [...this.undoStack, ...this.redoStack].some(({ deletions }) => isIn(deletions, char)));
    const unwanted = linkMoves(this.script, transaction, moves, wasDeleted);
    if (moves.length && !transaction.local) this.pendingMarks.push(...transferredMarks(this.script, this.undoStack, moves));
    if (unwanted.length) this.dropped = Y.mergeDeleteSets([this.dropped, deleteSetOf(unwanted.map(([copy]) => copy))]);
    this.unwanted.push(...unwanted);
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, item => {
      if (!(item instanceof Y.Item) || item.parent !== this.script.body || !item.countable || item.redone) return;
      let { left } = item;
      while (left && !(left.countable && (!left.deleted || Y.isDeleted(transaction.deleteSet, left.id)))) left = left.left;
      if (left) this.before.set(`${item.id.client} ${item.id.clock}`, lastOf(left));
    });
  };

  followMarks(): void { applyMarks(this.script, this.pendingMarks.splice(0)); }

  /** Withdraw only this window's isolated move. Its Undo would otherwise erase the surviving copy. */
  withdrawMove(move: RecordedMove): boolean {
    const { clientID, store } = this.doc;
    if (move.mover !== clientID) return false;
    const index = this.undoStack.findIndex(step => step.meta.has(STAYS) && isIn(step.insertions, [clientID, move.at, 1]));
    const spans = this.undoStack[index]?.insertions.clients.get(clientID);
    if (spans?.length !== 1 || spans[0]!.clock !== (move.known.get(clientID) ?? 0)) return false;
    // Follow-up review entries may have joined the step. Another edit must keep its Undo.
    for (let at = move.at + 1; at < spans[0]!.clock + spans[0]!.len; at++) {
      const item = Y.getItem(store, Y.createID(clientID, at));
      if (item.parent !== this.script.meta || !item.parentSub?.startsWith("trackChanges.")) return false;
    }
    this.undoStack.splice(index, 1);
    return true;
  }

  private publishRestored(transaction: Y.Transaction, step: Step): void {
    const { clientID } = this.doc, start = transaction.beforeState.get(clientID) ?? 0;
    const chars: MoveSpan[] = [], copy: MoveSpan[] = [];
    Y.iterateDeletedStructs(transaction, step.deletions, item => {
      if (!(item instanceof Y.Item) || item.parent !== this.script.body || !item.countable || item.redone?.client !== clientID || item.redone.clock < start) return;
      chars.push([item.id.client, item.id.clock, item.length]);
      copy.push([clientID, item.redone.clock, item.length]);
    });
    if (!chars.length) return;
    const sv = btoa(Array.from(Y.encodeStateVector(transaction.beforeState), byte => String.fromCharCode(byte)).join(""));
    const at = Y.getState(this.doc.store, clientID);
    moveHistory(this.script).set(`${MOVE_KNOWLEDGE_PREFIX}${clientID}:${at}`, [{ sv, at, chars, copy, spans: [], restored: true }]);
  }

  override destroy(): void {
    this.doc.off("beforeObserverCalls", this.link);
    super.destroy();
  }

  override undo() { return this.step("undoing", this.undoStack, () => super.undo()); }
  override redo() { return this.step("redoing", this.redoStack, () => super.redo()); }

  /** Yjs says that a step is done when change() is not, so step() does it. */
  override emit(...event: Parameters<Y.UndoManager["emit"]>): void {
    if (event[0] !== "stack-item-popped" || !this.doc._transaction) super.emit(...event);
  }

  private step(state: "undoing" | "redoing", stack: Step[], pop: () => Step | null) {
    let done: Step | null = null;
    // Yjs keeps this after an error, and would then take the next step for done.
    this.currStackItem = null;
    while (!done && stack.length) {
      // Yjs goes on to the next step when there is nothing left of this one.
      const earlier = stack.splice(0, stack.length - 1);
      this.putBack = () => { stack.unshift(...earlier.splice(0)); };
      try {
        const step = stack[0]!;
        done = this.isTouched(step) || movedMarks(step).length ? this.change(state, step, pop) : pop();
      } finally { this.putBack(); }
    }
    return done;
  }

  /** Whether a step is a move, or a move has taken some of it along or parted what it brings back from the text before. */
  private isTouched({ insertions, deletions, meta }: Step): boolean {
    if (meta.has(STAYS)) return true;
    // Text that Undo restored can be in more or fewer pieces since. Yjs takes out one whole piece for each one it was.
    if (this.partsOf(insertions).some(part => !isSame(part) && ![part.from, part.to].every(span => isWhole(this.doc, span)))) return true;
    if (meta.get(MOVES) === this.moves) return false;
    const isTaken = ({ clients }: DeleteSet) => [...clients].some(([client, spans]) =>
      this.taken.clients.get(client)?.some(({ clock, len }) => spans.some(span => span.clock < clock + len && clock < span.clock + span.len)));
    return isTaken(insertions) || isTaken(deletions) || this.returning(this.partsOf(deletions).filter(part => isSame(part) && !isIn(insertions, part.from)), insertions).length > 0;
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
      const { place, after } = end, left = lefts.get(itemOf(from));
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
        const own = this.partsOf(step.insertions), wasMoved = (part: Part) => part.live && !isSame(part) && isIn(this.made, part.to);
        const takenOut = deleteSetOf(own.flatMap(({ from, to, live }) => live ? [to] : isIn(step.deletions, from) ? [from] : []));
        // What is in the script already, or was deleted there by others, doesn't come back.
        const wasDeleted = (part: Part) => isSame(part) || isIn(this.dropped, part.to);
        const gone = this.partsOf(step.deletions).filter(part => !isIn(step.insertions, part.from) && (wasDeleted(part) || isIn(takenOut, part.to)));
        const led = gone.filter(part => !isSame(part)), swapped = led.filter(part => !wasDeleted(part));
        const returning = step.meta.get(MOVES) === this.moves ? [] : this.returning(gone.filter(wasDeleted), takenOut, swapped);
        for (const { from } of led) lead(transaction, from);
        // What a move took along goes separately: Yjs would leave its formats, which Redo then doesn't bring back.
        const elsewhere = own.filter(wasMoved);
        // The list of moves stays, and recordMove() adds to it.
        const marks = movedMarks(step);
        const handled = ({ from: [client, clock] }: Part) => {
          const item = Y.getItem(this.doc.store, Y.createID(client, clock)), format = item.content;
          return item.parentSub === MOVE_KNOWLEDGE_PREFIX + this.doc.clientID ||
            (format instanceof Y.ContentFormat && marks.some(c => format.key in c.marks));
        };
        step.insertions = deleteSetOf(own.flatMap(part => wasMoved(part) || handled(part) ? [] : [part.from]));
        step.deletions = deleteSetOf(gone.flatMap(part => handled(part) ? [] : [part.from]));
        const stays = step.meta.get(STAYS) as Carried["stays"] | undefined, now = (span: MoveSpan) => follow(doc, [span])[0]!.to;
        let away: typeof returning = [];
        recordMove(doc, (_transaction, known) => {
          done = pop() ?? (elsewhere.length ? step : null);
          if (applyMarks(doc, marks, transaction)) done = step;
          // Yjs tidies the formats up after a deletion, and would take the type of the next line for a repetition. It must do so for a
          // co-writer's copy, or directly after a format.
          const plain: Y.Item[] = [], formatted: MoveSpan[] = [];
          Y.iterateDeletedStructs(transaction, deleteSetOf(elsewhere.map(({ to }) => to)), item => {
            if (!(item instanceof Y.Item) || item.deleted) return;
            let { left } = item;
            while (left?.deleted) left = left.left;
            if (item.id.client !== this.doc.clientID || left?.content instanceof Y.ContentFormat && left.content.value !== null) formatted.push([item.id.client, item.id.clock, item.length]);
            else plain.push(item);
          });
          for (const item of plain) item.delete(transaction);
          deleteCharacters(doc, formatted);
          for (const { from, to } of led) lead(transaction, to, from);
          away = returning.filter(({ place, left }) => String(now(place)) !== String(left && now(left)));
          const carried = stays ? [{ stays, chars: deleteSetOf(swapped.map(({ to }) => to)), copy: deleteSetOf(swapped.map(({ from }) => now(from))) }] : [];
          if (!carried.length && !away.length) return;
          const places = new Map(away.map(({ from, place, after = place }) => [String(now(from).slice(0, 2)), now(after)]));
          putInPlace(doc, transaction, straysOf(doc, transaction, carried, places, known).filter(({ place }) => place));
        }, !stays, chars => follow(doc, [...chars, ...away.map(({ from }) => from)])
          .flatMap(({ from, to, live }): Pair[] => live && from[1] < (transaction.beforeState.get(from[0]) ?? 0) ? [[from, to]] : []));
        this[state] = true;
      }, this);
    } finally { this[state] = false; }
    if (done) super.emit("stack-item-popped", [{ stackItem: done, type: state === "undoing" ? "undo" : "redo", changedParentTypes, origin: this }, this]);
    return done;
  }
}
