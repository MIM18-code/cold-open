// Seeded generators of hostile strings for equivalence tests: an old implementation kept in a test file is run
// beside its replacement on every string, and both must give the same result. Not English: runs of white space and
// punctuation, unbalanced brackets, every spelling of CONT'D, wide and combining characters, emoji joined with
// zero-width joiners, lone surrogates, and letters that match ASCII only when cased.

/** mulberry32: a small fixed-seed generator, so a failure can be reproduced. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const TOKENS: readonly string[] = [
  // White space, ASCII and not.
  " ", " ", " ", "  ", "\t", "\n", "\n\n", "\r", "\r\n", "\v", "\f", " ", " ", "　", "﻿", " ", "​",
  // Sentence punctuation, closers and openers.
  ".", ".", "!", "?", "...", "?!", ".\"", ".'", ".”", ".’", ".)", ".]", "\"", "'", "”", "’", "“", "‘", ")", "]", "}", "(", "[", "{",
  "(", ")", "((", "))", "( )", "(V.O.)", "(O.S.)", "(CONT'D)", "( CONT’D )", "(cont'd)", "(CONTD)", "(CONTINUED)", "(CONT.)",
  // CONT'D in every spelling.
  "CONT'D", "CONT’D", "cont'd", "Cont’D", "CONTD", "CONT", "CONT'", "CONT''D", "CONT'DD", "CONT'D.", "CONT’D..", "CONT 'D", "XCONT'D",
  "CONT'D_", "CONT'D1", "CONT'Dé",
  // Cue and Fountain marks, hyphens.
  "^", "^ ", "-", "--", "—", "–", "_", "*", "#", "@", "~", "=", ":",
  // Words and letters.
  "a", "x", "BOB", "Bob", "MAYA SANTOS", "I", "D", "d", "C", "O", "N", "T", "1", "42",
  // Letters that match ASCII only case-insensitively or change length when cased.
  "ſ", "ı", "K", "ß", "ﬆ", "ŉ", "ǰ", "İ", "ﬁ",
  // Wide, kinsoku and combining characters.
  "漢", "日本語", "한국어", "。", "、", "「", "」", "（", "）", "ー", "っ", "́", "́́", "゙", "が".normalize("NFD"),
  // Emoji: zero-width joiner chains, flags, skin tones, variation selectors.
  "👩‍💻", "👨‍👩‍👧‍👦", "🇺🇸", "👩🏽", "❤️", "️", "‍", "🎬",
  // Lone surrogates.
  "\ud83d", "\udc69",
];

/** One string from tokens, sometimes repeating a token as a long run. */
export function adversarial(next: () => number, tokens: readonly string[] = TOKENS, maxTokens = 24, maxRun = 40): string {
  const pick = () => tokens[Math.floor(next() * tokens.length)]!;
  const count = Math.floor(next() * (maxTokens + 1));
  let out = "";
  for (let i = 0; i < count; i++) {
    const token = pick();
    out += next() < 0.15 ? token.repeat(1 + Math.floor(next() * maxRun)) : token;
  }
  return out;
}

/**
 * `count` generated strings, then every prefix (by UTF-16 unit, so surrogate pairs are split at the end) of the
 * first `prefixed` of them, plus the empty string and each token alone.
 */
export function corpus(seed: number, count: number, prefixed = 300, tokens: readonly string[] = TOKENS, maxTokens = 24, maxRun = 40): string[] {
  const next = random(seed);
  const strings = ["", ...tokens];
  for (let i = 0; i < count; i++) strings.push(adversarial(next, tokens, maxTokens, maxRun));
  for (let i = 0; i < prefixed; i++) {
    const text = strings[tokens.length + 1 + i]!;
    for (let end = 1; end < text.length; end++) strings.push(text.slice(0, end));
  }
  return strings;
}
