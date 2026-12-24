// Copy and paste. The clipboard carries Fountain as plain text, for other apps, and the paragraphs as
// JSON under our own type, so a paste within the app keeps every element type and mark.
import {
  cutRuns, isElementType, parseExternalClipboard, plainText, tagDefinitions, writeFountain,
  type Paragraph, type Run, type Script, type TextPosition,
} from "@screenplay/engine";

export const CLIPBOARD_TYPE = "application/x-screenplay+json";

/** The selected part of each paragraph from one position to another, in script order. */
export function selectedParagraphs(paragraphs: readonly Paragraph[], from: TextPosition, to: TextPosition): Paragraph[] {
  const start = paragraphs.findIndex((p) => p.id === from.paragraphId);
  const end = paragraphs.findIndex((p) => p.id === to.paragraphId);
  if (start < 0 || end < 0 || end < start) return [];
  return paragraphs.slice(start, end + 1).map((paragraph, i) => {
    const a = i === 0 ? from.offset : 0;
    const b = start + i === end ? to.offset : Infinity;
    return { ...paragraph, runs: cutRuns(paragraph.runs, a, b) };
  });
}

/** Plain text for other apps: the bare text of a piece of one paragraph, Fountain for more. */
export function clipboardText(paragraphs: readonly Paragraph[]): string {
  if (paragraphs.length === 1) return plainText(paragraphs[0]!.runs);
  return writeFountain({ titlePage: [], paragraphs: paragraphs.map((p) => ({ ...p, fdx: undefined })) as Paragraph[] }).trimEnd() + "\n";
}

/**
 * Marks clipboard JSON this window wrote. Only that JSON keeps its Final Draft extras on paste: the raw XML
 * they hold is written back verbatim on FDX save, so JSON from anywhere else must not carry it in.
 */
const SOURCE = crypto.randomUUID();

export function clipboardJson(paragraphs: readonly Paragraph[]): string {
  return JSON.stringify({ version: 1, source: SOURCE, paragraphs });
}

const FLAGS = ["bold", "italic", "underline", "strikeout", "allCaps", "note"] as const;

/** A run rebuilt from known fields only. Foreign runs lose styleExtra and FDX attributes. */
function cleanRun(value: unknown, own: boolean, tags: ReturnType<typeof tagDefinitions>): Run | null {
  const run = value as Partial<Run> | null;
  if (typeof run !== "object" || !run || typeof run.text !== "string") return null;
  const clean: Run = { text: run.text };
  for (const flag of FLAGS) if (run[flag] === true) clean[flag] = true;
  if (own && typeof run.styleExtra === "string") clean.styleExtra = run.styleExtra;
  if (own && run.fdx && typeof run.fdx === "object") clean.fdx = structuredClone(run.fdx);
  if (clean.fdx) {
    const { InklotTagId, TagNumber } = clean.fdx;
    const known = InklotTagId ? tags.some(t => t.id === InklotTagId) : tags.some(t => t.number === TagNumber);
    if (!known) {
      delete clean.fdx.InklotTagId;
      delete clean.fdx.TagNumber;
    }
  }
  return clean;
}

/** A pasted paragraph, if it has the shape the engine needs. The JSON can come from any app. */
function validParagraph(value: unknown, own: boolean, tags: ReturnType<typeof tagDefinitions>): Paragraph[] {
  const paragraph = value as Partial<Paragraph> | null;
  if (typeof paragraph !== "object" || !paragraph || !isElementType(paragraph.type) || !Array.isArray(paragraph.runs)) return [];
  const runs = paragraph.runs.map((run) => cleanRun(run, own, tags)).filter((run): run is Run => !!run);
  if (paragraph.runs.length && !runs.length) return [];
  const { dual } = paragraph;
  const clean: Paragraph = { id: typeof paragraph.id === "string" ? paragraph.id : "", type: paragraph.type, runs };
  if (typeof dual?.block === "string" && (dual.side === 1 || dual.side === 2)) clean.dual = { block: dual.block, side: dual.side };
  if (typeof paragraph.alignment === "string") clean.alignment = paragraph.alignment;
  if (paragraph.startsNewPage === true) clean.startsNewPage = true;
  if (typeof paragraph.depth === "number" && Number.isInteger(paragraph.depth) && paragraph.depth > 0) clean.depth = paragraph.depth;
  if (paragraph.boneyard === true) clean.boneyard = true;
  const { silentCast } = paragraph;
  if (own && silentCast && typeof silentCast === "object") clean.silentCast = Object.fromEntries(Object.entries(silentCast).filter(([, there]) => typeof there === "boolean"));
  if (own && paragraph.fdx && typeof paragraph.fdx === "object") clean.fdx = structuredClone(paragraph.fdx);
  return [clean];
}

/** Text from a different window keeps screenplay formatting, never that window's raw FDX or tag data. */
export function foreignParagraph(value: unknown): Paragraph | undefined {
  return validParagraph(value, false, [])[0];
}

/** What a paste inserts: runs into the current paragraph, or whole paragraphs. */
export type Pasted = { runs: Run[] } | { paragraphs: Paragraph[] };

export interface RichClipboardData {
  rtf?: string;
  html?: string;
}

export interface ReadClipboardResult {
  pasted: Pasted;
  /** True when the clipboard already carried structured screenplay formatting (own JSON, FDX, RTF/HTML styles or indents). */
  structured: boolean;
}

const MAX_CLIPBOARD_JSON = 10_000_000;

export function readClipboardWithMeta(
  json: string | undefined,
  text: string | undefined,
  target?: Script,
  rich?: RichClipboardData,
): ReadClipboardResult | null {
  if (json && json.length <= MAX_CLIPBOARD_JSON) {
    try {
      const data = JSON.parse(json) as { paragraphs?: unknown; source?: unknown; whole?: unknown };
      const own = data?.source === SOURCE;
      const tags = target ? tagDefinitions(target) : [];
      const paragraphs = Array.isArray(data?.paragraphs) ? data.paragraphs.flatMap((p) => validParagraph(p, own, tags)) : [];
      // One paragraph pastes as text into the current element, unless the copy says it took the whole paragraph
      // (the reference script marks a triple-clicked heading this way), which keeps its element type and text and
      // nothing else: any JSON can say `whole`, so no dual-dialogue, page-break or other field comes in with it.
      if (paragraphs.length === 1) {
        const [only] = paragraphs as [Paragraph];
        if (data.whole !== true) return { pasted: { runs: only.runs }, structured: true };
        return { pasted: { paragraphs: [{ id: only.id, type: only.type, runs: only.runs }] }, structured: true };
      }
      if (paragraphs.length) return { pasted: { paragraphs }, structured: true };
    } catch {
      // Fall back to external clipboard formats and plain text.
    }
  }
  const parsed = parseExternalClipboard({ rtf: rich?.rtf, html: rich?.html, text });
  if (!parsed || !parsed.paragraphs.length) return null;
  if (parsed.paragraphs.length === 1) {
    const runs = parsed.paragraphs[0]!.runs;
    const hasInlineMarks = runs.some((r) => r.bold || r.italic || r.underline || r.strikeout);
    return { pasted: { runs }, structured: hasInlineMarks };
  }
  return { pasted: { paragraphs: parsed.paragraphs }, structured: parsed.structured };
}

export function readClipboard(
  json: string | undefined,
  text: string | undefined,
  target?: Script,
  rich?: RichClipboardData,
): Pasted | null {
  return readClipboardWithMeta(json, text, target, rich)?.pasted ?? null;
}

/**
 * Where whole paragraphs go when pasted at `at`. Inserted inside a dual-dialogue block, any whole paragraph splits
 * it in two, since the copy does not join the block, and a saved file reopens a split block with its right speaker
 * on the left. So they go after the block's last paragraph instead, or before it at the very start of its first
 * paragraph. Elsewhere the caret stands. Text pasted into a line (runs) never comes here.
 */
export function pasteTarget(paragraphs: readonly Paragraph[], at: TextPosition): TextPosition {
  const index = paragraphs.findIndex((p) => p.id === at.paragraphId);
  const block = paragraphs[index]?.dual?.block;
  if (!block) return at;
  let first = index, last = index;
  while (paragraphs[first - 1]?.dual?.block === block) first--;
  while (paragraphs[last + 1]?.dual?.block === block) last++;
  const start = paragraphs[first]!;
  if (index === first && at.offset === 0 && plainText(start.runs)) return at;
  const end = paragraphs[last]!;
  return { paragraphId: end.id, offset: plainText(end.runs).length };
}

/**
 * Whether a selection starts inside a dual-dialogue block and ends past it. Deleting it joins text from outside the
 * block onto the block's line, so a paste replacing it stays at the caret, ahead of that text, instead of moving
 * after the block (pasteTarget).
 */
export function leavesDualBlock(paragraphs: readonly Paragraph[], from: TextPosition, to: TextPosition): boolean {
  const start = paragraphs.findIndex((p) => p.id === from.paragraphId);
  const block = paragraphs[start]?.dual?.block;
  if (!block || from.paragraphId === to.paragraphId) return false;
  for (let i = start + 1; i < paragraphs.length; i++) {
    if (paragraphs[i]!.dual?.block !== block) return true;
    if (paragraphs[i]!.id === to.paragraphId) return false;
  }
  return false;
}
