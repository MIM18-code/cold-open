// Rhymes from the CMU Pronouncing Dictionary, offline. The data file (scripts/rhyme-data.mjs explains its format)
// holds every word's ARPAbet pronunciations and whether the word is common; this module indexes it and answers
// lookups. No DOM here, so the tests run it under Node.
//
// A rhyme is matched on a word's tail: the sounds from a stressed vowel to the end. Every pronunciation has a main
// tail, from its last primary-stressed vowel, and a tail from each secondary-stressed closed syllable after that,
// so "dynamite" rhymes with "light" on its last syllable as a lyric would sing it. Unstressed AH, IH and UH count as
// one sound (the schwa): CMUdict writes the same reduced vowel either way.
//
// Perfect rhymes share a tail exactly. Last-syllable rhymes end on the same long open vowel with the stress earlier
// in the word (day: yesterday, holiday; snow: rainbow, window). CMUdict marks those final vowels unstressed or
// secondary inconsistently (borrow, sorrow), so this group ignores which. Near rhymes share the tail's vowels and
// differ in its consonants; they are ranked by how alike those consonants are (time, line, mind before life).

/** A pronunciation: one character per phone, code 33 + the phone's index in the data file's phone table. */
type Pron = string;

export interface RhymeIndex {
  words: string[];
  common: Uint8Array;
  prons: Pron[][];
  byWord: Map<string, number>;
  /** Phone names, by index. */
  phones: string[];
  schwa: Set<number>;
  openVowel: Set<number>;
  /** Normalized tail → refs (entry * 16 + pronunciation). */
  perfect: Map<string, number[]>;
  /** Vowels of a normalized tail → refs. */
  near: Map<string, number[]>;
  /** A long open vowel without stress (its stress-0 phone index) → refs of pronunciations that end on it. */
  lastVowel: Map<number, number[]>;
  /** Data rows skipped: rows that don't parse, and rows naming a phone the table doesn't have. */
  skipped: { malformed: number; unknownPhone: number };
  /** Rows read, skipped ones included. */
  rows: number;
}

export interface RhymeWord {
  word: string;
  syllables: number;
  rare: boolean;
}

export interface SyllableGroup {
  syllables: number;
  words: RhymeWord[];
}

export interface PronunciationRhymes {
  /** The pronunciation in ARPAbet, stress marks included ("L AY1 T"). */
  phones: string;
  /** A common perfect rhyme, to tell pronunciations apart ("read" as in "bed" or "need"). */
  example: string | null;
  perfect: SyllableGroup[];
  /** Words ending on the same long open vowel, unstressed (null when the word doesn't end on one). */
  lastSyllable: RhymeWord[] | null;
  near: RhymeWord[];
  /** Rare words left out because the writer has not asked for them, and how many of those are perfect rhymes. */
  hiddenRare: number;
  hiddenPerfect: number;
  hiddenLastSyllable: number;
}

export type RhymeResult =
  | { kind: "empty" }
  | { kind: "unknown"; word: string }
  | { kind: "found"; word: string; pronunciations: PronunciationRhymes[] };

const VOWEL_COUNT = 45; // 15 vowels with stress 0, 1 and 2 come first in the phone table
const REF_SHIFT = 16;
const NEAR_LIMIT = 150;
const LAST_SYLLABLE_LIMIT = 300;

const code = (pron: Pron, i: number) => pron.charCodeAt(i) - 33;
const isVowel = (phone: number) => phone < VOWEL_COUNT;
const stressOf = (phone: number) => phone % 3;

/** Parse the data file's text into an index. */
export function buildRhymeIndex(text: string): RhymeIndex {
  const lines = text.split("\n");
  const phones = (lines[1] ?? "").split(" ");
  if (phones.length < 69 || phones[0] !== "AA0") throw new Error("The rhyming dictionary is damaged.");
  const schwa = new Set(["AH0", "IH0", "UH0"].map((name) => phones.indexOf(name)));
  const openVowel = new Set(OPEN_VOWELS.map((name) => phones.indexOf(`${name}0`)));
  const words: string[] = [], prons: Pron[][] = [], commonFlags: number[] = [];
  const skipped = { malformed: 0, unknownPhone: 0 };
  let previous = "", rows = 0, lost = false;
  // A pronunciation is one or more characters, each a phone in the table.
  const last = String.fromCharCode(33 + phones.length - 1).replace(/[\]\\^-]/g, "\\$&");
  const valid = new RegExp(`^[!-${last}]+$`);
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line) continue;
    rows++;
    let mark = 1;
    while (mark < line.length && line[mark] !== ":" && line[mark] !== ";") mark++;
    const shared = line.charCodeAt(0) - 48;
    // Each word is written as the part it shares with the word before it plus the rest. After a row whose word
    // can't be read, rows that share a prefix with it can't be read either, until one shares nothing.
    if (shared === 0) lost = false;
    if (lost || mark >= line.length - 1 || mark === 1 && shared === 0 || shared < 0 || shared > previous.length) {
      skipped.malformed++;
      lost = true;
      continue;
    }
    const word = previous.slice(0, shared) + line.slice(1, mark);
    previous = word;
    const list = line.slice(mark + 1).split(" ");
    if (list.some((pron) => !pron)) { skipped.malformed++; continue; }
    if (!list.every((pron) => valid.test(pron))) { skipped.unknownPhone++; continue; }
    words.push(word);
    commonFlags.push(line[mark] === ":" ? 1 : 0);
    prons.push(list);
  }
  if (!words.length) throw new Error("The rhyming dictionary is empty.");
  const index: RhymeIndex = {
    words, prons, phones, schwa, openVowel, common: Uint8Array.from(commonFlags), skipped, rows,
    byWord: new Map(words.map((word, i) => [word, i])), perfect: new Map(), near: new Map(), lastVowel: new Map(),
  };
  const add = (map: Map<string, number[]>, key: string, ref: number) => {
    const list = map.get(key);
    if (list) { if (list[list.length - 1] !== ref) list.push(ref); } else map.set(key, [ref]);
  };
  for (let entry = 0; entry < prons.length; entry++) {
    const list = prons[entry]!;
    for (let p = 0; p < list.length && p < REF_SHIFT; p++) {
      const ref = entry * REF_SHIFT + p;
      for (const tail of tails(list[p]!, schwa)) {
        add(index.perfect, tail, ref);
        add(index.near, vowelsOf(tail), ref);
      }
      const final = finalOpenVowel(list[p]!, openVowel);
      if (final >= 0) {
        const refs = index.lastVowel.get(final);
        if (refs) refs.push(ref); else index.lastVowel.set(final, [ref]);
      }
    }
  }
  return index;
}

/**
 * Long vowels a last-syllable rhyme can end on (holiday, rainbow, butterfly, avenue). Not IY, ER, AA, AH or IH:
 * words ending on those unstressed (ability, amateur, feta) don't rhyme with a stressed one.
 */
const OPEN_VOWELS = ["AY", "AW", "AO", "EY", "OW", "OY", "UW"];

/** The stress-0 phone index of the long open vowel a pronunciation ends on, or -1. */
function finalOpenVowel(pron: Pron, openVowel: Set<number>): number {
  const phone = code(pron, pron.length - 1);
  if (!isVowel(phone)) return -1;
  const bare = phone - stressOf(phone);
  return openVowel.has(bare) ? bare : -1;
}

/** Stands for the schwa in a normalized tail. */
const SCHWA = "@";

/**
 * One character per phone with stress removed: a consonant keeps its character, a vowel becomes its stress-0
 * character, and the reduced vowels become SCHWA, so stressed "AH1" and the schwa stay apart.
 */
function normalize(pron: Pron, from: number, schwa: Set<number>): string {
  let out = "";
  for (let i = from; i < pron.length; i++) {
    const phone = code(pron, i);
    if (!isVowel(phone)) out += pron[i];
    else if (schwa.has(phone)) out += SCHWA;
    else out += String.fromCharCode(33 + phone - stressOf(phone));
  }
  return out;
}

/** Where a pronunciation's tails start: its last primary stress, then each secondary stress after it. */
function tailStarts(pron: Pron): number[] {
  let main = -1, fallback = -1, last = -1;
  for (let i = 0; i < pron.length; i++) {
    const phone = code(pron, i);
    if (!isVowel(phone)) continue;
    last = i;
    if (stressOf(phone) === 1) main = i;
    else if (stressOf(phone) === 2) fallback = i;
  }
  const start = main >= 0 ? main : fallback >= 0 ? fallback : last;
  if (start < 0) return [];
  const starts = [start];
  // A secondary stress starts a tail only in a closed syllable (dynamite, celebrate): CMUdict also marks many a
  // final "-y" as secondary (ability), and those should not rhyme with "bee".
  for (let i = start + 1; i < pron.length - 1; i++) {
    if (isVowel(code(pron, i)) && stressOf(code(pron, i)) === 2 && !isVowel(code(pron, i + 1))) starts.push(i);
  }
  return starts;
}

function tails(pron: Pron, schwa: Set<number>): string[] {
  return tailStarts(pron).map((start) => normalize(pron, start, schwa));
}

/** The vowels of a normalized tail. Consonant characters come after every vowel's in the phone table. */
function vowelsOf(tail: string): string {
  let out = "";
  for (const char of tail) if (char === SCHWA || char.charCodeAt(0) - 33 < VOWEL_COUNT) out += char;
  return out;
}

function syllables(pron: Pron): number {
  let count = 0;
  for (let i = 0; i < pron.length; i++) if (isVowel(code(pron, i))) count++;
  return count;
}

// Consonants by manner of articulation. Two consonants of the same manner (T and D, M and N) sound alike at the
// end of a line.
const MANNER: Record<string, number> = {
  P: 1, B: 1, T: 1, D: 1, K: 1, G: 1,
  CH: 2, JH: 2,
  F: 3, V: 3, TH: 3, DH: 3, S: 3, Z: 3, SH: 3, ZH: 3, HH: 3,
  M: 4, N: 4, NG: 4,
  L: 5, R: 5,
  W: 6, Y: 6,
};
/** Consonants that are nearly silent at the end of a sung line, so "time" still nearly rhymes with "high". */
const SOFT = new Set([1, 4, 5]);

/** The consonants after each vowel of a normalized tail, as manner classes (strings of digits). */
function clusters(tail: string, phones: string[]): { exact: string[]; manner: string[] } {
  const exact: string[] = [], manner: string[] = [];
  for (const char of tail) {
    const phone = char.charCodeAt(0) - 33;
    if (char === SCHWA || phone < VOWEL_COUNT) { exact.push(""); manner.push(""); continue; }
    exact[exact.length - 1] += char;
    manner[manner.length - 1] += String(MANNER[phones[phone]!] ?? 0);
  }
  return { exact, manner };
}

function clusterScore(a: string, b: string, am: string, bm: string): number {
  if (a === b) return 1;
  if (am === bm) return 0.75;
  if (!a || !b) return am.length + bm.length === 1 && SOFT.has(Number(am || bm)) ? 0.35 : 0.1;
  if (am[am.length - 1] === bm[bm.length - 1]) return 0.5;
  return 0.2;
}

/** How alike two tails with the same vowels sound, from 0 to 1. The final consonants count double. */
function similarity(query: string, candidate: string, phones: string[]): number {
  const q = clusters(query, phones), c = clusters(candidate, phones);
  let total = 0, weight = 0;
  for (let i = 0; i < q.exact.length; i++) {
    const w = i === q.exact.length - 1 ? 2 : 1;
    total += w * clusterScore(q.exact[i]!, c.exact[i] ?? "", q.manner[i]!, c.manner[i] ?? "");
    weight += w;
  }
  return weight ? total / weight : 0;
}

const APOSTROPHES = /[\u2018\u2019\u02bc]/g;

/**
 * The word to rhyme on: the last word of a phrase, lowercased, with straight apostrophes and without accents
 * (café is "cafe" in the dictionary). Apostrophes stay ('em, rockin'); other punctuation around the word goes.
 */
export function rhymeTarget(input: string): string {
  const words = input.normalize("NFD").replace(/\p{M}+/gu, "").replace(APOSTROPHES, "'").split(/[\s\u2014\u2013/]+|--+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "")).filter((word) => /[\p{L}\p{N}]/u.test(word));
  return (words[words.length - 1] ?? "").toLowerCase();
}

/** Pronunciations of a word, trying a hyphenated word's last part and a possessive's base word. */
function pronunciationsOf(index: RhymeIndex, word: string): { entry: number; prons: Pron[] } | null {
  const at = index.byWord.get(word);
  if (at !== undefined) return { entry: at, prons: index.prons[at]! };
  if (word.includes("-")) return pronunciationsOf(index, word.slice(word.lastIndexOf("-") + 1));
  // A plural possessive sounds like its plural: "cats'" is "cats", read with only the apostrophe dropped.
  if (word.endsWith("s'")) {
    const plural = index.byWord.get(word.slice(0, -1));
    if (plural !== undefined) return { entry: plural, prons: index.prons[plural]! };
  }
  // Otherwise the base word plus the ending "'s" (or a plural's "s") adds: "night's", or "cats'" with no "cats".
  const possessive = /^(.+?)(?:'s|s')$/.exec(word);
  const base = possessive ? index.byWord.get(possessive[1]!) : undefined;
  if (base === undefined) return null;
  return { entry: -1, prons: index.prons[base]!.map((pron) => pron + possessiveEnding(index, pron)) };
}

/** The sound "'s" adds: IH Z after S, Z, SH, ZH, CH or JH; S after P, T, K, F or TH; Z after anything else. */
function possessiveEnding(index: RhymeIndex, pron: Pron): string {
  const last = index.phones[code(pron, pron.length - 1)]!;
  const char = (name: string) => String.fromCharCode(33 + index.phones.indexOf(name));
  if (["S", "Z", "SH", "ZH", "CH", "JH"].includes(last)) return char("IH0") + char("Z");
  if (["P", "T", "K", "F", "TH"].includes(last)) return char("S");
  return char("Z");
}

export function phoneNames(index: RhymeIndex, pron: Pron): string {
  return [...pron].map((char) => index.phones[char.charCodeAt(0) - 33]).join(" ");
}

/** Rhymes for a word, or for the last word of a phrase. Rare words are counted but left out unless asked for. */
export function findRhymes(index: RhymeIndex, input: string, options: { includeRare?: boolean } = {}): RhymeResult {
  const target = rhymeTarget(input);
  if (!target) return { kind: "empty" };
  // With its apostrophes first ('em, 'cause), then without them, as when the apostrophes were quote marks.
  const bare = target.replace(/^'+|'+$/g, "");
  const direct = pronunciationsOf(index, target);
  const word = direct || target === bare ? target : bare;
  const found = direct ?? (target !== bare ? pronunciationsOf(index, bare) : null);
  if (!found) return { kind: "unknown", word };
  const results: PronunciationRhymes[] = [];
  const seen = new Set<string>();
  for (const pron of found.prons) {
    const own = tails(pron, index.schwa);
    if (!own.length) continue;
    // Pronunciations that differ only before the stressed vowel rhyme alike; show them once.
    const signature = own.join("|");
    if (seen.has(signature)) continue;
    seen.add(signature);
    results.push(rhymesFor(index, found.entry, pron, own, !!options.includeRare));
  }
  if (!results.length) return { kind: "unknown", word };
  return { kind: "found", word, pronunciations: results };
}

/**
 * Abbreviations ("a.m."), letter names ("b") and short acronyms said as letters ("cd", "fbi": two or more
 * primary-stressed syllables) are in the dictionary but are no use as rhymes.
 */
function usable(word: string, pron: Pron): boolean {
  if (word.includes(".")) return false;
  if (word.length === 1) return word === "a" || word === "i" || word === "o";
  if (word.length > 3) return true;
  let vowels = 0, primary = 0;
  for (let i = 0; i < pron.length; i++) {
    const phone = code(pron, i);
    if (!isVowel(phone)) continue;
    vowels++;
    if (stressOf(phone) === 1) primary++;
  }
  return !(vowels >= 2 && primary === vowels);
}

function rhymesFor(index: RhymeIndex, self: number, pron: Pron, own: string[], includeRare: boolean): PronunciationRhymes {
  const whole = normalize(pron, 0, index.schwa);
  const homophone = (candidate: Pron) => normalize(candidate, 0, index.schwa) === whole;
  const perfect = new Map<number, RhymeWord>();
  let hiddenRare = 0, hiddenPerfect = 0;
  for (const tail of own) {
    for (const ref of index.perfect.get(tail) ?? []) {
      const entry = Math.floor(ref / REF_SHIFT);
      if (entry === self || perfect.has(entry)) continue;
      const candidate = index.prons[entry]![ref % REF_SHIFT]!;
      if (homophone(candidate) || !usable(index.words[entry]!, candidate)) continue;
      perfect.set(entry, { word: index.words[entry]!, syllables: syllables(candidate), rare: !index.common[entry] });
    }
  }
  // Words ending on the same long open vowel, its stress ignored, that aren't perfect rhymes already.
  const finalVowel = finalOpenVowel(pron, index.openVowel);
  const last = new Map<number, RhymeWord & { stress: number }>();
  for (const ref of finalVowel >= 0 ? index.lastVowel.get(finalVowel) ?? [] : []) {
    const entry = Math.floor(ref / REF_SHIFT);
    if (entry === self || perfect.has(entry) || last.has(entry)) continue;
    const candidate = index.prons[entry]![ref % REF_SHIFT]!;
    if (homophone(candidate) || !usable(index.words[entry]!, candidate)) continue;
    // Sung, a final vowel with some stress (rainbow, tomorrow) rhymes harder than an unstressed one (cello).
    const stress = [2, 0, 1][stressOf(code(candidate, candidate.length - 1))]!;
    last.set(entry, { word: index.words[entry]!, syllables: syllables(candidate), rare: !index.common[entry], stress });
  }
  const near = new Map<number, RhymeWord & { score: number }>();
  for (const tail of own) {
    for (const ref of index.near.get(vowelsOf(tail)) ?? []) {
      const entry = Math.floor(ref / REF_SHIFT);
      if (entry === self || perfect.has(entry) || last.has(entry)) continue;
      const candidate = index.prons[entry]![ref % REF_SHIFT]!;
      if (homophone(candidate) || !usable(index.words[entry]!, candidate)) continue;
      const match = tails(candidate, index.schwa).find((other) => vowelsOf(other) === vowelsOf(tail));
      if (!match || match === tail) continue;
      const score = similarity(tail, match, index.phones);
      const known = near.get(entry);
      if (!known || known.score < score) near.set(entry, { word: index.words[entry]!, syllables: syllables(candidate), rare: !index.common[entry], score });
    }
  }
  // CMUdict often has both "half-time" and "halftime"; keep the closed spelling.
  const listed = new Set([...perfect.values(), ...last.values(), ...near.values()].map((word) => word.word));
  for (const map of [perfect, last, near] as Map<number, RhymeWord>[]) {
    for (const [entry, word] of map) if (word.word.includes("-") && listed.has(word.word.replaceAll("-", ""))) map.delete(entry);
  }
  const byWord = (a: RhymeWord, b: RhymeWord) => (a.rare ? 1 : 0) - (b.rare ? 1 : 0) || a.word.localeCompare(b.word);
  const groups = new Map<number, RhymeWord[]>();
  for (const word of perfect.values()) {
    if (word.rare && !includeRare) { hiddenRare++; hiddenPerfect++; continue; }
    const group = groups.get(word.syllables) ?? [];
    group.push(word);
    groups.set(word.syllables, group);
  }
  let hiddenLastSyllable = 0;
  const lastWords: RhymeWord[] = [];
  // Common words first, then the more stressed endings, then shorter words.
  for (const word of [...last.values()].sort((a, b) => (a.rare ? 1 : 0) - (b.rare ? 1 : 0) || a.stress - b.stress || a.syllables - b.syllables || a.word.localeCompare(b.word))) {
    if (word.rare && !includeRare) { hiddenRare++; hiddenLastSyllable++; continue; }
    if (lastWords.length < LAST_SYLLABLE_LIMIT) lastWords.push({ word: word.word, syllables: word.syllables, rare: word.rare });
  }
  const nearWords: RhymeWord[] = [];
  // Closest sounds first; among equals, common and shorter words, as a lyric reaches for them.
  for (const word of [...near.values()].sort((a, b) => b.score - a.score || (a.rare ? 1 : 0) - (b.rare ? 1 : 0) || a.syllables - b.syllables || a.word.localeCompare(b.word))) {
    if (word.rare && !includeRare) { hiddenRare++; continue; }
    if (nearWords.length < NEAR_LIMIT) nearWords.push({ word: word.word, syllables: word.syllables, rare: word.rare });
  }
  const sorted = [...groups].sort(([a], [b]) => a - b).map(([count, words]) => ({ syllables: count, words: words.sort(byWord) }));
  const example = [...perfect.values()].filter((word) => !word.rare && /^[a-z]{3,}$/.test(word.word))
    .sort((a, b) => a.syllables - b.syllables || a.word.localeCompare(b.word))[0]?.word ?? null;
  return {
    phones: phoneNames(index, pron), example, perfect: sorted, lastSyllable: finalVowel >= 0 ? lastWords : null, near: nearWords,
    hiddenRare, hiddenPerfect, hiddenLastSyllable,
  };
}

/**
 * The word at a caret offset in a paragraph's text: the word the caret is in or just after. Combining accents are
 * part of the word. Apostrophes stay ('em, rockin', dogs') unless they are quote marks around it ('lens').
 */
export function wordAt(text: string, offset: number): string {
  const isWord = (char: string | undefined) => !!char && /[\p{L}\p{M}\p{N}'\u2019-]/u.test(char);
  let start = Math.min(offset, text.length), end = start;
  if (!isWord(text[start]) && isWord(text[start - 1])) { start--; end = start; }
  while (start > 0 && isWord(text[start - 1])) start--;
  while (end < text.length && isWord(text[end])) end++;
  let word = text.slice(start, end).replace(/^-+|-+$/g, "");
  const apostrophe = /['\u2019]/;
  // With an opening single quote right before the word, an apostrophe after it is the closing quote, even after
  // an s ('lens' and 'dogs' are quoted; dogs' alone is a possessive).
  const opened = apostrophe.test(word[0] ?? "") || text[start - 1] === "\u2018";
  if (opened && word.length > 1 && apostrophe.test(word[word.length - 1]!)) word = word.replace(/^['\u2019]/, "").slice(0, -1);
  return word;
}

/**
 * Text to insert a word at a caret offset: a space before it unless the caret follows a space or an opening
 * bracket or quote, a space after it when a word follows, and capitals when the paragraph is written in capitals.
 */
export function insertion(text: string, offset: number, word: string): string {
  const before = text[offset - 1], after = text[offset];
  const letters = text.replace(/[^\p{L}]/gu, "");
  const caps = letters.length > 1 && letters === letters.toUpperCase();
  let out = caps ? word.toUpperCase() : word;
  if (before && !/[\s(\[{"\u201c'\u2018\u2014-]/.test(before)) out = " " + out;
  if (after && /[\p{L}\p{N}]/u.test(after)) out += " ";
  return out;
}
