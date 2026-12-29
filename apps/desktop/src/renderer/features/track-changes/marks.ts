import { plainText, type ScreenplayDoc } from "@screenplay/engine";
import type { Decoration } from "../../core/editor-bridge.ts";
import { fragmentText, type Change } from "./model.ts";

/** Keep changes to spaces and paragraph breaks visible in review and comparison. */
export function wording(text: string): string {
  if (text === "\n") return "Paragraph break";
  if (!text.trim()) return text.replaceAll(" ", "·").replaceAll("\t", "→").replaceAll("\n", "¶");
  return text.replaceAll("\n", "¶\n");
}

/** A stable swatch per name. Resolve collisions between writers on the same draft. */
export function writerColors(items: Change[]): Map<string, string> {
  const colors = new Map<string, string>();
  const used = new Set<number>();
  for (const author of [...new Set(items.map(item => item.author))].sort()) {
    let n = 0;
    for (const letter of author) n = (31 * n + letter.charCodeAt(0)) % 8;
    while (used.size < 8 && used.has(n)) n = (n + 1) % 8;
    used.add(n);
    colors.set(author, "tracked-author-" + n);
  }
  return colors;
}

/** Removed text stays in the panel. Mark its exact gap on the page without inserting it into the
 * editable text, changing line wraps or exposing it on the clipboard. */
export function reviewMarks(doc: ScreenplayDoc, items: Change[], selected: string | undefined, clicks: ReadonlyMap<string, () => void>): Decoration[] {
  const colors = writerColors(items);
  const paragraphs = doc.paragraphs();
  const marks: Decoration[] = [];
  for (const c of items) {
    if (!c.range || c.move && !doc.has(c.paragraphId)) continue; // The deletion of a moved scene has a mark of its own.
    const { from, to } = c.range;
    const start = doc.positionAt(from), end = doc.positionAt(to);
    if (!start || !end) continue;
    const style = colors.get(c.author) + (c.id === selected ? " tracked-current" : "");
    if (c.move) {
      const many = c.move.headings.length > 1, what = paragraphs[doc.indexOf(c.paragraphId)]!.type === "section" ? "this section" : many ? "these scenes" : "this scene";
      marks.push({ paragraphId: c.paragraphId, className: "tracked-move " + style, title: c.author + " moved " + what, onClick: clicks.get(c.id) });
      continue;
    }
    const removed = fragmentText(c.removed);
    const title = c.author + (removed ? " removed “" + removed.slice(0, 200) + "”" : " added text");
    const onClick = clicks.get(c.id);
    const first = doc.indexOf(start.paragraphId), last = doc.indexOf(end.paragraphId);
    for (let index = first; index <= last; index++) {
      const p = paragraphs[index]!;
      const a = p.id === start.paragraphId ? start.offset : 0;
      const b = p.id === end.paragraphId ? end.offset : plainText(p.runs).length;
      if (b > a) marks.push({ paragraphId: p.id, from: a, to: b, className: "tracked-add " + style, title, onClick });
      else if (c.breaks.includes(p.id)) marks.push({ paragraphId: p.id, className: "tracked-break " + style, title, onClick });
    }
    if (removed) {
      const text = plainText(paragraphs[first]!.runs);
      const atEnd = text.length > 0 && start.offset === text.length;
      const width = (atEnd ? text.match(/.$/su)?.[0] : text.slice(start.offset).match(/^./su)?.[0])?.length ?? 0;
      const edge = atEnd ? { from: start.offset - width, to: start.offset } : { from: start.offset, to: start.offset + width };
      marks.push({ paragraphId: start.paragraphId, ...(width ? edge : {}),
        className: (atEnd ? "tracked-end " : "tracked-gap ") + style, title, onClick });
    }
  }
  return marks;
}
