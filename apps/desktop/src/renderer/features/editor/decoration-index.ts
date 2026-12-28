// ProseMirror asks a decoration set for the decorations inside every top-level node each time it draws, and
// DecorationSet.forChild looks through the whole list from the start for each one. With a feature-length script and a
// few hundred page breaks and marks, that was the most expensive part of our own work on a key press.
import type { Node as PMNode } from "prosemirror-model";
import { DecorationSet, type Decoration } from "prosemirror-view";

/** What a set keeps: decorations between the nodes, and [from, to, set] in a row for each node that has some inside. */
interface Inside { local?: unknown; children?: unknown }

const FEW = 20;

/**
 * Give a set that is about to be drawn a map from each node's position to the set inside it. forChild answers exactly as
 * before, from only the decorations that can concern the node: its own, and inline ones across several nodes (a
 * co-writer's long selection). A set this does not recognize, or a short one, is left as it is.
 */
export function indexDecorations(set: DecorationSet): DecorationSet {
  const { local, children } = set as unknown as Inside;
  if (Object.hasOwn(set, "forChild") || !Object.isExtensible(set)) return set;
  if (!Array.isArray(local) || !Array.isArray(children) || local.length + children.length / 3 < FEW) return set;
  const across = (local as (Decoration & { inline?: boolean })[]).filter(({ inline }) => inline !== false);
  const inside = new Map<number, DecorationSet>();
  for (let i = 0; i < children.length; i += 3) {
    if (typeof children[i] !== "number" || !(children[i + 2] instanceof DecorationSet)) return set;
    inside.set(children[i], children[i + 2]);
  }
  const forChild = (offset: number, node: PMNode) => {
    const own = inside.get(offset), part: Inside = { local: across, children: own ? [offset, 0, own] : [] };
    return DecorationSet.prototype.forChild.call(part as DecorationSet, offset, node);
  };
  return Object.defineProperty(set, "forChild", { value: forChild });
}

export interface DecorationBatch {
  source: string;
  remove: DecorationSet;
  add: DecorationSet;
}

// A long writing session can leave thousands of new underlines for the first idle check.
const MARKS_PER_BATCH = 192;

/** Keep unchanged parts of the decoration tree. Replacing every underline after one edit
 * makes ProseMirror compare thousands of equal decorations again on each subsequent key.
 * Decorations at the same position keep their order, including overlapping marks and widgets. */
export function replaceSource(doc: PMNode, set: DecorationSet, source: string, next: Decoration[], queue?: DecorationBatch[]): DecorationSet {
  const current = set.find(undefined, undefined, spec => spec.source === source);
  if (!queue || current.length + next.length <= MARKS_PER_BATCH) {
    if (!current.length) return set.add(doc, next);
    if (!next.length) return set.remove(current);
  }

  const positions = new Map<number, { before: Decoration[]; after: Decoration[] }>();
  function at(start: number) {
    let group = positions.get(start);
    if (!group) positions.set(start, group = { before: [], after: [] });
    return group;
  }
  for (const d of current) at(d.from).before.push(d);
  for (const d of next) at(d.from).after.push(d);

  // Use ProseMirror's own comparison (including widget keys and callback identity).
  // Versions without it fall back to replacing the decorations.
  type Comparable = Decoration & { eq?(other: Decoration): boolean };
  let remove: Decoration[] = [], add: Decoration[] = [];
  const enqueue = () => {
    queue!.push({ source, remove: DecorationSet.create(doc, remove), add: DecorationSet.create(doc, add) });
    remove = [];
    add = [];
  };
  let deferred = false;
  for (const { before, after } of positions.values()) {
    // ProseMirror puts the shorter range first at a shared start. A replacement
    // draws the new word before its one-character gap. Keep ties in click order.
    if (after.length > 1) after.sort((a, b) => a.to - b.to);
    if (before.length === after.length && before.every((d: Comparable, i) => d.eq?.(after[i]!))) continue;
    // A removal and its replacement belong in the same paint, even at the batch boundary.
    if (queue && remove.length + add.length >= MARKS_PER_BATCH) {
      enqueue();
      deferred = true;
    }
    for (const d of before) remove.push(d);
    for (const d of after) add.push(d);
  }
  if (!deferred) return set.remove(remove).add(doc, add);
  enqueue();
  return set;
}
