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
