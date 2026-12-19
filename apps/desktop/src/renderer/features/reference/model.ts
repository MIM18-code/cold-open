// The reference script's plain logic, kept apart from React and the DOM so tests can load it: its own layout as
// CSS, the scene list, and what Copy puts on the clipboard.
import {
  cutRuns, plainText, resolveLayout, scriptPaginationOptions,
  type ElementType, type Paragraph, type Run, type Script,
} from "@screenplay/engine";

import { NATIVE_EXTENSION } from "../../../shared/api.ts";
import { clipboardText } from "../editor/clipboard.ts";

export const REFERENCE_EXTENSIONS = [NATIVE_EXTENSION, "fdx", "fountain", "spmd", "txt"] as const;

export const REFERENCE_FILTERS = [
  { name: "Screenplays", extensions: [...REFERENCE_EXTENSIONS] },
  { name: "All files", extensions: ["*"] },
];

/** Whether a dropped file's name looks like a script the panel can read. */
export function isReferenceFileName(name: string): boolean {
  const extension = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase();
  return !!extension && (REFERENCE_EXTENSIONS as readonly string[]).includes(extension);
}

export interface SceneEntry {
  /** Index of the heading in the script's paragraphs. */
  index: number;
  label: string;
}

/** Every scene heading, for the jump menu. */
export function sceneEntries(script: Script): SceneEntry[] {
  const scenes: SceneEntry[] = [];
  script.paragraphs.forEach((paragraph, index) => {
    if (paragraph.type !== "sceneHeading") return;
    const heading = plainText(paragraph.runs).replace(/\s+/g, " ").trim().toUpperCase() || "Untitled scene";
    const number = paragraph.sceneNumber?.trim() || String(scenes.length + 1);
    scenes.push({ index, label: `${number}. ${heading}` });
  });
  return scenes;
}

const finite = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const ALIGN = new Set(["left", "center", "right"]);

/**
 * Per-element CSS from the script's own layout (its FDX element settings, else Final Draft's defaults). Indents
 * and widths are percentages of the panel's text column, measured from the leftmost element, so the page's shape
 * holds at any panel width; text wraps sooner when the panel is narrow, since it isn't paginated.
 */
export function referenceCss(script: Script): string {
  const { elements } = resolveLayout(scriptPaginationOptions(script));
  const entries = Object.entries(elements) as [ElementType, (typeof elements)[ElementType]][];
  const origin = Math.min(...entries.map(([, e]) => finite(e.left, 1.5)));
  const span = Math.max(0.5, Math.max(...entries.map(([, e]) => finite(e.right, 7.5))) - origin);
  const pct = (inches: number) => `${((inches / span) * 100).toFixed(3)}%`;
  const rules = entries.map(([type, element]) => {
    const left = finite(element.left, 1.5), right = Math.max(left + 0.5, finite(element.right, 7.5));
    const spacing = finite(element.spacing, 1);
    return [
      `.reference-t-${type} {`,
      `margin-left: ${pct(left - origin)}; width: ${pct(right - left)};`,
      `margin-top: calc(var(--reference-line) * ${Math.max(0, finite(element.spaceBefore, 0))});`,
      `text-align: ${ALIGN.has(element.align) ? element.align : "left"};`,
      element.firstIndent ? `text-indent: ${pct(finite(element.firstIndent, 0))};` : "",
      spacing > 0 && spacing !== 1 ? `line-height: calc(var(--reference-line) * ${spacing});` : "",
      element.caps ? "text-transform: uppercase;" : "",
      element.bold ? "font-weight: bold;" : "",
      element.italic ? "font-style: italic;" : "",
      element.underline ? "text-decoration: underline;" : "",
      "}",
    ].filter(Boolean).join(" ");
  });
  // Dual dialogue sits in two columns across the action width, as in the editor.
  const action = elements.action;
  rules.push(`.reference-dual { margin-left: ${pct(finite(action.left, 1.5) - origin)}; width: ${pct(finite(action.right, 7.5) - finite(action.left, 1.5))}; }`);
  // Fits about a page width of Courier at full size, never smaller than 11px.
  rules.push(`.reference-text { font-size: clamp(11px, calc(100cqw / ${(span * 6).toFixed(3)}), 16px); }`);
  return rules.join("\n");
}

export interface TextPoint {
  /** Index in the script's paragraphs. */
  index: number;
  /** Characters into the paragraph's text; Infinity for its end. */
  offset: number;
}

/** The selected part of each paragraph from one point to another, in script order. */
export function cutParagraphs(paragraphs: readonly Paragraph[], from: TextPoint, to: TextPoint): Paragraph[] {
  return cutRange(paragraphs, from, to).paragraphs;
}

/** cutParagraphs, and the index in the script of the first paragraph it kept. */
function cutRange(paragraphs: readonly Paragraph[], from: TextPoint, to: TextPoint): { start: number; paragraphs: Paragraph[] } {
  if (to.index < from.index || from.index < 0 || to.index >= paragraphs.length) return { start: from.index, paragraphs: [] };
  const cut = paragraphs.slice(from.index, to.index + 1).map((paragraph, i) => ({
    ...paragraph,
    runs: cutRuns(paragraph.runs, i === 0 ? from.offset : 0, from.index + i === to.index ? to.offset : Infinity),
  }));
  let start = from.index;
  // A selection that ends at the very start of a paragraph (a triple click, a drag past the end of a line) doesn't
  // take that paragraph, and one that starts at the very end of a paragraph doesn't take that one.
  if (cut.length > 1 && to.offset === 0) cut.pop();
  if (cut.length > 1 && from.offset > 0 && !plainText(cut[0]!.runs)) { cut.shift(); start++; }
  return { start, paragraphs: cut };
}

/**
 * Whether a dual-dialogue block's copied paragraphs come back as the same two columns after a save and reopen.
 * Final Draft files keep no side: a reader puts the block's second cue and everything after it on the right. So
 * each side must start with its cue, the left side must hold only that one cue, and the left must come first.
 * Fountain marks the right cue with ^ and reads the block the same way.
 */
function dualRoundTrips(group: readonly Paragraph[]): boolean {
  const left = group.filter((p) => p.dual!.side === 1), right = group.filter((p) => p.dual!.side === 2);
  if (!left.length || !right.length) return false;
  if (group.findIndex((p) => p.dual!.side === 2) !== left.length) return false;
  return left[0]!.type === "character" && right[0]!.type === "character"
    && left.filter((p) => p.type === "character").length === 1;
}

/**
 * Paragraphs as they go on the clipboard: element type, text, marks and notes. Final Draft's raw extras, tags,
 * revision IDs, scene numbers and scene IDs belong to the other script and stay behind. A dual-dialogue block
 * stays dual only when what was copied of it would round-trip through a saved file (dualRoundTrips), judged per
 * run of consecutive paragraphs; otherwise its speeches paste one after the other.
 */
export function clipboardParagraphs(paragraphs: readonly Paragraph[]): Paragraph[] {
  // Blocks as the FDX writer makes them: each run of consecutive paragraphs with one block ID. A paragraph
  // between two parts of a block makes them two blocks in the file, each read on its own.
  const kept = new Set<Paragraph>();
  for (let i = 0; i < paragraphs.length;) {
    const block = paragraphs[i]!.dual?.block;
    let j = i + 1;
    while (block && j < paragraphs.length && paragraphs[j]!.dual?.block === block) j++;
    const run = paragraphs.slice(i, j);
    if (block && dualRoundTrips(run)) for (const p of run) kept.add(p);
    i = j;
  }
  return paragraphs.map((p) => {
    const runs = p.runs.map((run): Run => {
      const clean: Run = { text: run.text };
      for (const flag of ["bold", "italic", "underline", "strikeout", "allCaps", "note"] as const) if (run[flag]) clean[flag] = true;
      return clean;
    });
    const clean: Paragraph = { id: p.id, type: p.type, runs };
    if (p.dual && kept.has(p)) clean.dual = { block: p.dual.block, side: p.dual.side };
    if (p.alignment) clean.alignment = p.alignment;
    if (p.depth) clean.depth = p.depth;
    return clean;
  });
}

/**
 * What Copy writes: Fountain (or the bare text of one paragraph) for other apps, and the paragraphs as JSON under
 * the editor's clipboard type, which the script's Paste reads with every element type kept. The JSON carries no
 * window mark, so Paste treats it as coming from elsewhere and rebuilds it from known fields. `whole` marks a copy
 * of exactly one whole paragraph, which Paste then inserts as that element rather than as text in the current one.
 */
export function referenceClipboard(paragraphs: readonly Paragraph[], whole = false): { text: string; json: string } | null {
  const clean = clipboardParagraphs(paragraphs);
  if (clean.every((p) => !plainText(p.runs))) return null;
  const single = whole && clean.length === 1;
  return { text: clipboardText(clean), json: JSON.stringify({ version: 1, ...(single ? { whole: true } : {}), paragraphs: clean }) };
}

/** The clipboard contents for a selection in the reference script, from one point to another. */
export function copySelection(paragraphs: readonly Paragraph[], from: TextPoint, to: TextPoint): { text: string; json: string } | null {
  const { start, paragraphs: cut } = cutRange(paragraphs, from, to);
  const whole = cut.length === 1 && plainText(cut[0]!.runs) === plainText(paragraphs[start]!.runs);
  return referenceClipboard(cut, whole);
}
