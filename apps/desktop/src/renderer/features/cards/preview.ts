// What a card or outline row shows when its scene has no synopsis, and the text sent to the AI for a summary. Plain functions of a
// script, with no app or DOM imports, so desktop unit tests can run them in Node.
import { characterName, isOmitted, sceneBlocks, type Paragraph, type Run, type Script } from "@screenplay/engine";

/** Paragraph types a preview reads from first: the scene's description, never its dialogue, cues or transitions. */
const PREVIEW_TYPES: ReadonlySet<Paragraph["type"]> = new Set(["action", "general"]);

/** Fountain reads "FADE OUT." as action unless it is forced with ">"; it is still a transition, not a preview. */
const TRANSITION_LIKE = /^(?:FADE (?:OUT|IN|TO BLACK)|THE END|[A-Z ]+ TO:)\.?$/;

/**
 * Text of runs without script notes, on one line: inline note runs, and [[...]] typed in the text itself (a note
 * Fountain wrote as literal text, or one pasted in), which the script never prints either.
 */
function visible(runs: readonly Run[]): string {
  return runs.filter((run) => !run.note).map((run) => run.text).join("").replace(/\[\[[\s\S]*?\]\]/g, " ").replace(/\s+/g, " ").trim();
}

/** Cut at the last word that fits. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const space = head.lastIndexOf(" ");
  return (space > max / 2 ? head.slice(0, space) : head.slice(0, max)).trimEnd();
}

/**
 * The opening action of the scene that starts at paragraph `start` and ends before `end`: its action paragraphs
 * in order, joined, up to `max` characters. A scene of dialogue only shows how the talk opens: "MILO: Drive."
 * Empty when the scene has neither.
 */
export function previewText(paragraphs: readonly Paragraph[], start: number, end: number, max = 400): string {
  let text = "";
  for (let i = start + 1; i < end && text.length < max; i++) {
    const paragraph = paragraphs[i]!;
    // Dual dialogue is dialogue, whatever type a paragraph in its block has.
    if (!PREVIEW_TYPES.has(paragraph.type) || paragraph.dual) continue;
    const line = visible(paragraph.runs);
    if (line && !TRANSITION_LIKE.test(line)) text = text ? `${text} ${line}` : line;
  }
  return cut(text || openingDialogue(paragraphs, start, end, max), max);
}

function openingDialogue(paragraphs: readonly Paragraph[], start: number, end: number, max: number): string {
  let text = "", speaker = "";
  for (let i = start + 1; i < end && text.length < max; i++) {
    const paragraph = paragraphs[i]!;
    if (paragraph.type === "character") speaker = characterName(visible(paragraph.runs));
    else if (paragraph.type === "dialogue" || paragraph.type === "lyrics") {
      const line = visible(paragraph.runs);
      if (!line) continue;
      text += `${text ? " " : ""}${speaker ? `${speaker}: ` : ""}${line}`;
      speaker = "";
    }
  }
  return text;
}

export interface CardText {
  /** The scene's opening words, shown while it has no synopsis. */
  preview: string;
  /** Whether a summary can be asked for: the scene has text beyond its heading and isn't omitted. */
  summarizable: boolean;
}

/** What each card and outline row shows and offers, by scene ID. */
export function cardTexts(script: Script, max = 400): Map<string, CardText> {
  const texts = new Map<string, CardText>();
  for (const block of sceneBlocks(script.paragraphs)) {
    // An omitted scene keeps its paragraphs on the OMITTED heading, out of the script: no preview and no summary.
    const omitted = isOmitted(script.paragraphs[block.start]!);
    texts.set(block.sceneId, {
      preview: omitted ? "" : previewText(script.paragraphs, block.start, block.end, max),
      summarizable: !omitted && hasSceneText(script.paragraphs, block.start, block.end),
    });
  }
  return texts;
}

// ---- Summaries

/** Kept plain on purpose: small local models follow a short instruction better than a clever one. */
export const SUMMARY_SYSTEM = "Summarize the screenplay scene in one or two plain sentences that say what happens. Answer with the summary only.";

/** How a paragraph reads in the text sent to the model, or "" to leave it out. */
function promptLine(paragraph: Paragraph): string {
  const text = visible(paragraph.runs);
  if (!text) return "";
  switch (paragraph.type) {
    case "note": case "synopsis": case "section": return "";
    case "character": return text.toUpperCase();
    case "parenthetical": return text.startsWith("(") ? text : `(${text})`;
    default: return text;
  }
}

/** Whether the scene has anything to summarize beyond its heading. */
export function hasSceneText(paragraphs: readonly Paragraph[], start: number, end: number): boolean {
  for (let i = start + 1; i < end; i++) if (promptLine(paragraphs[i]!)) return true;
  return false;
}

/**
 * The scene as plain screenplay text for the model: heading, action, cues and dialogue. Script notes, synopses
 * and sections stay out. A scene longer than `max` characters is cut between paragraphs.
 */
export function sceneText(paragraphs: readonly Paragraph[], start: number, end: number, max = 12_000): string {
  const lines: string[] = [];
  let size = 0;
  for (let i = start; i < end; i++) {
    const paragraph = paragraphs[i]!;
    const line = promptLine(paragraph);
    if (!line) continue;
    // A cue, a parenthetical and the dialogue under it stay together; other elements get a blank line before them.
    const joined = paragraph.type === "parenthetical" || paragraph.type === "dialogue" || paragraph.type === "lyrics";
    const next = lines.length ? (joined ? `\n${line}` : `\n\n${line}`) : line;
    if (size + next.length > max) {
      if (!lines.length) lines.push(cut(line, max));
      break;
    }
    lines.push(next);
    size += next.length;
  }
  return lines.join("");
}

/**
 * The model's answer as a synopsis: one line, without a "Summary:" label, quotes or code fences around it.
 * Empty when nothing usable came back.
 */
export function cleanSummary(answer: string, max = 600): string {
  let text = answer.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text = text.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "");
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/^(?:\*\*)?(?:scene\s+)?summary(?:\*\*)?\s*:\s*(?:\*\*)?\s*/i, "");
  const quoted = /^["“](.*)["”]$/.exec(text);
  if (quoted && !/["“”]/.test(quoted[1]!)) text = quoted[1]!.trim();
  return cut(text, max);
}

/** The words of a text, lowercased, with how often each occurs. */
function words(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

/**
 * Whether a scene's text now is still the text a summary was written from: at least `share` of the words in the
 * longer of the two are in both. A few words typed or fixed keep it; a split that took half the scene, or a scene
 * that now holds other text, does not.
 */
export function sameScene(sent: string, now: string, share = 0.8): boolean {
  if (sent === now) return true;
  const a = words(sent), b = words(now);
  let common = 0, sizeA = 0, sizeB = 0;
  for (const [word, count] of a) {
    sizeA += count;
    common += Math.min(count, b.get(word) ?? 0);
  }
  for (const count of b.values()) sizeB += count;
  const size = Math.max(sizeA, sizeB);
  return size > 0 && common / size >= share;
}
