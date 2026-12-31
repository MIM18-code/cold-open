// Two versions of a scene side by side: which lines go together, and which are different.
import { plainText, type Paragraph } from "@screenplay/engine";

const textOf = (line: Paragraph) => plainText(line.runs);
const content = ({ id: _id, sceneId: _scene, sceneNumber: _number, ...line }: Paragraph) => JSON.stringify(line);

/** The lines that go together, in order: the headings, then lines that read the same, then lines of the same type between those. */
export function pairLines(a: readonly Paragraph[], b: readonly Paragraph[]): [number, number][] {
  const same = (i: number, j: number) => a[i]!.type === b[j]!.type && textOf(a[i]!) === textOf(b[j]!);
  let from = 1, endA = a.length, endB = b.length;
  while (from < endA && from < endB && same(from, from)) from++;
  while (endA > from && endB > from && same(endA - 1, endB - 1)) { endA--; endB--; }
  const fixed: [number, number][] = [];
  const width = endB - from + 1, long = new Uint32Array((endA - from + 1) * width);
  const at = (i: number, j: number) => long[(i - from) * width + j - from]!;
  for (let i = endA - 1; i >= from; i--) for (let j = endB - 1; j >= from; j--)
    long[(i - from) * width + j - from] = same(i, j) ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  for (let i = from, j = from; i < endA && j < endB;) {
    if (same(i, j)) fixed.push([i++, j++]);
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  }
  const pairs: [number, number][] = a.length && b.length ? [[0, 0]] : [];
  for (let i = 1; i < from; i++) pairs.push([i, i]);
  let x = from, y = from;
  for (const [i, j] of [...fixed, [endA, endB] as [number, number]]) {
    for (; x < i; x++) {
      const next = b.slice(y, j).findIndex((line) => line.type === a[x]!.type);
      if (next >= 0) { pairs.push([x, y + next]); y += next + 1; }
    }
    if (i < endA) pairs.push([i, j]);
    x = i + 1; y = j + 1;
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) pairs.push([i, j]);
  return pairs;
}

/** The IDs of the lines that read or look different in the other copy, or aren't in it. */
export function differentLines(a: readonly Paragraph[], b: readonly Paragraph[]): Set<string> {
  const different = new Set([...a, ...b].map((line) => line.id));
  for (const [i, j] of pairLines(a, b)) if (content(a[i]!) === content(b[j]!)) { different.delete(a[i]!.id); different.delete(b[j]!.id); }
  return different;
}
