// Printed pages as positioned text: what the PDF, the print preview and printing all draw. Positions are in
// points from the top-left corner of the paper. Characters are spaced at the pagination's pitch (Final Draft
// 13's 7.02 points), so every line ends where pagination measured it.
import {
  PAGE_NUMBER_RIGHT, dualElement, inlineNoteGaps, pageRevisions, plainText, revisionLabel, type Line, type Pagination, type PageLayout, type Paragraph, type RevisionState, type Run, type Script,
} from "@screenplay/engine";

import type { PageBreakMark, PrintMarks } from "../../core/editor-bridge.ts";
import { titleSheets, type TitleLine } from "../title-page/titlepage.ts";
import type { SceneNumberSide } from "./options.ts";

export const POINTS = 72;
export const FONT_SIZE = 12;
/** Courier's advance at 12 points; the difference to the pitch is applied as character spacing. */
export const COURIER_ADVANCE = 7.2;
/** Baseline below the top of a 12-point line. */
const BASELINE = 9.5;
/** Left scene numbers start here; right ones end here (Final Draft's positions). */
const SCENE_NUMBER_LEFT = 0.75;
const SCENE_NUMBER_RIGHT = 7.375;

export interface TextItem {
  text: string;
  /** Left edge and baseline, in points from the paper's top-left corner. */
  x: number;
  y: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** A line of a right-to-left paragraph: one item for the whole line, laid out by the bidi algorithm from x. */
  rtl?: { text: string; bold?: boolean; italic?: boolean; underline?: boolean }[];
}

export interface PageDrawing {
  /** "title" for the title page ("title 2" for its second sheet), otherwise the script page number. */
  key: string;
  items: TextItem[];
  /** Paper color, "#RRGGBB", for a revised page printed in its revision's color. */
  background?: string;
  /** The page carries revised text or a deletion mark. */
  revised?: boolean;
}

export interface RevisionPrinting {
  state: RevisionState;
  /** Marks in the right margin of revised lines. */
  marks: boolean;
  /** Revised pages on their revision's paper color. */
  colors: boolean;
  /** Only the revised pages (and no title page). */
  revisedOnly: boolean;
}

export interface DrawOptions {
  sceneNumbers: SceneNumberSide;
  header: string;
  /** Title page lines, or null to print none. */
  titlePage: TitleLine[] | null;
  revisions?: RevisionPrinting;
}

/** Where Final Draft prints revision marks, in inches from the left edge (its Revisions Location). */
export function markColumn(state: RevisionState): number {
  const location = Number.parseFloat(state.fdx?.find(([name]) => name === "Location")?.[1] ?? "");
  return Number.isFinite(location) && location > 0 ? location : 7.75;
}

/**
 * Where a heading line's right scene number ends, in inches from the paper's left edge. A line long enough to reach
 * the number pushes it out to one character past the text.
 */
function sceneNumberRight(line: Line, number: string, page: PageLayout): number {
  return Math.max(SCENE_NUMBER_RIGHT, line.x + (lineText(line).length + 1 + number.length) / page.charsPerInch);
}

/**
 * Where a heading line's right scene number prints: beside the line, or, when the paper has no room there for it and
 * a revision mark, at its usual place on the first line below that is clear of text and other numbers.
 */
function sceneNumberPlaces(lines: readonly Line[], numberOf: (line: Line) => string | undefined, page: PageLayout): Map<Line, { right: number; y: number }> {
  const places = new Map<Line, { right: number; y: number }>(), below: [Line, string][] = [];
  for (const line of lines) {
    const number = numberOf(line);
    if (!number) continue;
    const right = sceneNumberRight(line, number, page);
    if (right + 2 / page.charsPerInch <= page.width) places.set(line, { right, y: line.y });
    else below.push([line, number]);
  }
  for (const [line, number] of below) {
    const left = SCENE_NUMBER_RIGHT - (number.length + 1) / page.charsPerInch;
    let y = line.y + 1;
    while (lines.some((other) => Math.abs(other.y - y) < 1 && other.x + lineText(other).length / page.charsPerInch > left) ||
      [...places.values()].some((other) => Math.abs(other.y - y) < 1)) y++;
    places.set(line, { right: SCENE_NUMBER_RIGHT, y });
  }
  return places;
}

export function pitch(page: PageLayout): number {
  return POINTS / page.charsPerInch;
}

function lineTop(page: PageLayout, y: number): number {
  return page.top * POINTS + y * (POINTS / page.linesPerInch);
}

/**
 * Unicode's paragraph rule: the first strong letter decides the direction. Letters of the right-to-left scripts
 * count as right to left; digits, punctuation and marks are not strong and are skipped.
 */
const RTL_LETTER = /[\p{L}&&[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Mende_Kikakui}]]/v;
export function rightToLeft(text: string): boolean {
  // Also strong: letter-numbers (L), the LRM and RLM marks, and the Arabic letter mark and tatweel (AL).
  const strong = text.match(/[\p{L}\p{Nl}\u200E\u200F\u061C]/u);
  return !!strong && (RTL_LETTER.test(strong[0]) || /[\u0640\u200F\u061C]/.test(strong[0]));
}

/** Text items for runs starting at x, one per run. */
function runItems(runs: readonly Run[], x: number, y: number, step: number, style: { bold?: boolean; italic?: boolean; underline?: boolean } = {}): TextItem[] {
  const items: TextItem[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const bold = !!(run.bold || style.bold), italic = !!(run.italic || style.italic), underline = !!(run.underline || style.underline);
    items.push({ text: run.text, x, y, ...(bold ? { bold } : {}), ...(italic ? { italic } : {}), ...(underline ? { underline } : {}) });
    x += run.text.length * step;
  }
  return items;
}

export function drawPages(script: Script, pagination: Pagination, options: DrawOptions): PageDrawing[] {
  const { page, elements } = pagination.layout;
  const step = pitch(page);
  const numbers = new Map(script.paragraphs.filter((p) => p.sceneNumber).map((p) => [p.id, p.sceneNumber!]));
  // Inline notes never print, so they never decide a paragraph's direction.
  const rtl = new Set(script.paragraphs.filter((p) => rightToLeft(plainText(p.runs.filter((run) => !run.note)))).map((p) => p.id));
  const drawings: PageDrawing[] = [];
  const revisions = options.revisions;
  const revised = revisions ? pageRevisions(script, pagination, revisions.state) : [];
  if (options.titlePage && !revisions?.revisedOnly) {
    // A title page too long for one sheet goes on to another.
    titleSheets(options.titlePage, page).forEach((lines, index) => drawings.push({
      key: index ? `title ${index + 1}` : "title",
      items: lines.flatMap((line) => runItems(line.runs, line.x * POINTS, lineTop(page, line.y) + BASELINE, step)),
    }));
  }
  pagination.pages.forEach((sheet, index) => {
    const items: TextItem[] = [];
    const revision = revised[index];
    const isRevised = !!revision && (revision.marked.length > 0 || revision.setId !== undefined);
    if (revisions?.revisedOnly && !isRevised) return;
    const headerBaseline = page.header * POINTS + BASELINE;
    const numberLabel = `${sheet.number}.`;
    // Page 1 is not numbered; the others carry "2." at the header, as Final Draft prints them.
    if (index > 0) {
      items.push({ text: numberLabel, x: PAGE_NUMBER_RIGHT * POINTS - numberLabel.length * step, y: headerBaseline });
      if (options.header.trim()) items.push({ text: options.header.trim(), x: elements.action.left * POINTS, y: headerBaseline });
    }
    // A revised page names its latest revision in the header, left of the page number: "Blue Rev. 10/30/26".
    if (isRevised && revision.set) {
      const label = revisionLabel(revision.set);
      const room = index > 0 ? numberLabel.length + 4 : 0;
      if (label) items.push({ text: label, x: PAGE_NUMBER_RIGHT * POINTS - (label.length + room) * step, y: headerBaseline });
    }
    const numberOf = (line: Line) => line.type === "sceneHeading" && line.from === 0 && !line.generated ? numbers.get(line.paragraphId) : undefined;
    const rightNumbers = options.sceneNumbers === "both" || options.sceneNumbers === "right";
    const places = rightNumbers ? sceneNumberPlaces(sheet.lines, numberOf, page) : new Map<Line, { right: number; y: number }>();
    if (revisions?.marks && revision?.marked.length) {
      const mark = revision.set?.mark || "*";
      const column = markColumn(revisions.state);
      for (const lineIndex of revision.marked) {
        const line = sheet.lines[lineIndex]!, end = places.get(line)?.right ?? 0;
        // A number pushed out by its heading pushes the mark out too.
        const x = end > SCENE_NUMBER_RIGHT ? Math.max(column, end + 1 / page.charsPerInch) : column;
        items.push({ text: mark, x: x * POINTS, y: lineTop(page, line.y) + BASELINE });
      }
    }
    for (const line of sheet.lines) {
      const baseline = lineTop(page, line.y) + BASELINE + (line.tall ? 2 : 0);
      const element = elements[line.type];
      const style = line.generated ? {} : { bold: !!element.bold, italic: !!element.italic, underline: !!element.underline };
      const runs = runItems(line.runs, line.x * POINTS, baseline, step, style);
      if (runs.length && rtl.has(line.paragraphId)) items.push({ text: runs.map((r) => r.text).join(""), x: line.x * POINTS, y: baseline, rtl: runs.map(({ x: _x, y: _y, ...run }) => run) });
      else items.push(...runs);
      const number = numberOf(line);
      if (number && (options.sceneNumbers === "both" || options.sceneNumbers === "left")) {
        items.push({ text: number, x: SCENE_NUMBER_LEFT * POINTS, y: baseline });
      }
      const place = places.get(line);
      if (number && place) {
        const { right, y } = place;
        items.push({ text: number, x: right * POINTS - number.length * step, y: y === line.y ? baseline : lineTop(page, y) + BASELINE });
      }
    }
    const background = isRevised && revisions?.colors ? revision.set?.color : undefined;
    drawings.push({
      key: sheet.number, items,
      ...(background && background.toUpperCase() !== "#FFFFFF" ? { background } : {}),
      ...(isRevised ? { revised: true } : {}),
    });
  });
  return drawings;
}

// ----- SVG and HTML ----------------------------------------------------------------------------------------

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Spaces at the ends of a text element print: a line is drawn as one element per run, and a run often starts or ends
 * with the space between two words. It has to be on each element, since the browser's own style for SVG text wins
 * over what the svg element would pass down.
 */
const KEEP_SPACES = 'style="white-space: pre"';

/** One page as an SVG element sized to the paper. */
export function pageSvg(drawing: PageDrawing, page: PageLayout): string {
  const width = page.width * POINTS, height = page.height * POINTS;
  const spacing = (pitch(page) - COURIER_ADVANCE).toFixed(4);
  const texts = drawing.items.map((item) => {
    const attrs = [`x="${item.x.toFixed(2)}"`, `y="${item.y.toFixed(2)}"`, KEEP_SPACES];
    if (item.bold) attrs.push('font-weight="bold"');
    if (item.italic) attrs.push('font-style="italic"');
    if (item.underline) attrs.push('text-decoration="underline"');
    // In right-to-left text the anchor's "end" is the left edge, so the line still starts at its margin.
    if (item.rtl) return `<text ${attrs.join(" ")} direction="rtl" unicode-bidi="embed" text-anchor="end">${item.rtl.map((run) => {
      const style = [run.bold ? 'font-weight="bold"' : "", run.italic ? 'font-style="italic"' : "", run.underline ? 'text-decoration="underline"' : ""].filter(Boolean).join(" ");
      return `<tspan${style ? " " + style : ""}>${escape(run.text)}</tspan>`;
    }).join("")}</text>`;
    return `<text ${attrs.join(" ")}>${escape(item.text)}</text>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${page.width}in" height="${page.height}in" `
    + `font-family="Courier, 'Courier New', monospace" font-size="${FONT_SIZE}" letter-spacing="${spacing}" fill="#000">`
    + `<rect width="${width}" height="${height}" fill="${/^#[0-9a-f]{6}$/i.test(drawing.background ?? "") ? drawing.background : "#fff"}"/>${texts.join("")}</svg>`;
}

/** A complete HTML document of pages for the print service: one paper-sized page per sheet, no margins. */
export function printDocument(drawings: readonly PageDrawing[], page: PageLayout, title: string): string {
  const size = `${page.width}in ${page.height}in`;
  const pages = drawings.map((drawing) => `<div class="page">${pageSvg(drawing, page)}</div>`).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>
@page { size: ${size}; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
.page { width: ${page.width}in; height: ${page.height}in; overflow: hidden; break-after: page; }
.page:last-child { break-after: auto; }
svg { display: block; }
</style></head><body>
${pages}
</body></html>`;
}

// ----- Editor page breaks and the caret's page -------------------------------------------------------------

const lineText = (line: Line) => line.runs.length === 1 ? line.runs[0]!.text : plainText(line.runs);

/** What the printed pages add to the script's own lines, for the editor to draw the same. */
export function printMarks(pagination: Pagination, script?: { paragraphs: readonly Paragraph[] }): PrintMarks {
  const marks: PrintMarks = { continued: [], hanging: [], notes: [], numbers: [], wraps: [] };
  const sceneNumbers = new Map<string, string>();
  for (const p of script?.paragraphs ?? []) {
    if (p.sceneNumber) sceneNumbers.set(p.id, p.sceneNumber);
    for (const [from, to] of inlineNoteGaps(p)) marks.notes.push({ paragraphId: p.id, from, to });
  }
  const fallback = new Set<string>();
  for (const sheet of pagination.pages) for (const line of sheet.lines) if (line.tall) fallback.add(line.paragraphId);
  const wraps = new Map<string, PrintMarks["wraps"][number]>();
  const { page } = pagination.layout;
  for (const sheet of pagination.pages) {
    let first = true;
    for (const line of sheet.lines) {
      if (line.generated) continue;
      if (fallback.has(line.paragraphId)) {
        const paragraphId = line.paragraphId;
        let wrap = wraps.get(paragraphId);
        if (!wrap) wraps.set(paragraphId, wrap = { paragraphId, starts: [], tall: [] });
        else if (!first) wrap.starts.push(line.from);
        if (line.tall) wrap.tall.push(line.from);
      }
      first = false;
      const number = line.type === "sceneHeading" && line.from === 0 ? sceneNumbers.get(line.paragraphId) : undefined;
      const right = number ? sceneNumberRight(line, number, page) : 0;
      if (right > SCENE_NUMBER_RIGHT) marks.numbers.push({ paragraphId: line.paragraphId, right });
      if (line.suffix) marks.continued.push({ paragraphId: line.paragraphId, text: line.suffix });
      const element = pagination.layout.elements[line.type];
      const own = line.column ? dualElement(element, line.column) : element;
      // The first line starts at the element's hanging indent, so its room is from there.
      const room = Math.floor((own.right - own.left - (line.from === 0 ? own.firstIndent ?? 0 : 0)) * page.charsPerInch + 1e-6);
      const text = lineText(line);
      if (text.length === room + 1 && text.endsWith("-") && !line.suffix) marks.hanging.push({ paragraphId: line.paragraphId, offset: line.to - 1 });
    }
  }
  marks.wraps = [...wraps.values()];
  return marks;
}

/** Where each page after the first starts, for the editor to draw. */
export function pageBreaks(pagination: Pagination): PageBreakMark[] {
  const breaks: PageBreakMark[] = [];
  pagination.pages.forEach((page, index) => {
    if (index === 0) return;
    const first = page.lines.find((line) => !line.generated && line.paragraphId);
    if (!first) return;
    const contd = page.lines.find((line) => line.generated === "contd" && line.type === "character");
    const previous = pagination.pages[index - 1]!.lines;
    const sceneTop = page.lines.find(line => line.generated === "contd" && line.type === "action");
    const sceneBottom = previous.find(line => line.generated === "more" && line.type === "transition");
    const more = previous.find((line) => line.generated === "more" && line.type === "character");
    breaks.push({
      paragraphId: first.paragraphId, offset: first.from, pageNumber: page.number,
      ...(sceneTop ? { sceneTop: lineText(sceneTop) } : {}), ...(sceneBottom ? { sceneBottom: lineText(sceneBottom) } : {}),
      ...(more ? { more: lineText(more) } : {}), ...(contd ? { contd: lineText(contd) } : {}),
    });
  });
  return breaks;
}

/** Index of the page holding a caret position, or -1 when the paragraph does not print. */
export function pageAt(pagination: Pagination, paragraphId: string, offset = 0): number {
  const start = pagination.positions.get(paragraphId)?.page;
  if (start === undefined) return -1;
  let found = start;
  for (let index = start; index < pagination.pages.length; index++) {
    const lines = pagination.pages[index]!.lines.filter((line) => line.paragraphId === paragraphId && !line.generated);
    if (!lines.length) break;
    if (lines[0]!.from <= offset) found = index;
  }
  return found;
}
