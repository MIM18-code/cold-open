// One character's speeches as a running transcript: what they say, by scene, with the line on either side. Pure, so
// it is testable without a window.
import { cueCharacter, goesBy, NON_PRINTING, plainText, speechesOf, termRanges, type OtherNames, type Paragraph, type Run } from "@screenplay/engine";

/** What stands next to a speech: an action paragraph, or someone else's whole speech. */
export interface Context { id: string; speaker?: string; text: string; }
export interface SpeechLine { id: string; spoken: boolean; runs: Run[]; }
export interface TranscriptSpeech {
  /** The cue's paragraph ID. */
  id: string;
  character: string;
  /** (V.O.) and the like, without (CONT'D). */
  extension: string;
  /** Dialogue and lyrics, with the parentheticals between them. */
  lines: SpeechLine[];
  before?: Context;
  after?: Context;
}
export interface TranscriptScene { id: string; heading: string; speeches: TranscriptSpeech[]; }

const visible = (paragraph: Paragraph) => paragraph.runs.filter((run) => !run.note);
const visibleText = (paragraph: Paragraph) => plainText(visible(paragraph)).trim();
const isSpoken = (paragraph: Paragraph) => paragraph.type === "dialogue" || paragraph.type === "lyrics";
const extensionOf = (cue: Paragraph) => (visibleText(cue).match(/\([^)]*\)/g) ?? []).filter((part) => !/^\(\s*cont/i.test(part)).join(" ");

type Block = { speech: TranscriptSpeech; context: Context } | { speech?: undefined; context: Context };
interface Scene { id: string; heading: string; blocks: Block[]; }

const NO_NAMES: OtherNames = new Map();

function scenesWithBlocks(paragraphs: readonly Paragraph[], names: OtherNames): Scene[] {
  const speeches = new Map(speechesOf(paragraphs).map((speech) => [speech.cue.id, speech.paragraphs]));
  const scenes: Scene[] = [{ id: "", heading: "Before the first scene", blocks: [] }];
  let owned: ReadonlySet<Paragraph> = new Set();
  for (const paragraph of paragraphs) {
    const { blocks } = scenes.at(-1)!;
    if (paragraph.type === "sceneHeading") {
      scenes.push({ id: paragraph.id, heading: [paragraph.sceneNumber, visibleText(paragraph) || "Untitled scene"].filter(Boolean).join("  "), blocks: [] });
    } else if (paragraph.type === "character") {
      const own = speeches.get(paragraph.id)!, character = goesBy(names, cueCharacter(paragraph));
      owned = new Set(own);
      if (!character || !own.some(isSpoken)) continue;
      blocks.push({
        speech: { id: paragraph.id, character, extension: extensionOf(paragraph),
          lines: own.filter((line) => isSpoken(line) || line.type === "parenthetical").map((line) => ({ id: line.id, spoken: isSpoken(line), runs: visible(line) })) },
        context: { id: paragraph.id, speaker: character, text: own.filter(isSpoken).map(visibleText).filter(Boolean).join(" ") },
      });
    } else if (!owned.has(paragraph) && !NON_PRINTING.has(paragraph.type) && visibleText(paragraph)) {
      blocks.push({ context: { id: paragraph.id, text: visibleText(paragraph) } });
    }
  }
  return scenes;
}

/**
 * Every character's transcript. Before a speech comes the action or line just above it, after it the next line in
 * the scene, unless that is another line of theirs, which the transcript shows anyway. A line between two of their
 * speeches is given once, so an exchange reads as it does on the page. A character with other names has one transcript.
 */
export function transcripts(paragraphs: readonly Paragraph[], names = NO_NAMES): Map<string, TranscriptScene[]> {
  const out = new Map<string, TranscriptScene[]>();
  for (const { id, heading, blocks } of scenesWithBlocks(paragraphs, names)) {
    const last = new Map<string, TranscriptSpeech>();
    let next: Context | undefined;
    const after = new Map<Block, Context | undefined>();
    for (let i = blocks.length - 1; i >= 0; i--) {
      after.set(blocks[i]!, next);
      if (blocks[i]!.speech) next = blocks[i]!.context;
    }
    blocks.forEach((block, i) => {
      const { speech } = block;
      if (!speech) return;
      const above = blocks[i - 1]?.context, below = after.get(block);
      if (above?.text && above.speaker !== speech.character && above.id !== last.get(speech.character)?.after?.id) speech.before = above;
      if (below?.text && below.speaker !== speech.character) speech.after = below;
      last.set(speech.character, speech);
      let scenes = out.get(speech.character);
      if (!scenes) out.set(speech.character, (scenes = []));
      if (scenes.at(-1)?.id !== id || !scenes.length) scenes.push({ id, heading, speeches: [] });
      scenes.at(-1)!.speeches.push(speech);
    });
  }
  return out;
}

/** Whoever speaks in the paragraph, and which speech it is. */
export function speechAt(paragraphs: readonly Paragraph[], paragraphId: string | null, names = NO_NAMES): { id: string; character: string } | undefined {
  if (!paragraphId) return;
  const speech = speechesOf(paragraphs).find((s) => s.paragraphs.some((p) => p.id === paragraphId));
  const character = speech && goesBy(names, cueCharacter(speech.cue));
  return character ? { id: speech.cue.id, character } : undefined;
}

/** What the transcript is searched for: typed text, or a term from the word list. */
export interface Needle { text: string; words?: readonly string[]; }
export interface Range { from: number; to: number; }

export function needleRanges(text: string, needle: Needle | null): Range[] {
  if (!needle) return [];
  if (needle.words) return termRanges(text, needle.words);
  const words = needle.text.trim();
  if (!words) return [];
  // Straight and curly apostrophes match each other, and any white space matches a line break.
  const pattern = words.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/['’]/g, "['’]").replace(/\s+/g, "\\s+");
  return [...text.matchAll(new RegExp(pattern, "giu"))].map((match) => ({ from: match.index, to: match.index + match[0].length }));
}

export interface Segment { text: string; run: Run; found: boolean; }

/** Runs cut where a found range starts or ends. */
export function segments(runs: readonly Run[], ranges: readonly Range[]): Segment[] {
  const out: Segment[] = [];
  let start = 0;
  for (const run of runs) {
    const end = start + run.text.length;
    const cuts = [start, end, ...ranges.flatMap(({ from, to }) => [from, to]).filter((at) => at > start && at < end)].sort((a, b) => a - b);
    for (let i = 1; i < cuts.length; i++) {
      const from = cuts[i - 1]!, to = cuts[i]!;
      if (to > from) out.push({ text: run.text.slice(from - start, to - start), run, found: ranges.some((range) => range.from <= from && range.to >= to) });
    }
    start = end;
  }
  return out;
}
