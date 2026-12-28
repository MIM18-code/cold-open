// Deterministic screenplay paste parsing for external clipboards: FDX XML, RTF (Final Draft, Fade In,
// Word, Pages, TextEdit), HTML (WriterDuet, Arc Studio, Celtx, Google Docs), and plain-text scripts
// (Fountain, compact single-newline scripts without blank lines, and space-indented layout text).
import { parseFdx } from "./fdx.ts";
import { parseFountain } from "./fountain.ts";
import { newId } from "./ids.ts";
import { ELEMENT_LAYOUT } from "./layout.ts";
import { type ElementType, type Paragraph, type Run, normalizeRuns, plainText } from "./model.ts";

export interface ClipboardInput {
  rtf?: string;
  html?: string;
  text?: string;
}

export interface ParsedPaste {
  paragraphs: Paragraph[];
  /** True when structural screenplay metadata (FDX XML, RTF/HTML styles or indents) drove the parse. */
  structured: boolean;
}

const MAX_RICH_CHARS = 10_000_000;
const MAX_TEXT_CHARS = 2_000_000;

// ----- Shared screenplay text heuristics -------------------------------------------------------------------

const HEADING_RE = /^(?:INT\.?\/EXT|EXT\.?\/INT|INT|EXT|EST|I\/E)[.\s/]/i;
const SCENE_NUMBER_HASH_RE = /\s+#([A-Za-z0-9][A-Za-z0-9._-]*)(?:#)$/;
const NUMBERED_HEADING_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,7})\s+((?:INT\.?\/EXT|EXT\.?\/INT|INT|EXT|EST|I\/E)[.\s/].+?)\s+\1$/i;
const TRANSITION_RE = /^(?:(?:FADE\s+IN|FADE\s+OUT|FADE\s+TO\s+BLACK|CUT\s+TO\s+BLACK|SMASH\s+TO\s+BLACK|INTERCUT(?:\s+WITH)?|BACK\s+TO\s+SCENE|THE\s+END)[.:]?|[A-Z0-9\s'-]+TO:)$/;
const NEW_ACT_RE = /^(?:ACT\s+(?:[IVXLCDM]+|\d+|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN)|TEASER|COLD\s+OPEN|PROLOGUE|EPILOGUE|TAG)\b/i;
const END_OF_ACT_RE = /^END\s+OF\s+(?:ACT(?:\s+(?:[IVXLCDM]+|\d+|ONE|TWO|THREE|FOUR|FIVE|SIX|SEVEN|EIGHT|NINE|TEN))?|TEASER|COLD\s+OPEN|PROLOGUE|EPILOGUE|TAG|SHOW|PILOT|EPISODE)\b/i;
const FORCE_CHARS_RE = /^[!@~=#>.]|^\[\[|^\/\*/;
const FOUNTAIN_MARKER_LINE_RE = /^\s*(?:[!@~=#>]|\.(?!\.)|\[\[|\/\*|={3,}\s*$)/;
const EXTENSION_SUFFIX_RE = /(?:\s*\([^)]+\)\s*)+$/;
const CUE_ABBREV_END_RE = /\b(?:JR|SR|DR|MR|MRS|MS|ST|PROF|GEN|COL|LT|SGT|CAPT|REV|HON)\.$/;

function stripNumberedHeading(text: string): { heading: string; leadChars: number; trailChars: number } | null {
  const trimmed = text.trim();
  const m = NUMBERED_HEADING_RE.exec(trimmed);
  if (!m) return null;
  const inner = m[2]!.trim();
  if (!isSceneHeadingText(inner)) return null;
  const numLen = m[1]!.length;
  const lead = trimmed.indexOf(inner);
  const trail = trimmed.length - (lead + inner.length);
  if (numLen === 0 || lead <= numLen || trail <= numLen) return null;
  return { heading: inner, leadChars: lead, trailChars: trail };
}

export function isSceneHeadingText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (!HEADING_RE.test(trimmed)) return false;
  const firstWord = trimmed.slice(0, trimmed.search(/[\s./]|$/)).replace(/\.$/, "");
  return firstWord === firstWord.toUpperCase();
}

export function isTransitionText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48) return false;
  if (trimmed !== trimmed.toUpperCase() || !/\p{L}/u.test(trimmed)) return false;
  return TRANSITION_RE.test(trimmed);
}

function stripDualCaret(text: string): string | null {
  return text.endsWith("^") ? text.slice(0, -1).trimEnd() : null;
}

export function isLikelyCharacterCue(text: string, allowMixedCase = false): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 52) return false;
  if (FORCE_CHARS_RE.test(trimmed) || isSceneHeadingText(trimmed) || isTransitionText(trimmed)) return false;
  const withoutCaret = stripDualCaret(trimmed) ?? trimmed;
  const base = withoutCaret.replace(EXTENSION_SUFFIX_RE, "").trim();
  if (!base || base.length > 38 || !/\p{L}/u.test(base)) return false;
  if (!allowMixedCase && base !== base.toUpperCase()) return false;
  if (/[?!:;]$/.test(base)) return false;
  if (base.endsWith(".") && !CUE_ABBREV_END_RE.test(base)) return false;
  if (NEW_ACT_RE.test(base) || END_OF_ACT_RE.test(base)) return false;
  if (/^(?:LATER|CONTINUOUS|MOMENTS LATER|SUPER|TITLE|CHYRON|MONTAGE|END MONTAGE|BEGIN MONTAGE|SERIES OF SHOTS|END SERIES OF SHOTS|FLASHBACK|END FLASHBACK|BACK TO PRESENT|INTERCUT|CONTINUED|\(CONTINUED\)|\(MORE\))$/i.test(base)) {
    return false;
  }
  return true;
}

function isParentheticalText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 2 && trimmed.startsWith("(") && trimmed.endsWith(")");
}

function trimRunsEdges(runs: readonly Run[]): Run[] {
  const copy = runs.map((run) => ({ ...run }));
  while (copy.length && !(copy[0]!.text = copy[0]!.text.replace(/^[\t \u00A0]+/, ""))) copy.shift();
  while (copy.length && !(copy.at(-1)!.text = copy.at(-1)!.text.replace(/[\t \u00A0]+$/, ""))) copy.pop();
  return normalizeRuns(copy);
}

function sliceRuns(runs: readonly Run[], leadDrop: number, trailDrop: number): Run[] {
  const out = runs.map((r) => ({ ...r }));
  let lead = leadDrop;
  while (lead > 0 && out.length) {
    const first = out[0]!;
    if (first.text.length <= lead) {
      lead -= first.text.length;
      out.shift();
    } else {
      first.text = first.text.slice(lead);
      lead = 0;
    }
  }
  let trail = trailDrop;
  while (trail > 0 && out.length) {
    const last = out.at(-1)!;
    if (last.text.length <= trail) {
      trail -= last.text.length;
      out.pop();
    } else {
      last.text = last.text.slice(0, last.text.length - trail);
      trail = 0;
    }
  }
  return trimRunsEdges(out);
}

function applyElementCasing(type: ElementType, runs: Run[]): Run[] {
  if (!ELEMENT_LAYOUT[type].caps) return runs;
  return normalizeRuns(runs.map((run) => {
    const next: Run = { ...run, text: run.text.toUpperCase() };
    delete next.allCaps;
    return next;
  }));
}

/**
 * Strip untrusted FDX XML extras and scene numbers from externally pasted FDX paragraphs.
 * Scene numbers are dropped consistently with ScreenplayDoc.insertParagraphsAt so pasting never duplicates them.
 */
function cleanExternalParagraph(p: Paragraph): Paragraph {
  const runs = normalizeRuns(p.runs.map((run) => {
    const clean: Run = { text: run.text };
    if (run.bold) clean.bold = true;
    if (run.italic) clean.italic = true;
    if (run.underline) clean.underline = true;
    if (run.strikeout) clean.strikeout = true;
    if (run.allCaps) clean.allCaps = true;
    if (run.note) clean.note = true;
    return clean;
  }));
  const id = newId();
  const out: Paragraph = { id, type: p.type, runs };
  if (p.type === "sceneHeading") out.sceneId = id;
  if (p.dual) out.dual = { ...p.dual };
  if (p.alignment) out.alignment = p.alignment;
  if (p.startsNewPage) out.startsNewPage = true;
  if (p.depth) out.depth = p.depth;
  if (p.boneyard) out.boneyard = true;
  return out;
}

function minMax(values: readonly number[]): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

// ----- Named style mapping (RTF stylesheets vs HTML classes/attributes) ------------------------------------

const STYLE_NAME_MAP = new Map<string, ElementType>([
  ["scene heading", "sceneHeading"],
  ["sceneheading", "sceneHeading"],
  ["slugline", "sceneHeading"],
  ["slug line", "sceneHeading"],
  ["action", "action"],
  ["scene action", "action"],
  ["character", "character"],
  ["character name", "character"],
  ["character cue", "character"],
  ["parenthetical", "parenthetical"],
  ["wryly", "parenthetical"],
  ["personal direction", "parenthetical"],
  ["dialogue", "dialogue"],
  ["dialog", "dialogue"],
  ["transition", "transition"],
  ["transitions", "transition"],
  ["shot", "shot"],
  ["camera shot", "shot"],
  ["lyrics", "lyrics"],
  ["lyric", "lyrics"],
  ["cast list", "castList"],
  ["castlist", "castList"],
  ["new act", "newAct"],
  ["newact", "newAct"],
  ["act break", "newAct"],
  ["act heading", "newAct"],
  ["end of act", "endOfAct"],
  ["endofact", "endOfAct"],
]);

const RTF_EXTRA_STYLES = new Map<string, ElementType>([
  ["outline 1", "section"],
  ["outline 2", "section"],
  ["outline 3", "section"],
  ["outline 4", "section"],
  ["script note", "note"],
]);

function mapStyleName(raw: string | undefined, includeRtfExtras: boolean): ElementType | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!key) return undefined;
  return STYLE_NAME_MAP.get(key) ?? (includeRtfExtras ? RTF_EXTRA_STYLES.get(key) : undefined);
}

const STRONG_HTML_TYPES: ReadonlySet<ElementType> = new Set([
  "sceneHeading", "character", "parenthetical", "dialogue", "transition", "castList", "newAct", "endOfAct",
]);

// ----- Shared layout-based classifier (used by both RTF and HTML) ------------------------------------------

interface LayoutBlock {
  runs: Run[];
  styleType?: ElementType;
  /** Left indent in inches (relative to page margin when marginLeft is set, or from left edge otherwise). */
  left: number;
  /** First-line indent offset in inches (negative for hanging indent, e.g. -0.1 for parenthetical). */
  firstIndent: number;
  align: "left" | "center" | "right";
  startsNewPage?: boolean;
  /** Table row/column metadata for dual-dialogue RTF/HTML tables. */
  tableRow?: number;
  tableCell?: number;
}

interface LayoutDocument {
  blocks: LayoutBlock[];
  /** Explicit page left margin in inches if declared by the document (e.g. RTF \margl). */
  marginLeft?: number;
  hasExplicitStyles: boolean;
}

function displayedText(runs: readonly Run[]): string {
  return runs.map((r) => (r.allCaps ? r.text.toUpperCase() : r.text)).join("").trim();
}

function classifyLayoutDocument(doc: LayoutDocument): ParsedPaste | null {
  const nonEmpty: LayoutBlock[] = [];
  let pendingNewPage = false;
  let nonEmptyCount = 0;
  for (const b of doc.blocks) {
    if (plainText(b.runs).trim().length > 0) {
      nonEmptyCount++;
      if (nonEmptyCount > 1) break;
    }
  }
  const singleCandidate = nonEmptyCount === 1;

  for (const block of doc.blocks) {
    const runs = singleCandidate ? normalizeRuns(block.runs) : trimRunsEdges(block.runs);
    const text = plainText(runs);
    if (!text.trim()) {
      if (block.startsNewPage) pendingNewPage = true;
      continue;
    }
    nonEmpty.push({ ...block, runs, startsNewPage: block.startsNewPage || pendingNewPage || undefined });
    pendingNewPage = false;
  }
  if (!nonEmpty.length) return null;

  // Compute absolute left positions (in inches).
  const margin = doc.marginLeft;
  const rawLefts = nonEmpty.map((b) => {
    const effective = b.firstIndent > 0.25 && b.left < 0.1 ? b.firstIndent : b.left;
    return margin !== undefined ? margin + effective : effective;
  });

  const leftAlignedPositions: number[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    if (nonEmpty[i]!.align === "left") leftAlignedPositions.push(rawLefts[i]!);
  }
  const { min: minLeftRaw } = minMax(leftAlignedPositions);
  const minLeft = Number.isFinite(minLeftRaw) ? minLeftRaw : 0;

  let baseLeft: number;
  if (margin !== undefined) {
    // When page margin is known: if minLeft sits well past standard action margin (e.g. partial paste of
    // Character + Dialogue at 3.5" and 2.5"), anchor at standard action margin.
    const expectedAction = Math.max(margin, 1.5);
    baseLeft = minLeft >= expectedAction + 0.55 ? expectedAction : minLeft;
  } else if (minLeft >= 2.1) {
    // Partial paste with absolute paper-edge indents (e.g. Dialogue at 2.5", Character at 3.5").
    baseLeft = 1.5;
  } else if (minLeft >= 0.75 && minLeft <= 1.35) {
    // Partial paste with relative indents and no \margl (e.g. Character at 2.0", Dialogue at 1.0", or
    // Parenthetical at 1.5", Dialogue at 1.0"). Anchor at 0" when paragraphs at minLeft follow deeper cues/parens
    // and there is no scene heading at minLeft.
    const hasHeadingAtMin = nonEmpty.some((b, i) =>
      Math.abs(rawLefts[i]! - minLeft) < 0.15 &&
      (isSceneHeadingText(displayedText(b.runs)) || stripNumberedHeading(displayedText(b.runs)) !== null),
    );
    const hasDeeperCueOrParen = nonEmpty.some((b, i) => {
      const diff = rawLefts[i]! - minLeft;
      const text = displayedText(b.runs);
      return (diff >= 0.65 && isLikelyCharacterCue(text, true)) || (diff >= 0.35 && isParentheticalText(text));
    });
    const hasIndentedDialogueAfterCue = nonEmpty.some((b, i) => {
      if (i === 0) return false;
      const prevDiff = rawLefts[i - 1]! - minLeft;
      const curDiff = Math.abs(rawLefts[i]! - minLeft);
      return curDiff < 0.2 && prevDiff >= 0.35;
    });
    baseLeft = !hasHeadingAtMin && hasDeeperCueOrParen && hasIndentedDialogueAfterCue ? 0 : minLeft;
  } else {
    baseLeft = minLeft;
  }

  const deltas = rawLefts.map((v) => Math.max(0, v - baseLeft));
  const hasRichFormatting = nonEmpty.some((b) =>
    b.runs.some((r) => r.bold || r.italic || r.underline || r.strikeout),
  );

  // Group 2-column table rows into dual dialogue when both columns hold all-caps cues + speech.
  const dualMap = detectTableDualDialogue(nonEmpty);

  // Detect genuine screenplay layout bands without tripping on Word block quotes or Google Docs nested lists.
  const hasScreenplayLayoutBands = detectScreenplayLayoutBands(nonEmpty, deltas);
  const structured = doc.hasExplicitStyles || hasScreenplayLayoutBands || dualMap.size > 0;

  // When RTF/HTML carries no screenplay structure, only keep a single styled inline phrase.
  // Multi-paragraph unstructured RTF/HTML returns null so plain-text / Fountain parsing runs with blank lines intact.
  if (!structured) {
    if (nonEmpty.length === 1 && hasRichFormatting && !plainText(nonEmpty[0]!.runs).includes("\n")) {
      return {
        structured: false,
        paragraphs: [{ id: newId(), type: "action", runs: nonEmpty[0]!.runs }],
      };
    }
    return null;
  }

  const dualColumnSeen = new Set<string>();

  const paragraphs: Paragraph[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    const block = nonEmpty[i]!;
    const text = displayedText(block.runs);
    const delta = deltas[i]!;
    const prevType = paragraphs.at(-1)?.type;
    const nextBlock = nonEmpty[i + 1];
    const nextDelta = deltas[i + 1] ?? 0;
    const nextText = nextBlock ? displayedText(nextBlock.runs) : "";

    let type: ElementType;
    let alignment: string | undefined;
    let runs = block.runs;
    const dual = dualMap.get(i);
    let isFirstInDualColumn = false;
    if (dual) {
      const colKey = `${dual.block}:${dual.side}`;
      isFirstInDualColumn = !dualColumnSeen.has(colKey);
      dualColumnSeen.add(colKey);
    }

    if (block.styleType) {
      type = block.styleType;
      if (type === "action" && block.align === "center") alignment = "Center";
    } else if (dual) {
      if (isFirstInDualColumn) type = "character";
      else if (isParentheticalText(text)) type = "parenthetical";
      else type = "dialogue";
    } else if (block.align === "right" || delta >= 3.25) {
      type = "transition";
    } else if (block.align === "center") {
      if (END_OF_ACT_RE.test(text)) type = "endOfAct";
      else if (NEW_ACT_RE.test(text)) type = "newAct";
      else {
        type = "action";
        alignment = "Center";
      }
    } else if (delta >= 1.65) {
      if (isTransitionText(text) && delta >= 2.75) {
        type = "transition";
      } else if (isParentheticalText(text) && (prevType === "character" || prevType === "dialogue" || prevType === "parenthetical")) {
        type = "parenthetical";
      } else {
        type = "character";
      }
    } else if (delta >= 1.25) {
      if (isParentheticalText(text) || (block.firstIndent <= -0.04 && text.startsWith("("))) {
        type = "parenthetical";
      } else if (
        prevType !== "character" &&
        prevType !== "parenthetical" &&
        isLikelyCharacterCue(text, true) &&
        nextBlock &&
        nextDelta >= 0.45 &&
        nextDelta < delta - 0.15
      ) {
        type = "character";
      } else {
        type = "dialogue";
      }
    } else if (delta >= 0.5) {
      if (isParentheticalText(text) && (prevType === "character" || prevType === "dialogue" || prevType === "parenthetical")) {
        type = "parenthetical";
      } else {
        type = "dialogue";
      }
    } else {
      // Baseline margin (delta < 0.5")
      const numbered = stripNumberedHeading(text);
      if (isSceneHeadingText(text)) {
        type = "sceneHeading";
      } else if (numbered) {
        type = "sceneHeading";
        runs = sliceRuns(runs, numbered.leadChars, numbered.trailChars);
      } else if (isTransitionText(text)) {
        type = "transition";
      } else if (
        nonEmpty.length > 1 &&
        isLikelyCharacterCue(text) &&
        nextBlock &&
        deltas[i + 1]! >= 0.5 &&
        deltas[i + 1]! < 1.65 &&
        !isSceneHeadingText(nextText)
      ) {
        type = "character";
      } else {
        type = "action";
      }
    }

    if (type === "sceneHeading") {
      const numbered = stripNumberedHeading(displayedText(runs));
      if (numbered) runs = sliceRuns(runs, numbered.leadChars, numbered.trailChars);
      const hashMatch = SCENE_NUMBER_HASH_RE.exec(plainText(runs));
      if (hashMatch) runs = sliceRuns(runs, 0, hashMatch[0].length);
    }

    runs = applyElementCasing(type, runs);
    const id = newId();
    const paragraph: Paragraph = { id, type, runs };
    if (type === "sceneHeading") paragraph.sceneId = id;
    if (alignment) paragraph.alignment = alignment;
    if (block.startsNewPage) paragraph.startsNewPage = true;
    if (dual) paragraph.dual = dual;
    paragraphs.push(paragraph);
  }

  return paragraphs.length ? { paragraphs, structured: true } : null;
}

/**
 * Require genuine screenplay geometry (cue + dialogue bands, or right-aligned transitions, or a screenplay
 * heading/cue combined with indent bands) so Word block quotes and Google Docs nested lists are not misread.
 */
function detectScreenplayLayoutBands(blocks: readonly LayoutBlock[], deltas: readonly number[]): boolean {
  let hasDialogueBand = false;
  let hasCharacterBand = false;
  let hasTransitionSignal = false;
  let hasHeadingSignal = false;
  let hasIndentedCueFollowedByDialogue = false;
  let hasParentheticalBand = false;
  let hasFlatCue = false;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const d = deltas[i]!;
    const text = displayedText(b.runs);

    if (isSceneHeadingText(text) || stripNumberedHeading(text) !== null) hasHeadingSignal = true;
    if ((b.align === "right" || d >= 3.25) && isTransitionText(text)) hasTransitionSignal = true;
    if (d < 0.5 && b.align === "left" && isLikelyCharacterCue(text) && blocks[i + 1]) hasFlatCue = true;
    if (d >= 0.55 && d < 1.25) hasDialogueBand = true;
    if (d >= 1.25 && d < 1.65 && (isParentheticalText(text) || b.firstIndent <= -0.04)) hasParentheticalBand = true;
    if (d >= 1.65 && d < 3.25 && isLikelyCharacterCue(text, true)) {
      hasCharacterBand = true;
      const nextDelta = deltas[i + 1];
      if (nextDelta !== undefined && nextDelta >= 0.5 && nextDelta < d - 0.2) {
        hasIndentedCueFollowedByDialogue = true;
      }
    }
  }

  if (hasIndentedCueFollowedByDialogue) return true;
  if (hasCharacterBand && (hasDialogueBand || hasParentheticalBand)) return true;
  if (hasHeadingSignal && (hasCharacterBand || hasParentheticalBand)) return true;
  if (hasTransitionSignal && (hasDialogueBand || hasCharacterBand)) return true;
  // With the names at the left margin only the transition was aligned, and plain text reads the speeches better.
  if (hasTransitionSignal && hasHeadingSignal && !hasFlatCue) return true;
  if (hasParentheticalBand && hasDialogueBand) return true;
  return false;
}

function detectTableDualDialogue(blocks: readonly LayoutBlock[]): Map<number, { block: string; side: 1 | 2 }> {
  const map = new Map<number, { block: string; side: 1 | 2 }>();
  const rows = new Map<number, { col0: number[]; col1: number[]; other: number[] }>();
  blocks.forEach((b, idx) => {
    if (b.tableRow === undefined || b.tableCell === undefined) return;
    let entry = rows.get(b.tableRow);
    if (!entry) rows.set(b.tableRow, (entry = { col0: [], col1: [], other: [] }));
    if (b.tableCell === 0) entry.col0.push(idx);
    else if (b.tableCell === 1) entry.col1.push(idx);
    else entry.other.push(idx);
  });
  for (const entry of rows.values()) {
    // Require 2 columns, each with at least cue + speech, and all-caps character cues.
    if (entry.other.length || entry.col0.length < 2 || entry.col1.length < 2) continue;
    const firstLeft = displayedText(blocks[entry.col0[0]!]!.runs);
    const firstRight = displayedText(blocks[entry.col1[0]!]!.runs);
    if (!isLikelyCharacterCue(firstLeft, false) || !isLikelyCharacterCue(firstRight, false)) continue;
    const blockId = newId();
    for (const idx of entry.col0) map.set(idx, { block: blockId, side: 1 });
    for (const idx of entry.col1) map.set(idx, { block: blockId, side: 2 });
  }
  return map;
}

// ----- FDX XML paste ---------------------------------------------------------------------------------------

export function parseFdxPaste(text: string): Paragraph[] | null {
  if (text.length > MAX_RICH_CHARS) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("<")) return null;
  if (!/<FinalDraft\b|<Paragraph\b/.test(trimmed)) return null;
  const wrapped = /<FinalDraft\b/.test(trimmed)
    ? trimmed
    : /<Content\b/.test(trimmed)
      ? `<FinalDraft DocumentType="Script" Template="No" Version="3">${trimmed}</FinalDraft>`
      : `<FinalDraft DocumentType="Script" Template="No" Version="3"><Content>${trimmed}</Content></FinalDraft>`;
  try {
    const script = parseFdx(wrapped);
    if (!script.paragraphs.length) return null;
    return script.paragraphs.map(cleanExternalParagraph);
  } catch {
    return null;
  }
}

// ----- RTF screenplay parser -------------------------------------------------------------------------------

const CODEPAGE_LABELS: Record<number, string> = {
  874: "windows-874", 932: "shift_jis", 936: "gb18030", 949: "euc-kr", 950: "big5",
  1250: "windows-1250", 1251: "windows-1251", 1252: "windows-1252", 1253: "windows-1253",
  1254: "windows-1254", 1255: "windows-1255", 1256: "windows-1256", 1257: "windows-1257",
  1258: "windows-1258", 65001: "utf-8",
};

const decoderCache = new Map<string, TextDecoder | null>();

function getTextDecoder(label: string): TextDecoder | null {
  if (decoderCache.has(label)) return decoderCache.get(label)!;
  try {
    const decoder = new TextDecoder(label);
    decoderCache.set(label, decoder);
    return decoder;
  } catch {
    decoderCache.set(label, null);
    return null;
  }
}

// Node's TextDecoder("windows-1252") leaves 0x80..0x9F as C1 control codes, so map those 27 characters explicitly.
const CP1252_HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

export function decodeRtfBytes(bytes: readonly number[] | Uint8Array, mode: "ansi" | "mac", codepage: number): string {
  if (!bytes.length) return "";
  const label = mode === "mac" ? "macintosh" : (codepage !== 1252 ? CODEPAGE_LABELS[codepage] : undefined);
  if (label) {
    const decoder = getTextDecoder(label);
    if (decoder) return decoder.decode(new Uint8Array(bytes));
  }
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte < 0x80 ? byte : (CP1252_HIGH[byte] ?? byte));
  return out;
}

const RTF_SKIP_DESTINATIONS = new Set([
  "fonttbl", "colortbl", "info", "header", "headerl", "headerr", "headerf", "footer", "footerl",
  "footerr", "footerf", "pict", "object", "fldinst", "footnote", "listtable", "listoverridetable",
  "listtext", "pntext", "revtbl", "rsidtbl", "mmathPr", "themedata", "colorschememapping",
  "latentstyles", "datastore", "xmlnstbl", "bkmkstart", "bkmkend", "xe", "tc", "rxe", "private",
  "filetbl", "pgdsctbl", "generator", "expandedcolortbl", "cssrgb", "shppict", "nonshppict",
  "datafield",
]);

interface RtfStyleDef {
  id: number;
  name: string;
  elementType?: ElementType;
  li?: number;
  fi?: number;
  align?: "left" | "center" | "right";
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikeout?: boolean;
  allCaps?: boolean;
}

interface RtfCharState {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikeout?: boolean;
  allCaps?: boolean;
  hidden: boolean;
  uc: number;
  skip: boolean;
  /** Inside {\upr {ansi} {\*\ud {unicode}}}, skip the ANSI child and read the \ud child. */
  inUpr: boolean;
  uprChildIndex: number;
}

interface RtfParaState {
  styleId?: number;
  li?: number;
  fi?: number;
  align?: "left" | "center" | "right";
  pageBefore: boolean;
  inTable: boolean;
  tabs: number[];
  leadingTabs: number;
  hasText: boolean;
  runs: Run[];
}

function defaultParaState(): RtfParaState {
  return {
    pageBefore: false, inTable: false, tabs: [], leadingTabs: 0, hasText: false, runs: [],
  };
}

const RTF_WORD_RE = /([a-zA-Z]+)(-?\d+)? ?/y;

function parseRtfStylesheet(rtf: string, startIndex: number): { styles: Map<number, RtfStyleDef>; endIndex: number } {
  const styles = new Map<number, RtfStyleDef>();
  let depth = 1;
  let i = startIndex;
  let current: Partial<RtfStyleDef> | null = null;
  let ignoreEntry = false;
  let nameBuf = "";
  let entryDepth = 0;

  while (i < rtf.length && depth > 0) {
    const ch = rtf[i]!;
    if (ch === "{") {
      depth++;
      if (depth === 2) {
        current = {};
        ignoreEntry = false;
        nameBuf = "";
        entryDepth = depth;
      }
      i++;
      continue;
    }
    if (ch === "}") {
      if (current && depth === entryDepth && !ignoreEntry) {
        const name = nameBuf.replace(/;\s*$/, "").trim();
        const id = current.id ?? (styles.has(0) ? undefined : 0);
        if (id !== undefined && name) {
          styles.set(id, {
            id,
            name,
            elementType: mapStyleName(name, true),
            li: current.li,
            fi: current.fi,
            align: current.align,
            bold: current.bold,
            italic: current.italic,
            underline: current.underline,
            strikeout: current.strikeout,
            allCaps: current.allCaps,
          });
        }
        current = null;
      }
      depth--;
      i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      if (i >= rtf.length) break;
      const next = rtf[i]!;
      if (next === "*") {
        if (depth === entryDepth) ignoreEntry = true;
        i++;
        continue;
      }
      if (next === "\\" || next === "{" || next === "}") {
        if (current && depth === entryDepth && !ignoreEntry) nameBuf += next;
        i++;
        continue;
      }
      if (next === "'") {
        i += 3;
        continue;
      }
      RTF_WORD_RE.lastIndex = i;
      const m = RTF_WORD_RE.exec(rtf);
      if (m) {
        const word = m[1]!;
        const param = m[2] !== undefined ? Number(m[2]) : undefined;
        if (current && depth === entryDepth && !ignoreEntry) {
          if (word === "cs" || word === "ds" || word === "ts") ignoreEntry = true;
          else if (word === "s" && param !== undefined) current.id = param;
          else if ((word === "li" || word === "lin") && param !== undefined) current.li = param;
          else if (word === "fi" && param !== undefined) current.fi = param;
          else if (word === "ql") current.align = "left";
          else if (word === "qc") current.align = "center";
          else if (word === "qr") current.align = "right";
          else if (word === "b") current.bold = param !== 0;
          else if (word === "i") current.italic = param !== 0;
          else if (word === "ul" || word === "uldb" || word === "ulw" || word === "uld") current.underline = param !== 0;
          else if (word === "ulnone") current.underline = false;
          else if (word === "strike" || word === "striked") current.strikeout = param !== 0;
          else if (word === "caps") current.allCaps = param !== 0;
        }
        i += m[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (current && depth === entryDepth && !ignoreEntry && ch !== "\r" && ch !== "\n") {
      nameBuf += ch;
    }
    i++;
  }
  return { styles, endIndex: i };
}

export function parseRtfScreenplay(rtf: string): ParsedPaste | null {
  if (!rtf || rtf.length > MAX_RICH_CHARS) return null;
  const start = rtf.indexOf("{\\rtf");
  if (start < 0) return null;

  let mode: "ansi" | "mac" = "ansi";
  let codepage = 1252;
  let hexBytes: number[] = [];
  let marginLeftTwips: number | undefined;
  let deftab = 720;
  let styles = new Map<number, RtfStyleDef>();

  const stack: RtfCharState[] = [{
    hidden: false, uc: 1, skip: false, inUpr: false, uprChildIndex: 0,
  }];
  const cur = () => stack.at(-1)!;

  let para = defaultParaState();
  const blocks: LayoutBlock[] = [];
  let tableRow = 0;
  let tableCell = 0;
  let inTableRow = false;
  let skipChars = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const state = cur();
    if (state.skip || state.hidden) return;
    if (!para.hasText && text.trim()) para.hasText = true;
    const style = para.styleId !== undefined ? styles.get(para.styleId) : undefined;
    const run: Run = { text };
    if (state.bold ?? style?.bold) run.bold = true;
    if (state.italic ?? style?.italic) run.italic = true;
    if (state.underline ?? style?.underline) run.underline = true;
    if (state.strikeout ?? style?.strikeout) run.strikeout = true;
    if (state.allCaps ?? style?.allCaps) run.allCaps = true;
    para.runs.push(run);
  };

  const flushHexBytes = () => {
    if (!hexBytes.length) return;
    const decoded = decodeRtfBytes(hexBytes, mode, codepage);
    hexBytes = [];
    pushText(decoded);
  };

  const flushParagraph = (fromCell = false) => {
    flushHexBytes();
    const style = para.styleId !== undefined ? styles.get(para.styleId) : undefined;
    const liTwips = para.li ?? style?.li ?? 0;
    const fiTwips = para.fi ?? style?.fi ?? 0;
    const align = para.align ?? style?.align ?? "left";

    // Convert leading \tab count to indent twips using declared \tx tab stops or \deftab.
    let tabTwips = 0;
    if (para.leadingTabs > 0) {
      const sortedTabs = [...para.tabs].sort((a, b) => a - b);
      for (let t = 0; t < para.leadingTabs; t++) {
        const nextStop = sortedTabs.find((stop) => stop > tabTwips);
        tabTwips = nextStop ?? tabTwips + deftab;
      }
    }

    // Measure leading spaces (in case monospace RTF uses spaces for indent instead of \li).
    let spaceTwips = 0;
    if (liTwips === 0 && tabTwips === 0 && para.runs.length) {
      const full = plainText(para.runs);
      const leadingSpaces = /^ +/.exec(full)?.[0].length ?? 0;
      if (leadingSpaces >= 4) spaceTwips = leadingSpaces * 144;
    }

    const totalLeftInches = (liTwips + tabTwips + spaceTwips) / 1440;
    const firstIndentInches = fiTwips / 1440;

    blocks.push({
      runs: normalizeRuns(para.runs),
      styleType: style?.elementType,
      left: totalLeftInches,
      firstIndent: firstIndentInches,
      align,
      startsNewPage: para.pageBefore || undefined,
      tableRow: para.inTable || fromCell ? tableRow : undefined,
      tableCell: para.inTable || fromCell ? tableCell : undefined,
    });

    // In RTF, paragraph properties persist across \par until \pard, except per-paragraph text/tabs/pageBefore.
    para = {
      ...para,
      pageBefore: false,
      leadingTabs: 0,
      hasText: false,
      runs: [],
    };
  };

  let i = start;
  while (i < rtf.length) {
    const ch = rtf[i]!;
    if (ch === "{") {
      flushHexBytes();
      const parent = cur();
      const child: RtfCharState = { ...parent, inUpr: false, uprChildIndex: 0 };
      if (parent.inUpr) {
        parent.uprChildIndex++;
        // First child of \upr is ANSI fallback (skip); second child is {\*\ud ...} (keep).
        if (parent.uprChildIndex === 1) child.skip = true;
      }
      stack.push(child);
      i++;
      continue;
    }
    if (ch === "}") {
      flushHexBytes();
      if (stack.length > 1) stack.pop();
      skipChars = 0;
      i++;
      if (stack.length === 1) break;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "\\") {
      i++;
      if (i >= rtf.length) break;
      const next = rtf[i]!;

      // Ignorable destination marker \* (but keep {\*\ud ...} inside {\upr ...}).
      if (next === "*") {
        const parent = stack.length >= 2 ? stack[stack.length - 2] : undefined;
        const isUprUd = parent?.inUpr && rtf.startsWith("*\\ud", i);
        if (!isUprUd) cur().skip = true;
        i++;
        continue;
      }
      // Escaped newline means \par
      if (next === "\r" || next === "\n") {
        if (next === "\r" && rtf[i + 1] === "\n") i++;
        if (!cur().skip) flushParagraph();
        i++;
        continue;
      }
      // Hex byte escape \'hh
      if (next === "'") {
        const hex = rtf.slice(i + 1, i + 3);
        i += 3;
        if (cur().skip || cur().hidden) continue;
        if (skipChars > 0) {
          skipChars--;
          continue;
        }
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          hexBytes.push(parseInt(hex, 16));
        }
        continue;
      }
      flushHexBytes();
      // Escaped literal symbols
      if (next === "\\" || next === "{" || next === "}") {
        i++;
        if (cur().skip) continue;
        if (skipChars > 0) { skipChars--; continue; }
        pushText(next);
        continue;
      }
      if (next === "~") {
        i++;
        if (!cur().skip && skipChars === 0) pushText(" ");
        else if (skipChars > 0) skipChars--;
        continue;
      }
      if (next === "_") {
        i++;
        if (!cur().skip && skipChars === 0) pushText("-");
        else if (skipChars > 0) skipChars--;
        continue;
      }
      if (next === "-") {
        i++;
        if (skipChars > 0) skipChars--;
        continue;
      }

      // Control word: \[a-zA-Z]+(-?\d+)?[ ]?
      RTF_WORD_RE.lastIndex = i;
      const m = RTF_WORD_RE.exec(rtf);
      if (!m) {
        i++;
        continue;
      }
      const word = m[1]!;
      const param = m[2] !== undefined ? Number(m[2]) : undefined;
      i += m[0].length;

      if (word === "stylesheet" && !cur().skip) {
        const parsed = parseRtfStylesheet(rtf, i);
        styles = parsed.styles;
        i = parsed.endIndex;
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (RTF_SKIP_DESTINATIONS.has(word)) {
        cur().skip = true;
        continue;
      }
      if (cur().skip) continue;

      switch (word) {
        case "upr":
          cur().inUpr = true;
          cur().uprChildIndex = 0;
          break;
        case "ud":
          break;
        case "mac": mode = "mac"; break;
        case "ansi": mode = "ansi"; break;
        case "ansicpg": if (param !== undefined && param > 0) codepage = param; break;
        case "margl": if (param !== undefined && param >= 0) marginLeftTwips = param; break;
        case "deftab": if (param !== undefined && param > 0) deftab = param; break;
        case "uc": if (param !== undefined && param >= 0) cur().uc = param; break;
        case "u": {
          if (param !== undefined) {
            const code = param < 0 ? param + 65536 : param;
            pushText(String.fromCharCode(code));
            skipChars = cur().uc;
          }
          break;
        }
        case "plain": {
          const state = cur();
          state.bold = undefined;
          state.italic = undefined;
          state.underline = undefined;
          state.strikeout = undefined;
          state.allCaps = undefined;
          state.hidden = false;
          break;
        }
        case "b": cur().bold = param !== 0; break;
        case "i": cur().italic = param !== 0; break;
        case "ul":
        case "uldb":
        case "ulw":
        case "uld":
          cur().underline = param !== 0;
          break;
        case "ulnone": cur().underline = false; break;
        case "strike":
        case "striked":
          cur().strikeout = param !== 0;
          break;
        case "caps": cur().allCaps = param !== 0; break;
        case "v":
        case "deleted":
          cur().hidden = param !== 0;
          break;
        case "pard": {
          const keptRuns = para.runs;
          const keptHasText = para.hasText;
          const keptPage = para.pageBefore;
          para = defaultParaState();
          para.runs = keptRuns;
          para.hasText = keptHasText;
          para.pageBefore = keptPage;
          break;
        }
        case "s": if (param !== undefined) para.styleId = param; break;
        case "li":
        case "lin":
          if (param !== undefined) para.li = Math.max(0, param);
          break;
        case "fi":
          if (param !== undefined) para.fi = param;
          break;
        case "ql":
        case "qj":
          para.align = "left";
          break;
        case "qc": para.align = "center"; break;
        case "qr": para.align = "right"; break;
        case "tx":
          if (param !== undefined && param > 0) para.tabs.push(param);
          break;
        case "pagebb":
          para.pageBefore = true;
          break;
        case "page":
          // Treat \page as a paragraph boundary without forcing startsNewPage on automatic page breaks.
          if (para.hasText) flushParagraph();
          break;
        case "par":
          flushParagraph();
          break;
        case "line":
          pushText("\n");
          break;
        case "tab":
          if (!para.hasText) para.leadingTabs++;
          else pushText(" ");
          break;
        case "trowd":
          inTableRow = true;
          tableCell = 0;
          break;
        case "intbl":
          para.inTable = true;
          break;
        case "cell":
          flushParagraph(true);
          tableCell++;
          break;
        case "row":
          if (inTableRow) {
            tableRow++;
            tableCell = 0;
            inTableRow = false;
          }
          break;
        case "emdash": pushText("\u2014"); break;
        case "endash": pushText("\u2013"); break;
        case "lquote": pushText("\u2018"); break;
        case "rquote": pushText("\u2019"); break;
        case "ldblquote": pushText("\u201C"); break;
        case "rdblquote": pushText("\u201D"); break;
        case "bullet": pushText("\u2022"); break;
        case "enspace":
        case "emspace":
        case "qmspace":
          pushText(" ");
          break;
        default:
          break;
      }
      continue;
    }

    // Plain character
    flushHexBytes();
    i++;
    if (cur().skip || cur().hidden) continue;
    if (skipChars > 0) {
      skipChars--;
      continue;
    }
    pushText(ch);
  }

  flushHexBytes();
  if (para.runs.length) flushParagraph();

  const hasExplicitStyles = blocks.some((b) => b.styleType !== undefined);
  return classifyLayoutDocument({
    blocks,
    marginLeft: marginLeftTwips !== undefined ? marginLeftTwips / 1440 : undefined,
    hasExplicitStyles,
  });
}

// ----- HTML screenplay parser ------------------------------------------------------------------------------

const HTML_ENTITIES: Record<string, string> = {
  // Core XML & whitespace
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009", shy: "", zwnj: "\u200c", zwj: "\u200d",
  // Punctuation, quotes & symbols
  mdash: "\u2014", ndash: "\u2013", minus: "\u2212", lsquo: "\u2018", rsquo: "\u2019",
  ldquo: "\u201C", rdquo: "\u201D", sbquo: "\u201A", bdquo: "\u201E",
  laquo: "\u00AB", raquo: "\u00BB", lsaquo: "\u2039", rsaquo: "\u203A",
  hellip: "\u2026", bull: "\u2022", middot: "\u00B7", prime: "\u2032", Prime: "\u2033",
  copy: "\u00A9", reg: "\u00AE", trade: "\u2122", deg: "\u00B0",
  cent: "\u00A2", pound: "\u00A3", euro: "\u20AC", yen: "\u00A5",
  sect: "\u00A7", para: "\u00B6", dagger: "\u2020", Dagger: "\u2021", permil: "\u2030",
  iexcl: "\u00A1", iquest: "\u00BF", plusmn: "\u00B1", times: "\u00D7", divide: "\u00F7",
  frac14: "\u00BC", frac12: "\u00BD", frac34: "\u00BE",
  larr: "\u2190", uarr: "\u2191", rarr: "\u2192", darr: "\u2193", harr: "\u2194",
  // Latin-1 & common extended screenplay letters (case-sensitive)
  Agrave: "\u00C0", Aacute: "\u00C1", Acirc: "\u00C2", Atilde: "\u00C3", Auml: "\u00C4", Aring: "\u00C5", AElig: "\u00C6",
  Ccedil: "\u00C7", Egrave: "\u00C8", Eacute: "\u00C9", Ecirc: "\u00CA", Euml: "\u00CB",
  Igrave: "\u00CC", Iacute: "\u00CD", Icirc: "\u00CE", Iuml: "\u00CF", ETH: "\u00D0", Ntilde: "\u00D1",
  Ograve: "\u00D2", Oacute: "\u00D3", Ocirc: "\u00D4", Otilde: "\u00D5", Ouml: "\u00D6", Oslash: "\u00D8", OElig: "\u0152",
  Ugrave: "\u00D9", Uacute: "\u00DA", Ucirc: "\u00DB", Uuml: "\u00DC", Yacute: "\u00DD", Yuml: "\u0178", THORN: "\u00DE",
  szlig: "\u00DF",
  agrave: "\u00E0", aacute: "\u00E1", acirc: "\u00E2", atilde: "\u00E3", auml: "\u00E4", aring: "\u00E5", aelig: "\u00E6",
  ccedil: "\u00E7", egrave: "\u00E8", eacute: "\u00E9", ecirc: "\u00EA", euml: "\u00EB",
  igrave: "\u00EC", iacute: "\u00ED", icirc: "\u00EE", iuml: "\u00EF", eth: "\u00F0", ntilde: "\u00F1",
  ograve: "\u00F2", oacute: "\u00F3", ocirc: "\u00F4", otilde: "\u00F5", ouml: "\u00F6", oslash: "\u00F8", oelig: "\u0153",
  ugrave: "\u00F9", uacute: "\u00FA", ucirc: "\u00FB", uuml: "\u00FC", yacute: "\u00FD", thorn: "\u00FE", yuml: "\u00FF",
  Scaron: "\u0160", scaron: "\u0161",
};

let htmlEntityDecoder: { innerHTML: string; value: string } | null | undefined;

function decodeUnknownHtmlEntity(entity: string): string | undefined {
  if (htmlEntityDecoder === undefined) {
    const doc = (globalThis as { document?: { createElement(tag: string): { innerHTML: string; value: string } } }).document;
    htmlEntityDecoder = doc ? doc.createElement("textarea") : null;
  }
  if (!htmlEntityDecoder) return undefined;
  htmlEntityDecoder.innerHTML = entity;
  const decoded = htmlEntityDecoder.value;
  return decoded !== entity ? decoded : undefined;
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]+));/g, (full, hex, dec, named: string | undefined) => {
    if (hex) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (!named) return full;
    return HTML_ENTITIES[named] ?? HTML_ENTITIES[named.toLowerCase()] ?? decodeUnknownHtmlEntity(full) ?? full;
  });
}

function parseCssLengthInches(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = /^\s*(-?\d+(?:\.\d+)?|\.\d+)\s*(in|pt|px|cm|mm|em|rem|%)?\s*$/i.exec(raw);
  if (!m) return undefined;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = (m[2] ?? "px").toLowerCase();
  switch (unit) {
    case "in": return value;
    case "pt": return value / 72;
    case "px": return value / 96;
    case "cm": return value / 2.54;
    case "mm": return value / 25.4;
    case "em":
    case "rem":
      return (value * 12) / 72;
    case "%": return (value / 100) * 6.5;
    default: return undefined;
  }
}

function parseStyleDecl(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!key || !val) continue;
    out[key] = val;
    if (key === "margin" || key === "padding") {
      const parts = val.split(/\s+/);
      const left = parts[3] ?? parts[1] ?? parts[0];
      if (left) out[`${key}-left`] = left;
    }
  }
  return out;
}

function extractCssClassRules(html: string): Map<string, Record<string, string>> {
  const rules = new Map<string, Record<string, string>>();
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(html))) {
    const css = sm[1]!.replace(/\/\*[\s\S]*?\*\//g, "");
    const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
    let rm: RegExpExecArray | null;
    while ((rm = ruleRe.exec(css))) {
      const decls = parseStyleDecl(rm[2]!);
      for (const selector of rm[1]!.split(",")) {
        const cls = /\.([A-Za-z0-9_-]+)\s*$/.exec(selector.trim());
        if (cls) {
          const prev = rules.get(cls[1]!) ?? {};
          rules.set(cls[1]!, { ...prev, ...decls });
        }
      }
    }
  }
  return rules;
}

const ATTR_RE = /([a-zA-Z][a-zA-Z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(raw))) {
    out[m[1]!.toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

const HTML_BLOCK_TAGS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre", "td", "th"]);
const HTML_P_CLOSING_TAGS = new Set([
  ...HTML_BLOCK_TAGS, "section", "article", "header", "footer", "main", "nav", "aside", "ul", "ol", "dl", "table", "hr", "form", "address", "fieldset", "figure",
]);
const HTML_SKIP_TAGS = new Set(["head", "style", "script", "title", "noscript", "svg"]);
const HTML_VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

interface HtmlInlineState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeout: boolean;
  allCaps: boolean;
}

interface HtmlBlockCtx {
  tag: string;
  inlineDepth: number;
  styleType?: ElementType;
  left: number;
  firstIndent: number;
  align: "left" | "center" | "right";
  startsNewPage?: boolean;
  tableRow?: number;
  tableCell?: number;
}

export function parseHtmlScreenplay(html: string): ParsedPaste | null {
  if (!html || html.length > MAX_RICH_CHARS || !/</.test(html)) return null;
  const classRules = extractCssClassRules(html);

  const blocks: LayoutBlock[] = [];
  let currentRuns: Run[] = [];
  const blockStack: HtmlBlockCtx[] = [];
  const inlineStack: HtmlInlineState[] = [{ bold: false, italic: false, underline: false, strikeout: false, allCaps: false }];
  let skipDepth = 0;
  let tableRow = 0;
  let tableCell = -1;
  let inRow = false;

  const activeBlock = () => blockStack.at(-1);

  const flushBlock = () => {
    const runs = normalizeRuns(currentRuns);
    currentRuns = [];
    if (!runs.length) return;
    const ctx = activeBlock();
    blocks.push({
      runs,
      styleType: ctx?.styleType,
      left: ctx?.left ?? 0,
      firstIndent: ctx?.firstIndent ?? 0,
      align: ctx?.align ?? "left",
      startsNewPage: ctx?.startsNewPage,
      tableRow: ctx?.tableRow,
      tableCell: ctx?.tableCell,
    });
  };

  const pushText = (raw: string) => {
    const inPre = blockStack.some((b) => b.tag === "pre");
    const normalized = decodeHtmlEntities(raw).replace(/\r\n?/g, "\n");
    const decoded = inPre ? normalized : normalized.replace(/[ \t\n]+/g, " ");
    if (!decoded) return;
    const st = inlineStack.at(-1)!;
    const run: Run = { text: decoded };
    if (st.bold) run.bold = true;
    if (st.italic) run.italic = true;
    if (st.underline) run.underline = true;
    if (st.strikeout) run.strikeout = true;
    if (st.allCaps) run.allCaps = true;
    currentRuns.push(run);
  };

  const tokenRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokenRe.exec(html))) {
    const full = tm[0]!;
    if (full.startsWith("<!--")) continue;
    if (tm[3] !== undefined) {
      if (skipDepth === 0) pushText(tm[3]);
      continue;
    }

    const closing = full.startsWith("</");
    const tag = tm[1]!.toLowerCase();
    const selfClosing = full.endsWith("/>") || HTML_VOID_TAGS.has(tag);
    const attrs = tm[2] ?? "";

    if (HTML_SKIP_TAGS.has(tag)) {
      if (closing) skipDepth = Math.max(0, skipDepth - 1);
      else if (!selfClosing) skipDepth++;
      continue;
    }
    if (skipDepth > 0) continue;

    if (tag === "br") {
      if (currentRuns.length) flushBlock();
      continue;
    }

    if (tag === "tr") {
      if (closing) {
        if (inRow) { tableRow++; inRow = false; tableCell = -1; }
      } else {
        inRow = true;
        tableCell = -1;
      }
      continue;
    }

    if (closing) {
      if (HTML_BLOCK_TAGS.has(tag)) {
        flushBlock();
        let closedDepth: number | undefined;
        for (let k = blockStack.length - 1; k >= 0; k--) {
          if (blockStack[k]!.tag === tag) {
            closedDepth = blockStack[k]!.inlineDepth;
            blockStack.splice(k);
            break;
          }
        }
        if (closedDepth !== undefined) inlineStack.length = Math.min(inlineStack.length, Math.max(1, closedDepth));
        else if (inlineStack.length > 1) inlineStack.pop();
      } else if (inlineStack.length > 1) {
        inlineStack.pop();
      }
      continue;
    }

    // In HTML5, block and sectioning elements implicitly close an open <p> and unwind any inline tags opened inside it.
    if (HTML_P_CLOSING_TAGS.has(tag) && blockStack.at(-1)?.tag === "p") {
      if (currentRuns.length) flushBlock();
      const closed = blockStack.pop()!;
      inlineStack.length = Math.min(inlineStack.length, Math.max(1, closed.inlineDepth));
    }

    const blockInlineDepth = inlineStack.length;

    // Opening tag: merge class CSS rules and inline style.
    const attrMap = attrs ? parseAttrs(attrs) : {};
    const classes = (attrMap.class ?? "").split(/\s+/).filter(Boolean);
    const mergedCss: Record<string, string> = {};
    for (const cls of classes) {
      const rule = classRules.get(cls);
      if (rule) Object.assign(mergedCss, rule);
    }
    const inlineStyle = attrMap.style;
    if (inlineStyle) Object.assign(mergedCss, parseStyleDecl(inlineStyle));

    const prevInline = inlineStack.at(-1)!;
    const nextInline: HtmlInlineState = { ...prevInline };
    if (tag === "b" || tag === "strong") nextInline.bold = true;
    if (tag === "i" || tag === "em") nextInline.italic = true;
    if (tag === "u") nextInline.underline = true;
    if (tag === "s" || tag === "strike" || tag === "del") nextInline.strikeout = true;

    const fw = mergedCss["font-weight"]?.toLowerCase();
    if (fw === "bold" || fw === "bolder" || (fw && Number(fw) >= 600)) nextInline.bold = true;
    else if (fw === "normal" || (fw && Number(fw) <= 400)) nextInline.bold = false;
    const fs = mergedCss["font-style"]?.toLowerCase();
    if (fs === "italic" || fs === "oblique") nextInline.italic = true;
    else if (fs === "normal") nextInline.italic = false;
    const td = (mergedCss["text-decoration"] ?? mergedCss["text-decoration-line"] ?? "").toLowerCase();
    if (td.includes("underline")) nextInline.underline = true;
    if (td.includes("line-through")) nextInline.strikeout = true;
    if (td === "none") { nextInline.underline = false; nextInline.strikeout = false; }
    if (mergedCss["text-transform"]?.toLowerCase() === "uppercase") nextInline.allCaps = true;

    if (!selfClosing) inlineStack.push(nextInline);

    if (HTML_BLOCK_TAGS.has(tag)) {
      if (currentRuns.length) flushBlock();
      if (tag === "td" || tag === "th") tableCell++;

      const parent = activeBlock();
      // Do NOT inherit styleType from container <div>s onto child paragraphs.
      const dataType =
        mapStyleName(attrMap["data-type"], false) ??
        mapStyleName(attrMap["data-element"], false) ??
        mapStyleName(attrMap["data-element-type"], false) ??
        classes.map((c) => mapStyleName(c, false)).find((t) => t !== undefined);

      const marginLeft = Math.max(0, parseCssLengthInches(mergedCss["margin-left"]) ?? 0);
      const paddingLeft = Math.max(0, parseCssLengthInches(mergedCss["padding-left"]) ?? 0);
      const textIndent = parseCssLengthInches(mergedCss["text-indent"]) ?? 0;
      const alignRaw = (mergedCss["text-align"] ?? attrMap.align ?? "").toLowerCase();
      const align: "left" | "center" | "right" =
        alignRaw === "center" ? "center"
          : alignRaw === "right" || alignRaw === "end" ? "right"
            : alignRaw === "left" || alignRaw === "start" || alignRaw === "justify" ? "left"
              : (parent?.align ?? "left");
      const pageBreak =
        mergedCss["page-break-before"]?.toLowerCase() === "always" ||
        mergedCss["break-before"]?.toLowerCase() === "page";

      const ctx: HtmlBlockCtx = {
        tag,
        inlineDepth: blockInlineDepth,
        styleType: dataType,
        left: (parent?.left ?? 0) + marginLeft + paddingLeft,
        firstIndent: textIndent,
        align,
        startsNewPage: pageBreak || undefined,
        tableRow: inRow && tableCell >= 0 ? tableRow : parent?.tableRow,
        tableCell: inRow && tableCell >= 0 ? tableCell : parent?.tableCell,
      };
      if (!selfClosing) blockStack.push(ctx);
    }
  }

  if (currentRuns.length) flushBlock();
  if (!blocks.length) return null;

  // Treat HTML classes as explicit screenplay styles only when an unambiguous screenplay class appears
  // or at least two distinct screenplay element types are present (so generic `.action` alone on a web page doesn't trip).
  const distinctTypes = new Set<ElementType>();
  let hasStrongType = false;
  for (const b of blocks) {
    if (b.styleType) {
      distinctTypes.add(b.styleType);
      if (STRONG_HTML_TYPES.has(b.styleType)) hasStrongType = true;
    }
  }
  const hasExplicitStyles = hasStrongType || distinctTypes.size >= 2;
  if (!hasExplicitStyles) {
    for (const b of blocks) b.styleType = undefined;
  }

  return classifyLayoutDocument({ blocks, hasExplicitStyles });
}

// ----- Plain-text screenplay parser (Fountain + compact single-newline + space-indented layout) ------------

const FOUNTAIN_INLINE_EMPHASIS_RE = /(?:^|[\s(])(?:\*\*[^*\n]+\*\*|\*[^*\n]+\*|_[^_\n]+_)(?:$|[\s.,!?;:)])/;

/** True when a plain-text block uses space column indentation matching a formatted screenplay (e.g. Text with Layout). */
function parseIndentedPlainText(normalized: string): Paragraph[] | null {
  const rawLines = normalized.split("\n");
  for (const raw of rawLines) {
    // Indented Fountain scripts (with markers or emphasis) must go to parseFountain, not column layout parsing.
    if (FOUNTAIN_MARKER_LINE_RE.test(raw) || FOUNTAIN_INLINE_EMPHASIS_RE.test(raw)) return null;
  }
  const measured = rawLines.map((raw) => {
    const expanded = raw.replace(/\t/g, "    ");
    const trimmed = expanded.trim();
    const indent = trimmed ? expanded.length - expanded.trimStart().length : 0;
    return { raw: expanded, trimmed, indent };
  });
  const nonEmptyIndents: number[] = [];
  for (const l of measured) {
    if (!l.trimmed) continue;
    nonEmptyIndents.push(l.indent);
  }
  if (nonEmptyIndents.length < 2) return null;

  const { min: minIndent, max: maxIndent } = minMax(nonEmptyIndents);
  // Require real Courier screenplay column spacing (e.g. Character >= +17 cols, Dialogue >= +8 cols),
  // not light tab indentation used in readable Fountain files.
  if (maxIndent - minIndent < 17) return null;

  let hasDeepCueAndDialogue = false;
  let hasDeepTransition = false;
  for (let i = 0; i < measured.length; i++) {
    const l = measured[i]!;
    if (!l.trimmed) continue;
    const d = l.indent - minIndent;
    if (d >= 26 && isTransitionText(l.trimmed)) hasDeepTransition = true;
    if (d >= 17 && isLikelyCharacterCue(l.trimmed)) {
      const next = measured[i + 1];
      if (next?.trimmed && next.indent - minIndent >= 8 && next.indent - minIndent < d) {
        hasDeepCueAndDialogue = true;
      }
    }
  }
  if (!hasDeepCueAndDialogue && !hasDeepTransition) return null;

  const bandOf = (indent: number, text: string): "base" | "dialogue" | "parenthetical" | "character" | "transition" => {
    const d = indent - minIndent;
    if (d >= 34 || (d >= 26 && isTransitionText(text))) return "transition";
    if (d >= 17) return isParentheticalText(text) ? "parenthetical" : "character";
    if (d >= 13 && isParentheticalText(text)) return "parenthetical";
    if (d >= 6) return "dialogue";
    return "base";
  };

  const blocks: LayoutBlock[] = [];
  let i = 0;
  while (i < measured.length) {
    const line = measured[i]!;
    if (!line.trimmed) { i++; continue; }
    const band = bandOf(line.indent, line.trimmed);
    const parts = [line.trimmed];
    const startIndent = line.indent;
    i++;
    if (band === "base" || band === "dialogue") {
      while (i < measured.length && measured[i]!.trimmed) {
        const next = measured[i]!;
        const nextBand = bandOf(next.indent, next.trimmed);
        if (nextBand !== band) break;
        if (band === "base" && (isSceneHeadingText(next.trimmed) || isTransitionText(next.trimmed))) break;
        if (band === "base" && isSceneHeadingText(parts[0]!)) break;
        if (isParentheticalText(next.trimmed)) break;
        parts.push(next.trimmed);
        i++;
      }
    }
    const leftInches = (startIndent - minIndent) / 10;
    blocks.push({
      runs: [{ text: parts.join(" ") }],
      left: leftInches,
      firstIndent: 0,
      align: band === "transition" ? "right" : "left",
    });
  }

  const classified = classifyLayoutDocument({ blocks, hasExplicitStyles: false });
  return classified?.paragraphs ?? null;
}

/**
 * True only when a multi-line plain-text script has NO blank lines between elements (like Final Draft's
 * plain-text clipboard flavor) and no Fountain markup markers. Scripts with blank lines or Fountain
 * syntax go straight to `parseFountain`.
 */
function looksLikeCompactScreenplay(lines: readonly string[]): boolean {
  let nonEmptyCount = 0;
  let blankCount = 0;
  let headingOrTransCount = 0;
  let cueCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      if (nonEmptyCount > 0) blankCount++;
      continue;
    }
    // Any Fountain syntax marker or inline emphasis means this is Fountain, not a Final Draft plain-text dump.
    if (FOUNTAIN_MARKER_LINE_RE.test(raw) || FOUNTAIN_INLINE_EMPHASIS_RE.test(raw)) return false;
    nonEmptyCount++;

    const nextTrimmed = lines[i + 1]?.trim() ?? "";
    const nextLooksLikeDialogue =
      nextTrimmed.length > 0 &&
      !isSceneHeadingText(nextTrimmed) &&
      !isTransitionText(nextTrimmed) &&
      (isParentheticalText(nextTrimmed) || nextTrimmed !== nextTrimmed.toUpperCase());
    if (isSceneHeadingText(trimmed) || stripNumberedHeading(trimmed) !== null || isTransitionText(trimmed)) {
      headingOrTransCount++;
    } else if (isLikelyCharacterCue(trimmed) && nextLooksLikeDialogue) {
      cueCount++;
    }
  }

  if (nonEmptyCount < 2) return false;
  // Standard Fountain uses blank lines to separate blocks; compact mode is only for blank-line-free dumps.
  if (blankCount > 0) return false;
  // Require a scene heading/transition (which Fountain would swallow into action without blank lines),
  // or at least two separate character cues with dialogue between them.
  return headingOrTransCount >= 1 || cueCount >= 2;
}

function markCompactDual(paragraphs: Paragraph[], rightStart: number): void {
  let left = rightStart - 1;
  while (left >= 0 && (paragraphs[left]!.type === "dialogue" || paragraphs[left]!.type === "parenthetical")) left--;
  if (left < 0 || paragraphs[left]!.type !== "character" || paragraphs[left]!.dual) return;
  const block = newId();
  for (let k = left; k < rightStart; k++) paragraphs[k]!.dual = { block, side: 1 };
  for (let k = rightStart; k < paragraphs.length; k++) paragraphs[k]!.dual = { block, side: 2 };
}

function parseCompactScreenplay(lines: readonly string[]): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let inSpeech = false;
  let hasDialogueInSpeech = false;
  let pendingDualRightStart = -1;

  const flushDual = () => {
    if (pendingDualRightStart >= 0) {
      markCompactDual(paragraphs, pendingDualRightStart);
      pendingDualRightStart = -1;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const nextTrimmed = lines[i + 1]?.trim() ?? "";
    let type: ElementType;
    let text = trimmed;

    const numbered = stripNumberedHeading(trimmed);
    if (isSceneHeadingText(trimmed) || numbered) {
      flushDual();
      type = "sceneHeading";
      if (numbered) text = numbered.heading;
      const hashMatch = SCENE_NUMBER_HASH_RE.exec(text);
      if (hashMatch) text = text.slice(0, hashMatch.index).trim();
      inSpeech = false;
      hasDialogueInSpeech = false;
    } else if (isTransitionText(trimmed)) {
      flushDual();
      type = "transition";
      inSpeech = false;
      hasDialogueInSpeech = false;
    } else if (END_OF_ACT_RE.test(trimmed) && trimmed === trimmed.toUpperCase()) {
      flushDual();
      type = "endOfAct";
      inSpeech = false;
      hasDialogueInSpeech = false;
    } else if (NEW_ACT_RE.test(trimmed) && trimmed === trimmed.toUpperCase()) {
      flushDual();
      type = "newAct";
      inSpeech = false;
      hasDialogueInSpeech = false;
    } else if (inSpeech && isParentheticalText(trimmed)) {
      type = "parenthetical";
      hasDialogueInSpeech = false;
    } else if (inSpeech && !hasDialogueInSpeech) {
      // Immediately after a character cue or parenthetical: always dialogue (even shouted ALL CAPS).
      type = "dialogue";
      hasDialogueInSpeech = true;
    } else if (
      isLikelyCharacterCue(trimmed) &&
      nextTrimmed.length > 0 &&
      !isSceneHeadingText(nextTrimmed) &&
      !isTransitionText(nextTrimmed)
    ) {
      flushDual();
      const withoutCaret = stripDualCaret(trimmed);
      if (withoutCaret !== null) {
        text = withoutCaret;
        pendingDualRightStart = paragraphs.length;
      }
      type = "character";
      inSpeech = true;
      hasDialogueInSpeech = false;
    } else {
      flushDual();
      type = "action";
      inSpeech = false;
      hasDialogueInSpeech = false;
    }

    const runs = applyElementCasing(type, [{ text }]);
    const id = newId();
    const p: Paragraph = { id, type, runs };
    if (type === "sceneHeading") p.sceneId = id;
    paragraphs.push(p);
  }

  flushDual();
  return paragraphs;
}

const FOUNTAIN_CORE_TITLE_KEYS = new Set([
  "title", "credit", "author", "authors", "source", "draft date", "date", "contact", "copyright", "revision", "watermark",
]);

export function isFountainTitlePage(fields: readonly { key: string }[]): boolean {
  return fields.some((f) => FOUNTAIN_CORE_TITLE_KEYS.has(f.key.trim().toLowerCase()));
}

export function parseScreenplayText(text: string): Paragraph[] {
  if (!text || text.length > MAX_TEXT_CHARS) return [];
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized) return [];

  // 1. Raw FDX XML pasted as text.
  const fdx = parseFdxPaste(normalized);
  if (fdx) return fdx;

  // 2. Space/tab column-indented screenplay layout (e.g. Final Draft "Text with Layout" or indented plain text).
  const indented = parseIndentedPlainText(normalized);
  if (indented) return indented;

  // 3. Compact screenplay text with no blank lines between elements (e.g. Final Draft plain-text copy).
  const lines = normalized.split("\n");
  if (looksLikeCompactScreenplay(lines)) {
    const compact = parseCompactScreenplay(lines);
    if (compact.length) return compact;
  }

  // 4. Standard Fountain: strip real title-page blocks, but preserve standalone prose like "Notes: call Bob".
  const parsed = parseFountain(normalized + "\n");
  if (parsed.paragraphs.length) {
    if (!parsed.titlePage.length || isFountainTitlePage(parsed.titlePage)) return parsed.paragraphs;
    return parseFountain("\n" + normalized + "\n").paragraphs;
  }
  return [{ id: newId(), type: "action", runs: [{ text: normalized }] }];
}

/**
 * Parse external clipboard flavors (FDX XML, RTF, HTML, plain text) into screenplay paragraphs.
 * Returns null when nothing parseable is present or input exceeds safe size bounds.
 */
export function parseExternalClipboard(input: ClipboardInput): ParsedPaste | null {
  const text = input.text && input.text.length <= MAX_TEXT_CHARS ? input.text : undefined;

  // 1. FDX XML in plain text.
  if (text) {
    const fdx = parseFdxPaste(text);
    if (fdx) return { paragraphs: fdx, structured: true };
  }

  // 2. RTF (Final Draft, Fade In, Movie Magic Screenwriter, Word, Pages, TextEdit).
  if (input.rtf && input.rtf.length <= MAX_RICH_CHARS) {
    const fromRtf = parseRtfScreenplay(input.rtf);
    if (fromRtf && fromRtf.paragraphs.length) return fromRtf;
  }

  // 3. HTML (WriterDuet, WriterSolo, Arc Studio, Celtx, Google Docs, web editors).
  if (input.html && input.html.length <= MAX_RICH_CHARS) {
    const fromHtml = parseHtmlScreenplay(input.html);
    if (fromHtml && fromHtml.paragraphs.length) return fromHtml;
  }

  // 4. Plain text fallback (indented layout, compact Final Draft plain text, Fountain).
  if (!text) return null;
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized) return null;
  if (!normalized.includes("\n")) return { paragraphs: [{ id: newId(), type: "action", runs: [{ text: normalized }] }], structured: false };
  const paragraphs = parseScreenplayText(normalized);
  if (!paragraphs.length) return null;
  return { paragraphs, structured: false };
}
