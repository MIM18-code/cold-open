// The editor draws each paragraph once. In a long script we group the blocks so a browser layout
// after a keystroke only has to visit a short list of siblings. Dual dialogue stays together.
import { paragraphOverrides, type ElementType, type Paragraph, type Run } from "@screenplay/engine";
import { Fragment, Mark, Schema, type Node as PMNode } from "prosemirror-model";

const markSpec = (tag: string, className?: string) => ({
  toDOM: () => [tag, className ? { class: className } : {}, 0] as const,
});

function paragraphStyle(paragraph: Paragraph): string {
  const format = paragraphOverrides(paragraph);
  if (!format) return "";
  const css: string[] = [];
  if (format.align) css.push(`text-align:${format.align}`);
  if (format.left !== undefined && format.right !== undefined && !paragraph.dual) {
    css.push(`--editor-left:${format.left}`, `--editor-width:${format.right - format.left}`);
  }
  if (format.firstIndent !== undefined) css.push(`--editor-first:${format.firstIndent}`);
  if (format.spaceBefore !== undefined) css.push(`--editor-before:${format.spaceBefore}`);
  if (format.spacing !== undefined) css.push(`--editor-spacing:${format.spacing}`);
  return css.join(";");
}

export const schema = new Schema({
  nodes: {
    doc: { content: "(paragraph | dual)+ | group+" },
    group: { content: "(paragraph | dual)+", toDOM: () => ["div", { class: "editor-group" }, 0] },
    dual: {
      content: "column column",
      attrs: { block: { default: "" } },
      isolating: true,
      toDOM: () => ["div", { class: "editor-dual" }, 0],
    },
    column: {
      content: "paragraph*",
      attrs: { side: { default: 1 } },
      isolating: true,
      toDOM: (node) => ["div", { class: `editor-column editor-column-${node.attrs.side}` }, 0],
    },
    paragraph: {
      content: "(text | softBreak)*",
      marks: "_",
      attrs: { id: { default: "" }, type: { default: "action" }, sceneNumber: { default: null }, style: { default: "" }, depth: { default: null } },
      toDOM: (node) => {
        const attrs: Record<string, string> = { class: `editor-p editor-t-${node.attrs.type}`, "data-id": node.attrs.id };
        if (node.attrs.sceneNumber) attrs["data-scene-number"] = node.attrs.sceneNumber;
        if (node.attrs.depth) attrs["data-depth"] = String(node.attrs.depth);
        if (node.attrs.style) attrs.style = node.attrs.style;
        return ["p", attrs, 0];
      },
    },
    softBreak: { inline: true, selectable: false, leafText: () => "\n", toDOM: () => ["br"] },
    text: { inline: true },
  },
  marks: {
    bold: markSpec("strong"),
    italic: markSpec("em"),
    underline: markSpec("u"),
    strikeout: markSpec("s"),
    allCaps: markSpec("span", "editor-allcaps"),
    note: markSpec("span", "editor-note"),
  },
});

const DISPLAY_MARKS = ["bold", "italic", "underline", "strikeout", "allCaps", "note"] as const;
type DisplayMark = (typeof DISPLAY_MARKS)[number];
const markCache = new Map<string, readonly Mark[]>();

function runMarks(run: Run): readonly Mark[] {
  const names = DISPLAY_MARKS.filter((mark) => run[mark]);
  const key = names.join("+");
  let marks = markCache.get(key);
  if (!marks) markCache.set(key, (marks = Mark.setFrom(names.map((name) => schema.mark(name)))));
  return marks;
}

export function paragraphNode(paragraph: Paragraph): PMNode {
  const content: PMNode[] = [];
  for (const run of paragraph.runs) {
    for (const part of run.text.split(/(\n)/)) {
      if (part === "\n") content.push(schema.nodes.softBreak!.create());
      else if (part) content.push(schema.text(part, runMarks(run)));
    }
  }
  return schema.nodes.paragraph!.create({
    id: paragraph.id, type: paragraph.type, sceneNumber: paragraph.sceneNumber ?? null,
    style: paragraphStyle(paragraph), depth: paragraph.depth ?? null,
  }, content);
}

/** Draw a dual-dialogue block as a unit. Its columns always belong to the same group. */
export function topNodes(paragraphs: readonly Paragraph[]): PMNode[] {
  const nodes: PMNode[] = [];
  for (let i = 0; i < paragraphs.length; ) {
    const first = paragraphs[i]!;
    if (!first.dual) {
      nodes.push(paragraphNode(first));
      i++;
      continue;
    }
    let j = i;
    while (j < paragraphs.length && paragraphs[j]!.dual?.block === first.dual.block) j++;
    const group = paragraphs.slice(i, j);
    const column = (side: 1 | 2) => schema.nodes.column!.create({ side }, group.filter((p) => p.dual!.side === side).map(paragraphNode));
    nodes.push(schema.nodes.dual!.create({ block: first.dual.block }, [column(1), column(2)]));
    i = j;
  }
  return nodes;
}

// Grow a group to twice this size before splitting it. A draft that just crossed the threshold
// can lose a few lines without switching the whole drawing back and forth.
const GROUP_SIZE = 96;

function groups(blocks: PMNode[]): Fragment {
  const nodes: PMNode[] = [];
  for (let i = 0; i < blocks.length; ) {
    const end = blocks.length - i < GROUP_SIZE * 1.5 ? blocks.length : i + GROUP_SIZE;
    nodes.push(schema.nodes.group!.create(null, blocks.slice(i, end)));
    i = end;
  }
  return Fragment.from(nodes);
}

export function buildDoc(paragraphs: readonly Paragraph[]): PMNode {
  const blocks = topNodes(paragraphs);
  return schema.nodes.doc!.create(null, paragraphs.length > GROUP_SIZE * 2 ? groups(blocks) : blocks);
}

function paragraphCount(block: PMNode): number {
  return block.type === schema.nodes.dual ? block.child(0).childCount + block.child(1).childCount : 1;
}

/** Positions around [start, end) in one group or a short, ungrouped draft. */
export function topRange(doc: PMNode, start: number, end: number): [from: number, to: number] {
  let from = -1, to = -1, count = 0;
  doc.forEach((child, offset) => {
    if (count === start && from < 0) from = offset;
    if (count === end && to < 0) to = offset;
    count += paragraphCount(child);
  });
  return [from < 0 ? doc.content.size : from, to < 0 ? doc.content.size : to];
}

// Positions relative to an immutable group survive edits in earlier groups. Include both columns
// of dual dialogue. In the engine each paragraph has one leading break instead of two node edges.
interface DrawnParagraph { start: number; node: PMNode }
interface GroupIndex {
  count: number;
  length: number;
  paragraphs: Map<string, DrawnParagraph>;
}
const indexed = new WeakMap<PMNode, GroupIndex>();
function groupIndex(group: PMNode): GroupIndex {
  const known = indexed.get(group);
  if (known) return known;
  const paragraphs = new Map<string, DrawnParagraph>();
  let count = 0, length = 0;
  group.descendants((node, pos) => {
    if (node.type !== schema.nodes.paragraph) return true;
    if (!paragraphs.has(node.attrs.id)) paragraphs.set(node.attrs.id, { start: pos, node });
    count++;
    length += 1 + node.content.size;
    return false;
  });
  const index = { count, length, paragraphs };
  indexed.set(group, index);
  return index;
}

/** An insertion at a boundary belongs to the following group, except at the end of the draft. */
function groupAt(doc: PMNode, index: number) {
  let offset = 0, first = 0, i = 0, group = doc.child(i);
  while (i + 1 < doc.childCount && first + groupIndex(group).count <= index) {
    first += groupIndex(group).count;
    offset += group.nodeSize;
    group = doc.child(++i);
  }
  return { group, offset, first, end: first + groupIndex(group).count };
}

/** In-place edits from the same update can be several scenes apart. Replacing the
 * text between them drops every mapped page break and underline in that passage. */
export function drawingRanges(previous: readonly Paragraph[], next: readonly Paragraph[], from: number, to: number) {
  function collect(gap: number) {
    const ranges: { from: number; to: number }[] = [];
    for (let i = from; i < to; i++) {
      if (previous[i] === next[i]) continue;
      // Leave both columns together, even if an edit adds or removes a dual block.
      let start = i;
      while (continues(previous, start) || continues(next, start)) start--;
      while (continues(previous, i + 1) || continues(next, i + 1)) i++;
      const last = ranges.at(-1);
      if (last && start - last.to < gap) last.to = i + 1;
      else ranges.push({ from: start, to: i + 1 });
      if (gap === 1 && ranges.length > GROUP_SIZE) break;
    }
    return ranges;
  }
  const ranges = collect(1);
  // A bulk replacement can change thousands of alternate lines. Keep intact stretches
  // of a group or more without adding a transaction step for every changed line.
  return ranges.length > GROUP_SIZE ? collect(GROUP_SIZE) : ranges;
}

/** A change within one group keeps all other groups, including on Return and Backspace. */
export function drawingChange(doc: PMNode, next: readonly Paragraph[], start: number, end: number, tail: number) {
  const newEnd = next.length - tail;
  const grouped = doc.firstChild?.type === schema.nodes.group;
  if (grouped ? next.length <= GROUP_SIZE : next.length > GROUP_SIZE * 2) {
    return { from: 0, to: doc.content.size, after: buildDoc(next).content };
  }
  let parent = doc, offset = 0, first = 0;
  if (grouped) {
    const left = groupAt(doc, start);
    const size = left.end - left.first + newEnd - end;
    if (end > left.end || size <= 0 || (newEnd > end && size > GROUP_SIZE * 2)) {
      const right = end <= left.end ? left : groupAt(doc, end - 1);
      const blocks = topNodes(next.slice(left.first, newEnd + right.end - end));
      return { from: left.offset, to: right.offset + right.group.nodeSize, after: groups(blocks) };
    }
    parent = left.group;
    offset = left.offset + 1;
    first = left.first;
  }
  const [from, to] = topRange(parent, start - first, end - first);
  return { from: offset + from, to: offset + to, after: Fragment.from(topNodes(next.slice(start, newEnd))) };
}

/** Whether a paragraph is in the same dual-dialogue block as the one before it. */
export const continues = (list: readonly Paragraph[], i: number): boolean =>
  i > 0 && i < list.length && !!list[i]!.dual && list[i]!.dual?.block === list[i - 1]!.dual?.block;

/**
 * If `next` is `previous` with two neighboring blocks in the other order and nothing else different, the shorter block's
 * place in `previous`. The engine hands out the same object for a paragraph until it changes, so this compares objects.
 */
export function movedBlock(previous: readonly Paragraph[], next: readonly Paragraph[]): [start: number, end: number] | null {
  if (previous.length !== next.length) return null;
  let start = 0, end = previous.length;
  while (start < end && previous[start] === next[start]) start++;
  while (end > start && previous[end - 1] === next[end - 1]) end--;
  if (start === end) return null;
  const first = next.indexOf(previous[start]!, start) - start;
  if (first <= 0 || start + first >= end) return null;
  // `first` paragraphs of the second block now come before the first block.
  const cut = end - first;
  for (let i = start; i < end; i++) if (next[i < cut ? i + first : i - cut + start] !== previous[i]) return null;
  // Dual dialogue is drawn as one node, so no block may start or end inside one.
  if ([start, cut, end].some((i) => continues(previous, i)) || [start, start + first, end].some((i) => continues(next, i))) return null;
  return cut - start <= first ? [start, cut] : [cut, end];
}

/** Whether two engine paragraphs draw the same. */
export function sameDisplay(a: Paragraph, b: Paragraph): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.type !== b.type || a.sceneNumber !== b.sceneNumber || a.alignment !== b.alignment || a.depth !== b.depth) return false;
  if (a.fdx?.attrs !== b.fdx?.attrs && paragraphStyle(a) !== paragraphStyle(b)) return false;
  if (a.dual?.block !== b.dual?.block || a.dual?.side !== b.dual?.side || a.runs.length !== b.runs.length) return false;
  return a.runs.every((run, i) => {
    const other = b.runs[i]!;
    return run.text === other.text && DISPLAY_MARKS.every((mark: DisplayMark) => !run[mark] === !other[mark]);
  });
}

/** One lookup for a caret or a collaborator. Page breaks and other bulk decorations use the full map. */
export function paragraphStart(doc: PMNode, id: string): number | undefined {
  if (doc.firstChild?.type !== schema.nodes.group) return groupIndex(doc).paragraphs.get(id)?.start;
  let offset = 1;
  for (let i = 0; i < doc.childCount; i++) {
    const group = doc.child(i), pos = groupIndex(group).paragraphs.get(id)?.start;
    if (pos !== undefined) return offset + pos;
    offset += group.nodeSize;
  }
}

/** Keep the paragraph alongside its start so drawing thousands of marks
 * does not have to walk back down the tree for each one. */
export function paragraphPositions(doc: PMNode): ReadonlyMap<string, DrawnParagraph> {
  return groupIndex(doc).paragraphs;
}

/**
 * The engine body offset of a document position: every paragraph counts as one line break plus its text,
 * the same as the ScreenplayDoc's Y.Text. A position between paragraphs reads as the next paragraph's
 * line break. Valid while the drawing matches the engine (dual columns drawn in engine order).
 */
export function bodyIndexOf(doc: PMNode, pos: number): number {
  let index = 0;
  let result = -1;
  doc.descendants((node, start) => {
    if (result >= 0) return false;
    if (node.type === schema.nodes.group && start + node.nodeSize <= pos) {
      index += groupIndex(node).length;
      return false;
    }
    if (node.type !== schema.nodes.paragraph) return true;
    if (pos <= start) result = index;
    else if (pos < start + node.nodeSize) result = index + 1 + (pos - start - 1);
    else index += 1 + node.content.size;
    return false;
  });
  return result >= 0 ? result : index;
}

/** One unit of script content between two document positions: a character, or the line break that starts a paragraph. */
export type Token = { char: string; marks: string } | { type: ElementType };

export function tokensBetween(doc: PMNode, from: number, to: number): Token[] {
  const tokens: Token[] = [];
  if (to <= from) return tokens;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type !== schema.nodes.paragraph) return true;
    if (pos >= from && pos < to) tokens.push({ type: node.attrs.type });
    node.forEach((child, offset) => {
      const start = pos + 1 + offset;
      const a = Math.max(start, from), b = Math.min(start + child.nodeSize, to);
      if (b <= a) return;
      const marks = child.marks.map((mark) => mark.type.name).sort().join("+");
      if (child.isText) for (let i = a - start; i < b - start; i++) tokens.push({ char: child.text![i]!, marks });
      else tokens.push({ char: "\n", marks });
    });
    return false;
  });
  return tokens;
}

export function sameToken(a: Token, b: Token): boolean {
  if ("type" in a) return "type" in b && a.type === b.type;
  return "char" in b && a.char === b.char && a.marks === b.marks;
}
