// Reconstruct a screenplay from positioned text, never the PDF's drawing order. Coordinates are measured
// from the top left. Normalize to US Letter so the same indentation bands also work for A4 and scaled PDFs.
import { newId } from "./ids.ts";
import { type ElementType, type Paragraph, type Script, type TitleField } from "./model.ts";
import { ELEMENT_LAYOUT } from "./layout.ts";
import { isLikelyCharacterCue, isSceneHeadingText, isTransitionText } from "./paste.ts";

export interface PdfText { text: string; x: number; y: number; width: number; height: number }
export interface PdfPage { width: number; height: number; items: PdfText[] }
interface Line extends PdfText { parts: PdfText[] }

const number = /^[A-Z]?\d{1,4}[A-Z0-9.-]*$/i;
const credit = /^(?:(?:written|screenplay|script|story|a film|adapted)\s+)?by\b[:\s]*/i;

function pageLines(page: PdfPage): Line[] {
  if (page.width <= 0 || page.height <= 0) return [];
  const sx = 612 / page.width, sy = 792 / page.height;
  const rows: PdfText[][] = [];
  const items = page.items.filter(i => i.text.trim()).sort((a, b) => a.y - b.y);
  for (const item of items) {
    const span = { x: item.x * sx, y: item.y * sy, width: item.width * sx, height: item.height * sy, text: item.text };
    // Revised pages mark each changed line with asterisks in the right margin, sometimes in one item with the scene number.
    if (span.x > 530 && /^[\s*]+$/.test(span.text)) continue;
    if (span.x > 470) span.text = span.text.replace(/^(\s*[A-Z]?\d[A-Z0-9.-]*)[\s*]*\*\s*$/i, "$1");
    const row = rows.at(-1);
    if (row && span.y - row[0]!.y <= 2.5) row.push(span);
    else rows.push([span]);
  }
  return rows.map(row => {
    const parts: PdfText[] = [];
    for (const span of row.sort((a, b) => a.x - b.x)) {
      const prev = parts.at(-1);
      const gap = prev ? span.x - prev.x - prev.width : Infinity;
      if (prev && gap < 24) {
        if (Math.abs(prev.x - span.x) < 1 && span.text === prev.text) continue; // overprinted bold
        prev.text += (gap > 2 ? " " : "") + span.text;
        prev.width = Math.max(prev.width, span.x + span.width - prev.x);
      } else parts.push({ ...span });
    }
    for (const p of parts) p.text = p.text.trim().replace(/\s+/g, " ");
    const first = parts[0]!, last = parts.at(-1)!;
    return { ...first, width: last.x + last.width - first.x, text: parts.map(p => p.text).join(" "), parts };
  });
}

/** A scene label a shooting script prints in both margins of one line, as in "12 CONTINUED: (2) 12". */
const labelled = /^([A-Z]?\d[A-Z0-9.-]*)\s+(.+?)\s+\1$/i;
const isContinued = (line: Line) => /^CONTINUED:?(?:\s*\(\d+\))?$/i.test(labelled.exec(line.text)?.[2] ?? "");

function heading(line: Line): { text: string; x: number; number?: string } | undefined {
  const omitted = labelled.exec(line.text);
  if (omitted && /^OMITTED$/i.test(omitted[2]!)) return { text: "OMITTED", x: line.parts[0]!.text === omitted[1] ? line.parts[1]!.x : line.x, number: omitted[1] };
  const left = /^([A-Z]?\d[\dA-Z.-]*)\s+(.+)$/i.exec(line.text);
  let text = left?.[2] ?? line.text;
  if (!isSceneHeadingText(text)) return;
  const right = line.parts.at(-1)!;
  const rightNumber = right.x > 470 && number.test(right.text) ? right.text : undefined;
  const label = left?.[1] ?? rightNumber;
  if (label && (label === rightNumber || line.parts.length === 1) && text.endsWith(" " + label)) text = text.slice(0, -label.length).trimEnd();
  const x = left && line.parts[0]!.text === label ? line.parts[1]!.x : line.x;
  return { text, x, number: label };
}

function titleFields(lines: Line[]): TitleField[] {
  const fields = new Map<string, string[]>();
  const add = (key: string, value: string) => {
    if (!value) return;
    if (!fields.has(key)) fields.set(key, []);
    fields.get(key)!.push(value);
  };
  let field = "Title", lastY = 0;
  // A date on the right often shares a baseline with the contact block on the left.
  for (const line of lines.flatMap(row => row.y > 565 ? row.parts : [row])) {
    const gap = line.y - lastY;
    lastY = line.y;
    const by = credit.exec(line.text);
    if (by && fields.has("Title")) {
      add("Credit", by[0].trim());
      add("Author", line.text.slice(by[0].length).trim());
      field = "Author";
      continue;
    }
    if (/^(?:based on|adapted from|inspired by)\b/i.test(line.text)) field = "Source";
    else if (/^(?:copyright|©|\(c\)|wga\b|registered\b)/i.test(line.text)) field = "Copyright";
    else if (fields.has("Title") && (/\bdraft\b|^\d{1,2}[/.]\d{1,2}[/.]\d{2,4}$/i.test(line.text) ||
      line.x > 306 && /\b(?:19|20)\d\d\b/.test(line.text))) field = "Draft date";
    else if (line.y > 565 || line.text.includes("@")) field = "Contact";
    else if (field === "Title" && fields.has("Title") && gap > 2.2 * line.height &&
      Math.abs(line.x + line.width / 2 - 306) < 20) field = "Author";
    add(field, line.text);
  }
  return [...fields].map(([key, values]) => ({ key, values }));
}

/** Only consider repeated text in the top and bottom margins. A repeated cue in the script is still a cue. */
export function inspectPdf(pages: PdfPage[]) {
  const rows = pages.map(pageLines);
  const first = rows[0] ?? [];
  const margin = (line: Line) => line.y < 62 || line.y > 740;
  const opening = first.find(line => !margin(line));
  const titlePage = rows.length > 1 && !first.some(heading) && first.length < 32 &&
    (first.some(line => credit.test(line.text)) || !!opening && opening.y > 130 && Math.abs(opening.x + opening.width / 2 - 306) < 16);
  // A running title often shares a baseline with a different page number each time.
  const header = (line: Line) => line.parts.filter(part => !(part.x > 415 && number.test(part.text))).map(part => part.text).join(" ");
  const counts = new Map<string, number>();
  for (const page of rows) {
    for (const name of new Set(page.filter(margin).map(header))) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const furniture = new Set(rows.flat().filter(l => isContinued(l) || margin(l) &&
    (number.test(l.text) || /^\(?CONTINUED\)?[:.]?(?:\s*\(\d+\))?$/i.test(header(l)) || (counts.get(header(l)) ?? 0) >= 2)));
  const emptyPages = rows.flatMap((page, i) => page.every(line => furniture.has(line)) ? [i + 1] : []);
  if (emptyPages.length === pages.length) throw new Error("No selectable text found. Run OCR on a scanned PDF before importing it.");
  return { rows, titlePage, furniture, emptyPages };
}

export type InspectedPdf = ReturnType<typeof inspectPdf>;

const follows = (a: PdfText, b: PdfText) => b.y > a.y && b.y - a.y <= Math.max(17, a.height * 1.45);
const parenthetical = (text: string) => text.startsWith("(") && text.endsWith(")");
/** How wide a line of action is, in points. */
const COLUMN = (ELEMENT_LAYOUT.action.right - ELEMENT_LAYOUT.action.left) * 72;
/** How far right of action a character name usually starts, in points. */
const CUE_INDENT = (ELEMENT_LAYOUT.character.left - ELEMENT_LAYOUT.action.left) * 72;
const joined = (a: string, b: string) => a + (a.endsWith("-") ? "" : " ") + b;

/** Two character cues on one baseline, followed by two columns of dialogue. Read down each column. */
function dualSpeech(lines: Line[], at: number, out: Paragraph[]): number {
  const cue = lines[at]!, [left, right] = cue.parts;
  if (!left || !right || cue.parts.length !== 2 || left.x >= 306 || right.x < 306 ||
    !isLikelyCharacterCue(left.text) || !isLikelyCharacterCue(right.text)) return 0;
  const columns: [PdfText[], PdfText[]] = [[left], [right]];
  let end = at + 1;
  while (end < lines.length && follows(lines[end - 1]!, lines[end]!) && !heading(lines[end]!)) {
    for (const part of lines[end]!.parts) columns[part.x < 300 ? 0 : 1].push(part);
    end++;
  }
  if (columns.some(column => column.length < 2)) return 0;
  const block = newId();
  for (const [side, column] of columns.entries()) {
    for (const [index, part] of column.entries()) {
      const type = !index ? "character" : parenthetical(part.text) ? "parenthetical" : "dialogue";
      if (type === "dialogue" && out.at(-1)?.type === type) {
        const run = out.at(-1)!.runs[0]!;
        run.text = joined(run.text, part.text);
      } else out.push({ id: newId(), type, dual: { block, side: side ? 2 : 1 }, runs: [{ text: part.text }] });
    }
  }
  return end - at;
}

/** The preview and the imported document use exactly the same paragraphs. */
export function scriptFromPdf(pdf: InspectedPdf, useTitle = pdf.titlePage, removeHeaders = true): Script {
  const pages = pdf.rows.map(page => page.filter(l => !removeHeaders || !pdf.furniture.has(l)));
  const titlePage = useTitle ? titleFields(pages.shift() ?? []) : [];
  const headings = pages.flatMap(page => page.flatMap(line => heading(line)?.x ?? [])).sort((a, b) => a - b);
  const left = headings[Math.floor(headings.length / 2)] ?? 108;
  const inMiddle = (line: Line) => Math.abs(line.x + line.width / 2 - left - COLUMN / 2) <= 10;
  // Where names start: the usual place, and wherever names that aren't themselves centered do.
  const names = [left + CUE_INDENT, ...pages.flatMap(lines => lines.flatMap((line, i) =>
    isLikelyCharacterCue(line.text) && !inMiddle(line) && lines[i + 1] && follows(line, lines[i + 1]!) ? line.x : []))];
  const paragraphs: Paragraph[] = [];
  let lastCue = "", continuation = false;
  for (const [page, lines] of pages.entries()) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!, text = line.text, slug = heading(line);
      const prev = paragraphs.at(-1);
      if (!i && continuation) continue; // The matching continued cue.
      const nextPage = pages[page + 1]?.[0]?.text;
      const contd = /\s*\(CONT['’]?D\)$/i;
      if (i === lines.length - 1 && text === "(MORE)" && lastCue && prev?.type === "dialogue" &&
        nextPage && contd.test(nextPage) && nextPage.replace(contd, "") === lastCue.replace(contd, "") && pages[page + 1]!.length > 1) {
        continuation = true;
        continue;
      }
      const dual = dualSpeech(lines, i, paragraphs);
      if (dual) { i += dual - 1; lastCue = ""; continuation = false; continue; }
      const indent = line.x - left;
      const nextLine = lines[i + 1];
      const inSpeech = prev && !prev.dual && ["dialogue", "character", "parenthetical"].includes(prev.type);
      const tight = i > 0 && follows(lines[i - 1]!, line);
      // Words over a centered line are more of it. Over a line of dialogue, or where names start and a wider line follows, they are a name.
      const cue = isLikelyCharacterCue(text) && !!nextLine && follows(line, nextLine) && (!inMiddle(nextLine) || nextLine.x < line.x - 10 && names.some(x => Math.abs(line.x - x) <= 4));
      const centered = inMiddle(line) && indent > 60 && !cue && !(inSpeech && tight);
      let type: ElementType = "action";
      if (slug) type = "sceneHeading";
      else if (/^(?:ACT (?:[IVX]+|\d+|ONE|TWO|THREE|FOUR|FIVE)|TEASER|COLD OPEN)$/i.test(text)) type = "newAct";
      else if (/^END OF (?:ACT |TEASER|SHOW)/i.test(text)) type = "endOfAct";
      else if (centered) type = "action";
      else if (isTransitionText(text)) type = "transition";
      else if (inSpeech && (parenthetical(text) || text.startsWith("(") && indent > 60 && !!nextLine && follows(line, nextLine))) type = "parenthetical";
      else if (prev?.type === "parenthetical" && !prev.runs[0]!.text.endsWith(")") && i && follows(lines[i - 1]!, line)) type = "parenthetical";
      else if (isLikelyCharacterCue(text) && (indent >= 115 ||
        nextLine && follows(line, nextLine) && (indent > 70 && nextLine.x < line.x - 10 || !inSpeech && nextLine.x >= left + 35))) {
        type = "character";
        lastCue = text;
      } else if (inSpeech && (indent > 28 || prev.type === "character" && i && follows(lines[i - 1]!, line))) type = "dialogue";
      if (type === "action" || type === "sceneHeading") lastCue = "";
      const alignment = type === "action" && centered ? "Center" : undefined;
      if (alignment && prev?.alignment && tight) {
        prev.runs[0]!.text += `\n${text}`;
        continue;
      }
      const wrap = !alignment && !prev?.alignment && tight && Math.abs(lines[i - 1]!.x - line.x) < 9;
      if (prev && !prev.dual && prev.type === type &&
        (type === "action" || type === "dialogue" || type === "parenthetical" && !prev.runs[0]!.text.endsWith(")")) && (wrap || continuation)) {
        const run = prev.runs[0]!;
        run.text = joined(run.text, text);
      } else {
        const id = newId();
        paragraphs.push({ id, type, runs: [{ text: slug?.text ?? text }],
          ...(alignment ? { alignment } : {}), ...(slug ? { sceneId: id, ...(slug.number ? { sceneNumber: slug.number } : {}) } : {}) });
      }
      continuation = false;
    }
  }
  return { titlePage, paragraphs };
}
