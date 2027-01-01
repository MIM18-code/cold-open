// "Check with AI" on a local model. A small model is poor at reporting mistakes as JSON and good at writing a line back
// corrected: on 60 planted slips qwen3.5:4b fixed 54 this way and reported about two thirds the other way, with false
// alarms. It also found a "continuity slip" in nearly every scene, none of them real, so it isn't asked for those. It
// rewrites a few lines at a time, the changes come from comparing words, and only changes that look like
// corrections are kept. It also lowers capitals, swaps in synonyms and tidies how characters talk; those are dropped.
import { type Finding, PARTICIPLE, findingContext, findingId, hasGrammar, soundsAlike } from "@screenplay/engine";

import { type Chunk, type ChunkLine, distance, spansBreak } from "./aicheck.ts";

export const LOCAL_CHECK_SYSTEM = [
  "You correct spelling and grammar mistakes in lines from a screenplay. Answer with the same numbered lines, corrected, and nothing else.",
  "Fix only clear mistakes: misspelled words, words repeated or left out by accident, a wrong word that sounds right (their, they're), a verb that doesn't match its subject, a wrong verb form, a wrong pronoun, a wrong apostrophe.",
  "Change as few words as possible. Keep the writer's wording, style, punctuation, capital letters, names and present tense. Fragments without a subject or verb are normal.",
  "In [dialogue], characters talk the way they talk: keep slang, dialect, ain't, double negatives and dropped words.",
  "Most lines have no mistakes. Then repeat the line exactly as it is.",
].join("\n");

/** Lines in one request. One, four and eight found the same slips; eight took half the time, a third of a second a line on an M-series Mac. */
export const LOCAL_LINES = 8;

/** The lines worth sending, a few at a time. */
export function localBatches(chunks: readonly Chunk[], size = LOCAL_LINES): ChunkLine[][] {
  const lines = chunks.flatMap((chunk) => chunk.lines).filter(({ paragraph, text }) => hasGrammar(paragraph) && /\p{L}[^\p{L}]+\p{L}/u.test(text));
  return Array.from({ length: Math.ceil(lines.length / size) }, (_, i) => lines.slice(i * size, (i + 1) * size));
}

export const localPrompt = (lines: readonly ChunkLine[]): string => lines.map((line, i) => `${i + 1} [${line.paragraph.type}] ${line.text}`).join("\n");

interface Token { text: string; at: number }
interface Change { was: Token[]; now: Token[]; before?: Token; after?: Token }
const tokens = (text: string): Token[] => [...text.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?|[^\s\p{L}\p{N}]/gu)].map((match) => ({ text: match[0], at: match.index }));
const plain = (text: string) => text.toLowerCase().replace(/’/g, "'");
const isWord = (token: Token) => /[\p{L}\p{N}]/u.test(token.text);

/** Runs of words that differ between the line and the model's version of it. */
function changes(line: string, answer: string): Change[] {
  const a = tokens(line), b = tokens(answer), same = (i: number, j: number) => plain(a[i]!.text) === plain(b[j]!.text);
  const length = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    length[i]![j] = same(i, j) ? length[i + 1]![j + 1]! + 1 : Math.max(length[i + 1]![j]!, length[i]![j + 1]!);
  const out: Change[] = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && same(i, j)) { i++; j++; continue; }
    const i0 = i, j0 = j;
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && same(i, j))) {
      if (j >= b.length || i < a.length && length[i + 1]![j]! >= length[i]![j + 1]!) i++; else j++;
    }
    const was = a.slice(i0, i).filter(isWord), now = b.slice(j0, j).filter(isWord), before = a[i0 - 1], after = a[i];
    // Word for word where the counts match: "him have" to "he has" is two fixes.
    if (was.length && was.length === now.length) was.forEach((token, n) => out.push({ was: [token], now: [now[n]!], ...(n || before ? { before: n ? was[n - 1]! : before! } : {}) }));
    else if (was.length || now.length) out.push({ was, now, ...(before ? { before } : {}), ...(after ? { after } : {}) });
  }
  return out;
}

// Forms that can stand in for each other without changing the tense: "was tired" to "am tired" is a rewrite.
const FORMS = ["am are is", "was were", "have has", "do does", "don't doesn't", "isn't aren't", "wasn't weren't", "hasn't haven't", "go goes",
  "i me", "he him", "she her", "they them", "we us", "who whom", "a an", "this these", "that those", "less fewer", "lies lays", "lying laying"].map((list) => new Set(list.split(" ")));
const AUXILIARY = /^(?:have|has|had|having|be|been|being|am|is|are|was|were|get|gets|got|\S+(?:'ve|'s|'re|'d|n't))$/;
const BETWEEN = /^(?:i|you|he|she|it|we|they|not|never|ever|just|also|already|always|almost|now|still|since|once|\w+ly)$/;
/** Whether a helping verb goes with the next word: "has gone", "has already gone", "has she gone". "maybe" when one is somewhere in the sentence. */
function helperBefore(before: string): "yes" | "maybe" | "no" {
  const words = tokens(before.split(/[.?!]/).at(-1)!).map((token) => plain(token.text));
  let i = words.length - 1;
  while (i >= 0 && BETWEEN.test(words[i]!)) i--;
  return i >= 0 && AUXILIARY.test(words[i]!) ? "yes" : words.some((word) => AUXILIARY.test(word)) ? "maybe" : "no";
}
const SMALL = new Set("a an the to of in on at is are for with and".split(" "));
const NEVER = new Set(["your's", "her's", "our's", "their's", "it's'", "hi's"]);
const letters = (word: string) => word.replace(/['-]/g, "");

/** What kind of correction one changed word is, or null when the model restyled it. */
function correction(was: string, now: string, spoken: boolean, misspelled: (word: string) => boolean, helper: "yes" | "maybe" | "no" = "no"): "spelling" | "word" | "apostrophe" | "form" | null {
  const a = plain(was), b = plain(now);
  if (a === b || NEVER.has(b) || was.length > 1 && was === was.toUpperCase() && /\p{L}{2}/u.test(was)) return null;
  if (soundsAlike(a, b)) return "word";
  if (letters(a) === letters(b)) return "apostrophe";
  // Names and foreign words start with a capital, and a dropped g is how someone talks.
  if (/^\p{Ll}/u.test(was) && !/in'?$/.test(a) && misspelled(was) && !misspelled(now) && distance(a, b) <= Math.max(2, b.length / 3)) return "spelling";
  // form for from, trail for trial.
  if (a.length > 3 && [...a].sort().join("") === [...b].sort().join("")) return "word";
  if (spoken || a.includes("'") !== b.includes("'") && !FORMS.some((set) => set.has(a) && set.has(b))) return null;
  if (FORMS.some((set) => set.has(a) && set.has(b)) || PARTICIPLE[a] === b && helper === "yes" || PARTICIPLE[b] === a && helper === "no") return "form";
  // search and searches, guard and guards, quick and quickly. Any other ending can be a change of tense.
  const ending = (short: string, long: string) => long === `${short}s` || long === `${short}es` || long === `${short}ly` || short.endsWith("y") && long === `${short.slice(0, -1)}ies`;
  return ending(a, b) || ending(b, a) || soundsAlike(a, b.replace(/s$/, "")) ? "form" : null;
}

const MESSAGE = { spelling: "may be misspelled.", word: "may be the wrong word.", apostrophe: "may have an apostrophe mistake.", form: "may be the wrong form of the word." };

/** The corrected lines by number. A number with nothing but its label after it has no line. */
function numbered(raw: string): Map<number, string> {
  const answers = new Map<number, string>();
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(\d+)[.):]?(?!\d)\s*(?:\[\w+\])?(.*)$/.exec(line), text = match?.[2]!.trim();
    if (text && !answers.has(Number(match![1]))) answers.set(Number(match![1]), text);
  }
  return answers;
}

/** The lines an answer covers. One that stops early may have stopped in the middle of its last line. */
export function answeredLines(raw: string, lines: readonly ChunkLine[], misspelled?: (word: string) => boolean): ChunkLine[] {
  const answers = numbered(raw), last = Math.max(...answers.keys());
  const finished = (line: ChunkLine, answer: string) => {
    const text = line.text.trim(), end = tokens(text).filter(isWord).at(-1), now = tokens(answer).filter(isWord).at(-1);
    if (answer.length < text.length / 2 || !end || !now) return false;
    const a = plain(end.text), b = plain(now.text), words = (from: string) => tokens(from).filter(isWord).map((token) => plain(token.text));
    // "She walks home." is only the start of "She walks home. He run."
    const sent = words(text), back = words(answer);
    if (back.length < sent.length && back.slice(0, -1).every((word, i) => word === sent[i]) && a !== b) return false;
    if (a === b || /[^\p{L}\p{N}]$/u.test(text) && answer.at(-1) === text.at(-1)) return true;
    return answer.length >= text.length * 0.8 && !a.startsWith(b)
      || parseLocalCheck(`1 ${answer}`, [line], misspelled).some((finding) => finding.to >= line.text.indexOf(text) + end.at + end.text.length);
  };
  return lines.filter((line, i) => answers.has(i + 1) && (i + 1 < last || finished(line, answers.get(i + 1)!)));
}

/** Findings for the lines sent, from the model's corrected lines. A line it left out or wrote over is skipped. `misspelled` asks the Mac's dictionary. */
export function parseLocalCheck(raw: string, lines: readonly ChunkLine[], misspelled: (word: string) => boolean = () => false): Finding[] {
  const answers = numbered(raw);
  const out: Finding[] = [];
  for (const [i, { paragraph, text }] of lines.entries()) {
    const answer = answers.get(i + 1);
    if (!answer) continue;
    const found = changes(text, answer), spoken = paragraph.type !== "action" && paragraph.type !== "general";
    if (found.length > Math.max(3, tokens(text).length / 5)) continue;
    const add = (from: number, to: number, fix: string, message: string, rule = "ai.grammar") => {
      if (spansBreak(paragraph, from, to)) return;
      const was = text.slice(from, to), context = `${findingContext(text, from, to)}\u0000${fix}`;
      const replacement = /^\p{Lu}/u.test(was) && was !== "I" ? fix[0]!.toUpperCase() + fix.slice(1) : fix;
      let n = 0;
      while (out.some((other) => other.id === findingId(rule, paragraph.id, context, n))) n++;
      out.push({ id: findingId(rule, paragraph.id, context, n), paragraphId: paragraph.id, from, to, kind: "ai", rule, message, replacement });
    };
    // "Him have" to "He has" is one correction: either half alone is as wrong as before.
    const forms = found.map(({ was, now }) => was.length === 1 && now.length === 1 && /^(?:word|form)$/.test(correction(was[0]!.text, now[0]!.text, spoken, misspelled, helperBefore(text.slice(0, was[0]!.at))) ?? ""));
    const joins = (i: number) => forms[i] && forms[i + 1] && /^[^\S\n]+$/.test(text.slice(found[i]!.was[0]!.at + found[i]!.was[0]!.text.length, found[i + 1]!.was[0]!.at));
    for (const [i, { was, now, before, after }] of found.entries()) {
      if (i && joins(i - 1)) continue;
      if (joins(i)) {
        let end = i + 1;
        while (joins(end)) end++;
        const run = found.slice(i, end + 1), last = run.at(-1)!.was[0]!, from = was[0]!.at, to = last.at + last.text.length;
        add(from, to, run.map(({ was: [old], now: [fix] }, n) => fix!.text + (run[n + 1] ? text.slice(old!.at + old!.text.length, run[n + 1]!.was[0]!.at) : "")).join(""), `"${text.slice(from, to)}" may have a grammar mistake.`);
        continue;
      }
      const first = was[0], last = was.at(-1);
      if (!first) {
        // A missing word: put it in with the word before it, so there is something to mark.
        const word = now.length === 1 ? plain(now[0]!.text) : "";
        if (!spoken && SMALL.has(word) && before && after && isWord(before) && isWord(after)) add(before.at, before.at + before.text.length, `${before.text} ${word}`, `"${word}" may be missing after "${before.text}".`);
        continue;
      }
      const from = first.at, to = last!.at + last!.text.length, joined = now.map((token) => token.text).join(" ");
      if (was.length === 1 && now.length === 1) {
        const kind = correction(first.text, now[0]!.text, spoken, misspelled, helperBefore(text.slice(0, from)));
        if (kind) add(from, to, now[0]!.text, `"${first.text}" ${MESSAGE[kind]}`, kind === "spelling" ? "ai.typo" : undefined);
      } else if (!now.length && was.length === 1 && [before, after].some((token) => token && plain(token.text) === plain(first.text))) {
        const twice = before && plain(before.text) === plain(first.text) ? [before.at, to] as const : [from, after!.at + after!.text.length] as const;
        if (!spoken) add(twice[0], twice[1], first.text, `"${first.text}" appears twice in a row.`, "ai.typo");
      } else if (now.length && plain(text.slice(from, to)).replace(/[\s-]/g, "") === plain(joined).replace(/[\s-]/g, "")) {
        add(from, to, joined, `"${text.slice(from, to)}" may have a spacing mistake.`, "ai.typo");
      }
    }
  }
  return out;
}
