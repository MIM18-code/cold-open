// The words and short phrases one character says more often than everyone else does: plain counting over the
// dialogue, with no language model and no opinion about the writing.
import type { Paragraph } from "./model.ts";
import { cueCharacter, goesBy, type OtherNames } from "./reports.ts";
import { speechesOf } from "./speeches.ts";

export interface SpeakerTerm {
  /** As the script spells it, without a capital that only starts a sentence. */
  text: string;
  /** Lower-case words, for termRanges. */
  words: string[];
  count: number;
}
export interface SpeakerTerms { words: SpeakerTerm[]; phrases: SpeakerTerm[]; }

interface Token { word: string; surface: string; from: number; to: number; starts: boolean; }

const TOKEN = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?|[.?!…]+/gu;
const LONGEST = 5;

const set = (words: string) => new Set(words.split(/\s+/));
/** Articles, pronouns, prepositions, conjunctions and auxiliaries. Yeah, well, no, okay and the like stay: they are voice. */
const FUNCTION_WORDS = set(`a an the this that these those there here i me my mine myself you your yours yourself yourselves he him his himself
  she her hers herself it its itself we us our ours ourselves they them their theirs themselves who whom whose which what where when why how
  and or but nor if then than so as because while until unless though although whether of at by for with about against between into through
  during before after above below to from up down in out on off over under again once around without within toward towards upon
  am is are was were be been being have has had having do does did doing done will would shall should can could may might must not
  i'm i've i'll i'd you're you've you'll you'd he's he'll he'd she's she'll she'd it's it'll it'd we're we've we'll we'd they're they've
  they'll they'd that's that'll that'd there's there'll here's what's what're what'll where's who's who'll who'd how's when's why's
  isn't aren't wasn't weren't haven't hasn't hadn't don't doesn't didn't won't wouldn't shan't shouldn't can't cannot couldn't mustn't
  mightn't needn't all any both each few more most other some such only own same too very just also else ever even still
  get got go goes went come came one two`);
/** A phrase that stops on one of these was cut in the middle. */
const DANGLING = set(`a an the my your his her its our their of to and or but nor if than as because in on at by for with from into about
  is are am was were be been i i'm i've i'll i'd you're you've you'll you'd he's she's it's we're they're that's there's what's
  who which whose while until unless though`);

/** Words with their places. `starts` marks the first word after a sentence end, which a phrase never reaches across. */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  let starts = true;
  for (const match of text.matchAll(TOKEN)) {
    const surface = match[0];
    if (/^[.?!…]/.test(surface)) { starts = true; continue; }
    // A closing quote is not part of the word; a dropped g (nothin') reads the same without its apostrophe.
    const trimmed = surface.replace(/['’]$/, "");
    out.push({ word: trimmed.replace(/’/g, "'").toLowerCase(), surface: trimmed, from: match.index, to: match.index + trimmed.length, starts });
    starts = false;
  }
  return out;
}

/** Every run of `size` words inside one sentence, without overlapping repeats of itself ("no no no" holds "no no" once). */
function eachTerm(list: readonly Token[], visit: (key: string, at: number, size: number) => void): void {
  const free = new Map<string, number>();
  for (let at = 0; at < list.length; at++) {
    let key = "";
    for (let size = 1; size <= LONGEST && at + size <= list.length; size++) {
      const token = list[at + size - 1]!;
      if (size > 1 && token.starts) break;
      key = size > 1 ? `${key} ${token.word}` : token.word;
      if ((free.get(key) ?? 0) > at) continue;
      if (size > 1) free.set(key, at + size);
      visit(key, at, size);
    }
  }
}

/** Below this, a difference in one word is what chance alone would give one time in twenty. */
const CHANCE = 3.84;

/** Where a term from speakerTerms occurs in a text, by the same rules that counted it. */
export function termRanges(text: string, words: readonly string[]): { from: number; to: number }[] {
  const list = tokens(text), ranges: { from: number; to: number }[] = [];
  for (let at = 0; at + words.length <= list.length; at++) {
    if (!words.every((word, i) => list[at + i]!.word === word && (i === 0 || !list[at + i]!.starts))) continue;
    ranges.push({ from: list[at]!.from, to: list[at + words.length - 1]!.to });
    at += words.length - 1;
  }
  return ranges;
}

const spoken = (paragraph: Paragraph) => paragraph.runs.filter((run) => !run.note).map((run) => run.text).join("");

/**
 * What `character` says at least twice as often, for the amount they say, as the rest of the cast together: words
 * they use three times or more and phrases of two to five words they repeat. The clearest differences are kept, listed
 * by count.
 */
export function speakerTerms(paragraphs: readonly Paragraph[], character: string, names: OtherNames = new Map(), limit = { words: 20, phrases: 15 }): SpeakerTerms {
  const own: Token[][] = [], others: Token[][] = [];
  for (const { cue, paragraphs: lines } of speechesOf(paragraphs)) {
    const into = goesBy(names, cueCharacter(cue)) === character ? own : others;
    for (const line of lines) if (line.type === "dialogue" || line.type === "lyrics") into.push(tokens(spoken(line)));
  }
  const total = (lists: Token[][]) => lists.reduce((n, list) => n + list.length, 0);
  const ownTotal = total(own), otherTotal = total(others);

  const counts = new Map<string, { count: number; size: number; other: number }>();
  // How a term is written when it doesn't start a sentence; failing that, as first written.
  const spelling = new Map<string, { text: string; inside: boolean }>();
  for (const list of own) {
    eachTerm(list, (key, at, size) => {
      const inside = !list[at]!.starts, known = spelling.get(key);
      if (!known || (inside && (!known.inside || known.text !== key))) {
        const text = list.slice(at, at + size).map((token) => token.surface).join(" ");
        // Lower case wins over a word shouted once.
        if (!known || !known.inside || text === key) spelling.set(key, { text, inside });
      }
      const counted = counts.get(key);
      if (counted) counted.count++;
      else counts.set(key, { count: 1, size, other: 0 });
    });
  }
  for (const [key, { count, size }] of counts) if (count < (size === 1 ? 3 : 2)) counts.delete(key);
  for (const list of others) eachTerm(list, (key) => { const known = counts.get(key); if (known) known.other++; });

  const found: (SpeakerTerm & { score: number })[] = [];
  for (const [key, { count, other }] of counts) {
    const words = key.split(" ");
    if (words.every((word) => FUNCTION_WORDS.has(word) || /^\d+$/.test(word))) continue;
    if (words.length > 1 && DANGLING.has(words.at(-1)!)) continue;
    if (other && count / ownTotal < 2 * (other / otherTotal)) continue;
    const score = difference(count, ownTotal, other, otherTotal);
    if (words.length === 1 && other && score < CHANCE) continue;
    found.push({ text: spelling.get(key)!.text, words, count, score });
  }
  // "know what I mean" says nothing that "you know what I mean" doesn't when they are the same lines.
  const inside = new Set<string>();
  for (const { words, count } of found) {
    for (let from = 0; from < words.length; from++) {
      for (let to = from + 1; to <= words.length; to++) {
        if (to - from < words.length) {
          const part = words.slice(from, to).join(" ");
          if (counts.get(part)?.count === count) inside.add(part);
        }
      }
    }
  }
  const list = found.filter(({ words }) => !inside.has(words.join(" ")))
    .sort((a, b) => b.score - a.score || b.count - a.count);
  const pick = (phrases: boolean, most: number) => list.filter(({ words }) => words.length > 1 === phrases).slice(0, most)
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).map(({ text, words, count }) => ({ text, words, count }));
  return { words: pick(false, limit.words), phrases: pick(true, limit.phrases) };
}

/** Log-likelihood ratio: how far two counts are from what one shared rate would give. */
function difference(count: number, total: number, other: number, otherTotal: number): number {
  const rate = (count + other) / (total + otherTotal);
  return 2 * (count * Math.log(count / (rate * total)) + (other ? other * Math.log(other / (rate * otherTotal)) : 0));
}
