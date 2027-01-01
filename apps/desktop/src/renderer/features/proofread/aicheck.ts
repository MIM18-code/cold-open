// "Check with AI": split the script into scene-sized chunks, ask the provider for typo, grammar and continuity
// findings as JSON anchored by exact quotes, and keep only findings whose quote appears verbatim in the paragraph. Nothing the
// model says is applied; each kept finding goes through the same accept or ignore list as the engine's.
import { type Finding, type Paragraph, checkedText, findingContext, findingId, parseCue } from "@screenplay/engine";

export interface ChunkLine {
  /** Number the model sees for this paragraph, from 1. */
  n: number;
  paragraph: Paragraph;
  text: string;
}

export interface Chunk {
  lines: ChunkLine[];
  text: string;
}

const SKIPPED = new Set(["section", "synopsis", "note"]);

function lineText(paragraph: Paragraph): string {
  return checkedText(paragraph).replace(/\u0001/g, " ").replace(/\n/g, " ");
}

/** Whether a span of the paragraph holds a line break or an inline note, which the model saw as spaces. */
export const spansBreak = (paragraph: Paragraph, from: number, to: number): boolean => /[\n\u0001]/.test(checkedText(paragraph).slice(from, to));

/** Group paragraphs into chunks that end at scene boundaries where possible and never exceed `maxChars` unless one scene does. */
export function chunkParagraphs(paragraphs: readonly Paragraph[], maxChars: number): Chunk[] {
  const scenes: Paragraph[][] = [];
  for (const paragraph of paragraphs) {
    if (SKIPPED.has(paragraph.type)) continue;
    if (paragraph.type === "sceneHeading" || !scenes.length) scenes.push([]);
    scenes.at(-1)!.push(paragraph);
  }
  const chunks: Chunk[] = [];
  let current: Paragraph[] = [];
  let size = 0;
  const flush = () => {
    if (current.length) chunks.push(makeChunk(current));
    current = [];
    size = 0;
  };
  for (const scene of scenes) {
    const sceneSize = scene.reduce((n, p) => n + lineText(p).length + 16, 0);
    if (current.length && size + sceneSize > maxChars) flush();
    if (sceneSize > maxChars) {
      // One long scene: split it between paragraphs.
      for (const paragraph of scene) {
        const length = lineText(paragraph).length + 16;
        if (current.length && size + length > maxChars) flush();
        current.push(paragraph);
        size += length;
      }
      continue;
    }
    current.push(...scene);
    size += sceneSize;
  }
  flush();
  return chunks;
}

function makeChunk(paragraphs: Paragraph[]): Chunk {
  const lines = paragraphs.map((paragraph, index) => ({ n: index + 1, paragraph, text: lineText(paragraph) }));
  return { lines, text: lines.map((line) => `P${line.n} [${line.paragraph.type}] ${line.text}`).join("\n") };
}

export const AI_CHECK_SYSTEM = [
  "You proofread screenplay excerpts. Report every clear mistake of these kinds:",
  '- "typo": misspelled words, repeated or missing words, and names spelled two different ways',
  '- "grammar": a wrong word that sounds right (their for they\'re, your for you\'re, its for it\'s, then for than, could of for could have), a subject and verb that don\'t agree, a wrong verb form, a wrong pronoun form, a missing or extra apostrophe',
  '- "continuity": slips visible inside the excerpt, such as a prop, age or time of day that contradicts an earlier line',
  "The rules differ by element type.",
  "[dialogue], [parenthetical] and [lyrics]: characters break grammar on purpose, and some are still learning English. Report only misspelled words, a word typed twice by accident, and mistakes an audience could not hear, such as their for they're. Leave everything an audience would hear alone: slang, dialect, accents, broken English, a for an, double negatives, missing words, wrong verb forms, unfinished sentences.",
  "[action]: report every grammar mistake, including him, her, he or she in the wrong place (\"Him and Ray enter\"). Action is written in the present tense and often in fragments. Dropped subjects, sentences without a verb and a clipped style without articles are normal. But when a sentence uses articles and one is missing by accident, as in \"A kettle whistles in kitchen\", report it.",
  "Do not comment on story, style, pacing, punctuation style or the quality of dialogue. Do not suggest rewrites. Stay quiet and factual.",
  "Each line of the excerpt starts with its paragraph number and element type, like: P3 [dialogue] text.",
  'Answer with one JSON object and nothing else: {"findings":[{"paragraph":3,"quote":"exact words copied from that paragraph","kind":"grammar","message":"what is wrong, in under 12 words","replacement":"the corrected quote, for typo and grammar only"}]}.',
  'kind is "typo", "grammar" or "continuity". Report each mistake once, on its own. Copy quote exactly as written, letter for letter, and keep it to the few words that are wrong. If nothing is wrong, answer {"findings":[]}.',
].join("\n");

export function checkPrompt(chunk: Chunk, names: readonly string[]): string {
  const known = names.length ? `Character names used in this script: ${names.join(", ")}.\n\n` : "";
  return `${known}Excerpt:\n${chunk.text}`;
}

/** The distinct character names in a script, for the prompt. */
export function characterNames(paragraphs: readonly Paragraph[]): string[] {
  const names = new Set<string>();
  for (const paragraph of paragraphs) {
    if (paragraph.type !== "character") continue;
    const cue = parseCue(checkedText(paragraph));
    if (cue) names.add(cue.name);
  }
  return [...names].slice(0, 40);
}

function extractJson(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const object = text.indexOf("{"), list = text.indexOf("[");
  // A list inside an object that never closes is the start of a cut-off answer, not the whole of it.
  for (const candidate of [text, text.slice(object, text.lastIndexOf("}") + 1), ...(object < 0 || list < object ? [text.slice(list, text.lastIndexOf("]") + 1)] : [])]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next shape.
    }
  }
  return null;
}

const isFinding = (item: any): boolean => typeof item?.quote === "string" && !!item.quote.trim() && item.quote.length <= 240 && typeof item.message === "string" && !!item.message.trim();

/** The findings in an answer, or null when it isn't the list that was asked for, such as {"error": "bad request"}. */
function findingList(raw: string): any[] | null {
  const parsed = extractJson(raw) as { findings?: unknown } | unknown[] | null;
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : null;
  return list && (!list.length || list.some(isFinding)) ? list : null;
}

/** Whether the answer is a list of findings. Anything else is an error, not "nothing found". */
export const isReadable = (raw: string): boolean => findingList(raw) !== null;

/** Edits (insert, delete, replace) between two short strings. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

/**
 * A typo fix changes a few letters, and a grammar fix a word or two ("Him and Ray goes" to "He and Ray go"). Anything
 * bigger is a rewrite, or the model's fix for a different, shorter quote.
 */
const isSmallFix = (quote: string, fix: string, grammar: boolean) =>
  distance(quote, fix) <= (grammar ? Math.max(6, Math.floor(quote.length / 4)) : Math.max(3, Math.floor(quote.length / 5)));

/**
 * Where in the model's quote a typo or grammar fix applies. A model sometimes quotes a whole line and gives only the corrected
 * word; then the fix narrows to the one word it corrects, so Accept can't replace the line with that word. When no
 * single word in the quote fits, there is no fix: the finding stays, with nothing to accept.
 */
function fixSpan(quote: string, fix: string, grammar: boolean): { offset: number; length: number; fix?: string } {
  const whole = { offset: 0, length: quote.length };
  const words = [...quote.matchAll(/[\p{L}\p{N}'’-]+/gu)];
  const word = fix.trim();
  if (/^\S+$/.test(word) && words.length > 1) {
    // "in side" to "inside": the fix joins the quoted pieces.
    if (quote.replace(/\s+/g, "").toLowerCase() === word.toLowerCase()) return { ...whole, fix: word };
    // "the the" to "the": the quote is the fix twice, with nothing but space between.
    if (new RegExp(`^(${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})\\s+\\1$`, "iu").test(quote)) return { ...whole, fix: word };
    // The span is a bare word, so the fix loses its punctuation too ("coffee." for "cofee" would leave "coffee..").
    const bare = word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    const candidates = bare ? words.filter((w) => w[0] !== bare && distance(w[0], bare) < w[0].length && distance(w[0], bare) <= Math.max(2, Math.floor(bare.length / 3))) : [];
    return candidates.length === 1 ? { offset: candidates[0]!.index, length: candidates[0]![0].length, fix: bare } : whole;
  }
  // "whistles in kitchen" to "whistles in the kitchen": mark the word before the missing one. Where a sentence or clause
  // starts with it, mark the word after: "Phone rings" to "The phone rings".
  const now = [...fix.matchAll(/[\p{L}\p{N}'’-]+/gu)], at = now.findIndex((w, i) => w[0] !== words[i]?.[0]);
  if (words.length && now.length === words.length + 1 && now[at]![0].length <= 6) {
    const before = words[at - 1], after = words[at], joined = before && (!after || /^\s+$/.test(quote.slice(before.index + before[0].length, after.index)));
    const beside = joined ? before : after!, narrow = { offset: beside.index, length: beside[0].length, fix: joined ? `${beside[0]} ${now[at]![0]}` : `${now[at]![0]} ${now[at + 1]![0]}` };
    const lowered = joined || now[at + 1]![0].toLowerCase() === beside[0].toLowerCase();
    if (lowered && quote.slice(0, narrow.offset) + narrow.fix + quote.slice(narrow.offset + narrow.length) === fix) return narrow;
  }
  // "the the counter" to "the counter": only the repeat goes, however long the word.
  if (quote.replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}'’]+)\s+\1(?![\p{L}\p{N}])/giu, "$1") === fix) return { ...whole, fix };
  return isSmallFix(quote, fix, grammar) ? { ...whole, fix } : whole;
}

/** Whether a stretch of text starts and ends where words do: "can" in "can't" and "form" in "reform" don't. */
export function atWordEdges(text: string, from: number, to: number): boolean {
  for (const { index, 0: word } of text.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu))
    for (const edge of [from, to]) if (index < edge && edge < index + word.length) return false;
  return true;
}

/** Where the quote stands in the line as whole words. */
function wholeMatches(text: string, quote: string): number[] {
  const out: number[] = [];
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) if (atWordEdges(text, at, at + quote.length)) out.push(at);
  return out;
}

/** `proposed` is the fix for a finding that has none to accept because it isn't clear where it goes. */
export type AiFinding = Finding & { proposed?: string };

/** Findings from the model's answer, with every one whose quote is not found verbatim dropped. */
export function parseAiFindings(raw: string, chunk: Chunk): AiFinding[] {
  const list = findingList(raw) ?? [];
  const out: AiFinding[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isFinding(item)) continue;
    const { paragraph, quote, kind, message, replacement } = item as { paragraph: unknown; quote: string; kind: unknown; message: string; replacement: unknown };
    const preferred = typeof paragraph === "number" ? chunk.lines.find((line) => line.n === paragraph) : undefined;
    // Whole words only: "form" is not in "reform". A continuity slip is never applied, so there any match will do.
    const holds = (line: ChunkLine) => wholeMatches(line.text, quote).length > 0 || kind === "continuity" && line.text.includes(quote);
    const homes = preferred && holds(preferred) ? [preferred] : chunk.lines.filter(holds), home = homes[0];
    if (!home) continue;
    const span = kind !== "continuity" && typeof replacement === "string" && replacement !== quote && replacement.length <= 480
      ? fixSpan(quote, replacement, kind === "grammar") : { offset: 0, length: quote.length, fix: undefined };
    const places = wholeMatches(home.text, quote), from = (places[0] ?? home.text.indexOf(quote)) + span.offset;
    const proposed = span.fix;
    // "takes the form form the drawer": the quote doesn't say which one is wrong, so there is nothing safe to accept.
    if (places.length > 1 || homes.length > 1) span.fix = undefined;
    // A fix across a line break or an inline note would take it out.
    if (spansBreak(home.paragraph, from, from + span.length)) span.fix = undefined;
    const rule = kind === "continuity" ? "ai.continuity" : kind === "grammar" ? "ai.grammar" : "ai.typo";
    // A saved Ignore holds when the model words the same mistake another way. Two continuity slips can share a quote.
    const context = kind === "continuity" ? `${quote}\u0000${message}` : `${findingContext(home.text, from, from + span.length)}\u0000${span.fix ?? ""}`;
    // The same mistake reported twice is one finding. The same words wrong in two places are two.
    const same = `${home.paragraph.id} ${from} ${context}`;
    if (seen.has(same)) continue;
    seen.add(same);
    out.push({
      id: context, paragraphId: home.paragraph.id, from, to: from + span.length, kind: "ai", rule, message: message.trim().slice(0, 300),
      ...(span.fix !== undefined ? { replacement: span.fix } : proposed !== undefined ? { proposed } : {}),
    });
  }
  // Numbered from the start of the line, whatever order the model reports them in, so a saved Ignore stays on its own copy.
  const taken = new Set<string>();
  for (const finding of [...out].sort((a, b) => a.from - b.from)) {
    const context = finding.id;
    let n = 0;
    while (taken.has(findingId(finding.rule, finding.paragraphId, context, n))) n++;
    taken.add(finding.id = findingId(finding.rule, finding.paragraphId, context, n));
  }
  return out;
}

/** The paragraphs of the scene that holds `paragraphId` (the first scene when it is unknown). */
export function sceneParagraphs(paragraphs: readonly Paragraph[], paragraphId: string | null): Paragraph[] {
  const at = paragraphId ? paragraphs.findIndex((paragraph) => paragraph.id === paragraphId) : -1;
  let start = 0;
  for (let i = Math.max(at, 0); i >= 0; i--) {
    if (paragraphs[i]!.type === "sceneHeading") {
      start = i;
      break;
    }
  }
  let end = paragraphs.length;
  for (let i = start + 1; i < paragraphs.length; i++) {
    if (paragraphs[i]!.type === "sceneHeading") {
      end = i;
      break;
    }
  }
  return paragraphs.slice(start, end);
}
