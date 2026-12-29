// A tracked move is one record, and it holds no text: rejecting it moves the scene, as it is now, back. A pending
// deletion keeps its place in the order of the script, so a deleted scene still counts as a neighbor of the others.
import { isOmitted, moveParagraphs, newId, plainText, type Paragraph, type ScreenplayDoc } from "@screenplay/engine";

import { HOME, SETTLED, textAt, trace } from "./original.ts";
import { absorbLead, CHANGED, edits, finish, forget, retie, split, tie, tiedTo, type Change, type Located } from "./model.ts";

export const MOVE = "trackChanges.move.";
/** What others made of a move. A key of its own, as someone may be deciding the move at that moment. */
export const ORDER = "trackChanges.moveOrder.";

export interface Move {
  id: string;
  revision: string;
  author: string;
  /** The writer approved this proposal in the AI Apps panel. No client details are saved. */
  proposedBy?: "ai-apps";
  sessionId: string;
  time: number;
  /** The paragraphs that moved, in order. The first is the scene heading or the section title. */
  ids: string[];
  /** What sceneOrder() listed before this move. Kept up to date when another move is made, accepted or rejected. */
  order: string[];
  /** The scene it was put before. Its lines don't become part of what moved when they lose their own heading. */
  followed: string[];
}

// Scope the source to the synchronous move, including its tracking listener.
// The next manual move, even of the same scene, belongs to the writer alone.
const suggested = new WeakSet<ScreenplayDoc>();
export function withMoveSuggestion<T>(doc: ScreenplayDoc, apply: () => T): T {
  suggested.add(doc);
  try { return apply(); }
  finally { suggested.delete(doc); }
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === "string");

/** The pending moves, oldest first. */
export function moves(doc: ScreenplayDoc): Move[] {
  const list: Move[] = [];
  doc.meta.forEach((value, key) => {
    const m = value as Move | null;
    if (key.startsWith(MOVE) && m && typeof m === "object" && key === MOVE + m.id && strings([m.revision, m.author, m.sessionId]) &&
      Number.isFinite(m.time) && strings(m.ids) && strings(m.order) && strings(m.followed) && m.order.includes(m.ids[0]!)) {
      const now = doc.meta.get(ORDER + m.id) as Move & { of: string } | undefined;
      const { revision, ids, order } = now?.of === m.revision && typeof now.revision === "string" && strings(now.ids) && strings(now.order) && now.order.includes(now.ids[0]!) ? now : m;
      list.push({ ...m, revision, ids, order });
    }
  });
  return list.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1));
}

const write = (doc: ScreenplayDoc, { id, ids, order }: Move) => doc.meta.set(ORDER + id, { of: (doc.meta.get(MOVE + id) as Move).revision, revision: newId(), ids, order });
/** The headings a move took along. */
const headings = (move: Move) => { const known = new Set(move.order); return move.ids.filter(id => known.has(id)); };

/** A heading and the paragraphs under it that a move took along. */
function under(move: Move, heading: string): string[] {
  const known = new Set(move.order), rest = move.ids.slice(move.ids.indexOf(heading)), end = rest.findIndex((id, i) => i > 0 && known.has(id));
  return rest.slice(0, end < 0 ? undefined : end);
}

/** Moves as the review lists them. The heading is looked up, not the order of the script, so this is cheap on every key press. */
export function movedScenes(doc: ScreenplayDoc, list: readonly Change[], label?: (p: Paragraph) => string): Change[] {
  const pending = moves(doc);
  if (!pending.length) return [];
  const removed = new Map(list.flatMap(c => c.removed.paragraphs.map(p => [p.id, { p, place: { range: c.range, inside: c.inside } }] as const)));
  const line = (id: string) => doc.has(id) ? doc.paragraph(id) : removed.get(id)?.p;
  const text = (id: string) => { const p = line(id); return p && (label ? label(p) : plainText(p.runs)); };
  return pending.flatMap(move => {
    const first = move.ids.find(id => doc.has(id)) ?? move.ids.find(id => removed.has(id));
    if (!first) return [];
    const taken = new Set(move.ids), at = doc.has(first) ? doc.range(first).start : undefined;
    const after = move.order.slice(0, move.order.indexOf(move.ids[0]!)).findLast(id => !taken.has(id) && isHeading(line(id)));
    return [{
      id: move.id, revision: move.revision, author: move.author, sessionId: move.sessionId, time: move.time,
      added: "", removed: { runs: [], paragraphs: [] }, breaks: [], start: [], end: [], paragraphId: first,
      ...(at === undefined ? removed.get(first)!.place : { range: { from: at, to: at } }),
      move: { ...(move.proposedBy === "ai-apps" ? { proposedBy: move.proposedBy } : {}), headings: headings(move).filter((id, i) => !i || isHeading(line(id))).map(text).filter(t => t !== undefined), after: after && text(after) },
    }];
  });
}

/** One paragraph of the script, or a deleted one that is under review. A deletion of words alone has a line without an ID. */
interface Line { id?: string; type?: Paragraph["type"]; live: boolean; edit?: Located }

const marker = (doc: ScreenplayDoc, id: string) => doc.range(id).start - 1;
const textOf = (doc: ScreenplayDoc, first: string, last: string) => textAt(doc, marker(doc, first), doc.range(last).end - marker(doc, first));

function script(doc: ScreenplayDoc, list: readonly Located[]): Line[] {
  const all: Line[] = [], after = new Map<string, Line[]>();
  let next = 0;
  const deletedUpTo = (index: number) => {
    for (; next < list.length && list[next]!.range.from <= index; next++) {
      const edit = list[next]!, gone = edit.removed.paragraphs.filter(p => !doc.has(p.id));
      if (edit.removed.runs.length ? gone.length || !edit.added || edit.added.startsWith("\n") : !gone.length && !edit.added) all.push({ live: false, edit });
      // A line that is back in the script keeps the deleted ones after it.
      let above = all;
      for (const { id, type } of edit.removed.paragraphs) {
        if (doc.has(id)) after.set(id, above = []);
        else above.push({ id, type, live: false, edit });
      }
    }
  };
  for (const { id, type } of doc.paragraphs()) {
    deletedUpTo(marker(doc, id));
    all.push({ id, type, live: true }, ...after.get(id) ?? []);
  }
  deletedUpTo(Infinity);
  return all;
}

export const isHeading = (line?: { type?: Paragraph["type"] }) =>
  line?.type === "sceneHeading" || line?.type === "section" || line?.type === "newAct" || line?.type === "endOfAct";
/** Inside a line rather than between two. */
const midLine = (doc: ScreenplayDoc, index: number) => {
  const at = index > 0 && doc.positionAt(index);
  return !!at && index > marker(doc, at.paragraphId) && index < doc.range(at.paragraphId).end;
};

interface Block { key: string; own: boolean; lines: Line[] }

/** The script as scenes and sections. What a move took along is its `own`, with the lines written in it since. */
function blocks(doc: ScreenplayDoc, all: readonly Line[], list: readonly Located[], move: Move): Block[] {
  const known = new Set(move.order), under = new Map<string, string>();
  let heading = "";
  for (const id of move.ids) under.set(id, heading = known.has(id) ? id : heading);
  const act = all.some(line => line.id === move.ids[0] && line.type === "section");
  const result: Block[] = [{ key: "", own: false, lines: [] }], followed = new Set(move.followed);
  let above = "";
  all.forEach((line, i) => {
    // Words that are left of a deleted line are still in what moved.
    const id = line.id ?? (midLine(doc, line.edit!.range.from) ? "" : line.edit!.paragraphId);
    const last = result.at(-1)!, own = under.has(id), heads = isHeading(line) || known.has(line.id ?? "");
    if (!last.own) above = last.key;
    let starts = heads || (last.own ? followed.has(line.id ?? "") : own);
    if (starts && last.own && !own && !known.has(line.id!)) {
      // A new heading stays with what moved when moved text follows it, or when it was put in the middle of a line or for one of its scenes.
      const next = all.slice(i + 1).find(l => known.has(l.id ?? "") || under.has(l.id ?? ""));
      const at = line.live ? marker(doc, line.id!) : 0;
      starts = !under.has(next?.id ?? "") && !(act && line.type !== "section") &&
        !list.some(({ range: { from, to }, removed }) => line.live && from <= at && at < to && (midLine(doc, to) || removed.paragraphs.some(p => under.has(p.id))));
    }
    if (starts) result.push({ key: under.get(id) || (heads ? line.id! : above), own, lines: [] });
    result.at(-1)!.lines.push(line);
  });
  return result;
}
const keys = (list: readonly Block[]) => [...new Set(list.map(block => block.key))].filter(Boolean);

/** The lines that are new, with the ones that stand for omitted scenes. The end of a line that was split is not. */
const addedLines = (doc: ScreenplayDoc, list: readonly Located[]) => new Set([...doc.paragraphs().filter(isOmitted).map(p => p.id),
  ...list.flatMap(({ breaks, range }) => breaks.filter(id => doc.range(id).end <= range.to))]);

/** The headings, what pending moves list, and the first line under a section title or a deleted heading, as a scene can be
 * put above it, or under an added heading, as it was in another scene. */
function sceneOrder(doc: ScreenplayDoc, lines: readonly Line[], list: readonly Located[], pending: readonly Move[]): string[] {
  const known = new Set(pending.flatMap(move => move.order)), added = addedLines(doc, list);
  let above: Line | undefined;
  return lines.flatMap(line => {
    const { id, type } = line;
    if (!id) return [];
    if (isHeading(line)) above = type === "section" || !line.live || added.has(id) ? line : undefined;
    const first = above && above !== line && (line.live || above.live) && !added.has(id) && !(above.type === "section" && (type === "synopsis" || type === "note"));
    if (first) above = undefined;
    return isHeading(line) || first || known.has(id) ? id : [];
  });
}

/** `list` with what is new in `sequence`, each after the one before it there. */
function withNew(list: readonly string[], sequence: readonly string[]): string[] {
  const result = [...list];
  sequence.forEach((id, i) => { if (!result.includes(id)) result.splice(i && result.indexOf(sequence[i - 1]!) + 1, 0, id); });
  return result;
}

/**
 * `order` with the scenes in `moving` where they have the least weight of others on the wrong side of them, going by
 * `reference`, and next to one that has weight. A new scene stays with the one before it, which it may be a part of.
 */
function place(order: readonly string[], moving: ReadonlySet<string>, reference: readonly string[], weight: (id: string, other: string) => number): string[] {
  const rank = new Map(reference.map((id, i) => [id, i])), present = new Set(order);
  const chosen = reference.filter(id => moving.has(id) && present.has(id)), taken = new Set(chosen);
  const result = order.filter(id => !taken.has(id));
  for (const id of chosen) {
    let wrong = 0, best = Infinity, at = 0, last = 0;
    for (let i = 0; i <= result.length; i++) {
      const other = result[i], r = other === undefined ? -1 : rank.get(other);
      if (r === undefined) continue;
      const next = other === undefined ? 0 : weight(id, other) * (r < rank.get(id)! ? -1 : 1);
      if ((last || next) && wrong <= best) [best, at] = [wrong, i];
      wrong += last = next;
    }
    result.splice(at, 0, id);
  }
  return result;
}
/** One scene of this weight counts for more than all the others together. */
const HEAVY = 1e6;

/**
 * The order of the script without one pending move, and the order before each move made after it. Those are gone
 * through again: a scene that was moved into an act, and went along when the act moved, no longer does.
 */
function without(move: Move, pending: readonly Move[], current: readonly string[], added: ReadonlySet<string>): { order: string[]; later: Move[] } {
  const own = new Set(move.ids), elsewhere = new Set(pending.flatMap(m => m === move ? [] : m.ids));
  let order = move.order, along = new Set<string>();
  const later: Move[] = [];
  for (const next of [...pending.slice(pending.indexOf(move) + 1), undefined]) {
    // Moved again on its own: it stays where the later move put it.
    const again = [...along].every(id => own.has(id));
    const state = next?.order ?? current, moving = new Set(state.filter(id => own.has(id) && !(again && along.has(id))));
    // All that is different between the two orders is where the move between them put its scenes.
    order = place(state, moving, order, (id, other) => along.has(id) !== along.has(other) ? along.has(id) ? 0 : 1
      : along.has(id) || own.has(other) || !elsewhere.has(other) && !added.has(other) ? HEAVY : 1e3);
    if (!next) break;
    // A scene that this move put among the ones that moved together was not one of them, and one it took out was.
    const taken = new Set(headings(next)), among = (id: string) => taken.has(id) && (own.has(next.ids[0]!) || !own.has(id));
    along = new Set(order.slice(order.findIndex(among), order.findLastIndex(among) + 1).filter(id => taken.has(id) || own.has(id)));
    later.push({ ...next, order, ids: along.size === taken.size ? next.ids : [...along].flatMap(id => under(taken.has(id) ? next : move, id)) });
  }
  return { order, later };
}

/**
 * Get every pending change in and beside the lines of the script ready for another order of them. What it returns puts
 * the changes in their new places once the text has moved.
 */
function arrange(doc: ScreenplayDoc, all: Change[], list: Located[], lines: Line[], next: Line[]): () => void {
  const after = new Map(next.map((line, i) => [line, next[i + 1]]));
  // A change that covers lines which part becomes one change for each.
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1]!, b = lines[i]!;
    if (after.get(a) === b) continue;
    const at = b.live ? marker(doc, b.id!) : -1;
    // What is left of the scene is part of a line in another one. The deletion has to be decided first.
    const start = b.edit?.range.from ?? -1, end = midLine(doc, start) ? doc.range(doc.positionAt(start)!.paragraphId).end : -1;
    if (end > (b.edit?.range.to ?? end)) throw new Error(CHANGED);
    const whole = end >= 0 ? b.edit : a.edit && (a.edit === b.edit || a.edit.range.from < a.edit.range.to && a.edit.range.from === at) ? a.edit
      : list.find(({ range }) => range.from < at && at < range.to);
    if (!whole) continue;
    const parts = split(doc, whole, whole === b.edit ? whole.removed.paragraphs.findIndex(p => p.id === b.id) : Infinity, Math.max(0, (b.live ? at : end) - whole.range.from));
    list.splice(list.indexOf(whole), 1, ...parts);
    all.splice(all.indexOf(whole), 1, ...parts);
    lines.forEach((line, j) => { if (line.edit === whole) line.edit = parts[j < i ? 0 : 1]; });
  }
  /** Follows the character at an index. */
  const follow = (index: number) => {
    const { paragraphId } = doc.positionAt(index + 1)!, offset = index - marker(doc, paragraphId);
    return () => marker(doc, paragraphId) + offset;
  };
  const between = new Set(list.filter(({ range: { from, to } }) => from === to && !midLine(doc, from)));
  const inside = list.filter(edit => !between.has(edit)).map(edit => ({ edit, at: follow(edit.range.from) }));
  const loose = all.filter(edit => !edit.range).map(edit => ({ edit, ends: tiedTo(doc, edit, follow) }));
  return () => {
    const placed = inside.map(({ edit, at }) => ({ edit, from: at(), to: at() + edit.range.to - edit.range.from }));
    let end = 0;
    for (const line of next) {
      if (line.live) end = doc.range(line.id!).end;
      else if (between.delete(line.edit!)) placed.push({ edit: line.edit!, from: end, to: end });
    }
    // Deletions with no text between them stay in the order they were just listed in.
    tie(doc, placed.sort((a, b) => a.from - b.from || a.to - b.to));
    for (const { edit, ends } of loose) retie(doc, edit, ends());
  };
}

const located = (all: readonly Change[]) => all.filter((c): c is Located => !!c.range);

/** Drop the moves with nothing left to move, and the ones whose scenes are home again. */
function tidy(doc: ScreenplayDoc): void {
  let pending = moves(doc);
  const all = edits(doc), list = located(all), lines = script(doc, list), hidden = new Set(all.flatMap(c => c.range || c.kept ? [] : c.removed.paragraphs.map(p => p.id)));
  for (let i = 0; i < pending.length;) {
    const move = pending[i++]!, parts = blocks(doc, lines, list, move), current = keys(parts), others = new Set(pending.flatMap(m => m === move ? [] : m.ids));
    const { order, later } = without(move, pending, current, addedLines(doc, list));
    // One whose heading is gone is kept while a later move doesn't know of it.
    if ([current, ...later.map(m => m.order)].some(ids => !ids.includes(move.ids[0]!)) && parts.some(part => part.own)) continue;
    if (move.ids.some(own => hidden.has(own)) || parts.some(part => part.own) && (move.ids.some(own => others.has(own)) || order.join() !== current.join())) continue;
    forget(doc, move.id);
    for (const m of later) write(doc, m);
    pending = [...pending.slice(0, --i), ...later];
  }
}

/** Scenes that are where they are for good, in `current`, are there for the other pending moves too. */
function settle(doc: ScreenplayDoc, gone: readonly string[], current: readonly string[], pending: readonly Move[], isOlder: (move: Move) => boolean): void {
  // An older move of a scene is over, unless the scene only went along in an act.
  const act = doc.has(gone[0]!) && doc.paragraph(gone[0]!).type === "section", along = ([first]: string[]) => act && first !== gone[0] && gone.includes(first!);
  const rest = pending.map(move => isOlder(move) && !along(move.ids) ? move.ids.filter(id => !gone.includes(id)) : move.ids), elsewhere = new Set(rest.flat());
  pending.forEach((move, i) => {
    const ids = rest[i]!, order = place(move.order, new Set(gone.filter(id => !ids.includes(id))), current, (_, other) => gone.includes(other) || !elsewhere.has(other) ? HEAVY : 1);
    if (!move.order.includes(ids[0]!)) forget(doc, move.id);
    else if (ids.length !== move.ids.length || order.join() !== move.order.join()) write(doc, { ...move, ids, order });
  });
}

/** The pending moves get to know what was written since, and take along what is in their scenes. */
export function learn(doc: ScreenplayDoc, list = located(edits(doc)), lines = script(doc, list)): Move[] {
  const pending = moves(doc), current = sceneOrder(doc, lines, list, pending);
  return pending.map(move => {
    const own = blocks(doc, lines, list, move).flatMap(part => part.own ? part.lines.map(line => line.id) : []);
    const ids = withNew(move.ids, own.filter(id => id !== undefined && (move.ids.includes(id) || current.includes(id))) as string[]);
    const order = [false, true].reduce((all, taken) => withNew(all, current.filter(id => ids.includes(id) === taken)), move.order);
    if (order.length > move.order.length || ids.length > move.ids.length) write(doc, move = { ...move, order, ids });
    return move;
  });
}

/** Called before the engine moves paragraphs. With a writer the move is recorded. What it returns runs after the move. */
export function followMove(doc: ScreenplayDoc, ranges: readonly [number, number][], anchor: number, writer?: Pick<Move, "author" | "sessionId" | "proposedBy">): (() => void) | undefined {
  if (writer && suggested.has(doc)) writer = { ...writer, proposedBy: "ai-apps" };
  absorbLead(doc);
  const all = edits(doc);
  let pending = moves(doc);
  if (!writer && !all.length && !pending.length) return;
  const list = located(all), lines = script(doc, list), paragraphs = doc.paragraphs();
  const rangeOf = (index: number) => ranges.findIndex(([start, end]) => index >= start && index < end);
  // Deleted text goes along up to the first deleted heading after the scene. A new heading goes with the one it replaced.
  let count = 0, heading = false;
  const taken: Line[][] = ranges.map(() => []);
  const goes = new Set<Line>();
  lines.forEach(line => {
    const before = rangeOf(count - 1), next = rangeOf(count);
    let range = next;
    if (line.live) { count++; heading = false; }
    else {
      const { from, to } = line.edit!.range, inLine = midLine(doc, from);
      heading ||= isHeading(line) && !inLine;
      range = inLine || !heading ? before : from < to || before === next ? next : -1;
    }
    if (range >= 0) { taken[range]!.push(line); goes.add(line); }
  });
  let target = anchor < paragraphs.length ? lines.findIndex(line => line.live && line.id === paragraphs[anchor]!.id) : lines.length;
  // Before a scene and the line that replaced it (OMITTED), not between them.
  const { edit } = lines[target - 1] ?? {}, replaced = lines.findIndex(line => line.edit === edit && isHeading(line));
  if (edit && target < lines.length && replaced >= 0 && edit.range.from < edit.range.to && edit.range.from === marker(doc, lines[target]!.id!)) target = replaced;
  const next = [...lines.slice(0, target).filter(line => !goes.has(line)), ...taken.flat(), ...lines.slice(target).filter(line => !goes.has(line))];
  const current = sceneOrder(doc, lines, list, pending), added = addedLines(doc, list);
  pending = learn(doc, list, lines);
  const done = arrange(doc, all, list, lines, next);
  const texts = ranges.map(([start, end]) => textOf(doc, paragraphs[start]!.id, paragraphs[end - 1]!.id));
  return () => {
    done();
    const ids = taken.map(part => part.flatMap(line => line.id ?? []));
    const rest = next.slice(next.indexOf(taken.at(-1)!.at(-1)!) + 1), end = rest.findIndex((line, i) => i > 0 && isHeading(line));
    const followed = rest.slice(0, end < 0 ? undefined : end).flatMap(line => line.id ?? []);
    ranges.forEach(([start], i) => trace(doc, texts[i]!, marker(doc, paragraphs[start]!.id), HOME));
    if (!writer) {
      doc.meta.set(SETTLED, true);
      settle(doc, ids.flat(), sceneOrder(doc, next, list, pending), pending, () => true);
    }
    let order = current;
    if (writer) for (const [i, moved] of ids.entries()) {
      const known = new Set(order), scenes = moved.filter(id => known.has(id)).join(), left = new Set(next.flatMap(line => moved.includes(line.id!) ? [] : line.id ?? []));
      // The whole scene moved again in the same sitting: one move, from where it was first.
      const again = pending.find(m => m.sessionId === writer.sessionId && m.author === writer.author && m.proposedBy === writer.proposedBy && headings(m).join() === scenes && !m.ids.some(id => left.has(id)));
      if (again) {
        const back = without(again, pending, order, added);
        order = back.order;
        for (const move of back.later) write(doc, move);
        pending = [...pending.slice(0, pending.indexOf(again)), ...back.later];
      }
      const move: Move = { ...writer, id: again?.id ?? newId(), revision: newId(), time: Math.max(Date.now(), (pending.at(-1)?.time ?? 0) + 1), ids: moved, order, followed };
      doc.meta.set(MOVE + move.id, move);
      pending.push(move);
    }
    tidy(doc);
    finish(doc);
  };
}

/** Accept a move, which leaves the script as it is, or put its scenes back where they came from. */
export function decideMove(doc: ScreenplayDoc, id: string, decision: "accept" | "reject"): void {
  const pending = moves(doc), move = pending.find(m => m.id === id);
  if (!move) return;
  absorbLead(doc);
  const all = edits(doc), list = located(all), lines = script(doc, list);
  const parts = blocks(doc, lines, list, move), current = keys(parts);
  if (decision === "accept") {
    doc.meta.set(SETTLED, true);
    settle(doc, move.ids, current, pending.filter(m => m !== move), m => pending.indexOf(m) < pending.indexOf(move));
  } else {
    const own = new Set(parts.flatMap(part => part.own ? part.lines : []));
    const { order, later } = without(move, pending, current, addedLines(doc, list));
    for (const m of later) write(doc, m);
    if (order.join() !== current.join()) {
      const next = ["", ...order].flatMap(key => parts.filter(part => part.key === key)).flatMap(part => part.lines);
      const live = next.filter(line => line.live);
      const done = arrange(doc, all, list, lines, next);
      for (let end = live.length; end > 0; end--) {
        const last = end;
        while (end > 1 && own.has(live[end - 1]!) && own.has(live[end - 2]!) && doc.indexOf(live[end - 2]!.id!) + 1 === doc.indexOf(live[end - 1]!.id!)) end--;
        if (!own.has(live[end - 1]!)) continue;
        const [from, to] = [live[end - 1]!.id!, live[last - 1]!.id!], text = textOf(doc, from, to);
        if (moveParagraphs(doc, from, to, live[last]?.id ?? null)) trace(doc, text, marker(doc, from), HOME);
      }
      done();
    }
  }
  forget(doc, id);
  tidy(doc);
}
