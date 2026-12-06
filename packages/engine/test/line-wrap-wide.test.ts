// With a wide character in the text the wrapper counts columns by grapheme: two for a grapheme that holds a wide
// character or an emoji, one for any other. It used to cut the whole text into graphemes before wrapping a line of
// it. It now cuts a stretch at a time, as far as the lines asked for need, and pagination counts the same columns
// to pass over a first part of a paragraph that is sure to be taller than a page. line-wrap.test.ts holds the lines
// to the old loop's. These tests hold the columns to the old loop's, and prove the count. They are in a file of
// their own because a test file has two minutes, and the two together ran close to that on a busy machine.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Columns, WIDE, lineRoom, solidColumns, wrapLines, wrapping } from "../src/line-wrap.ts";
import { corpus, random } from "./adversarial.ts";

/** Main's pattern for wide characters, kept apart from the wrapper's (line-wrap.test.ts checks one against the other). */
const OLD_WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u3098\u309B-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

// What a script holds: words, words longer than a line, hyphens that hang or break, runs of spaces, soft returns,
// glyphs that make a line tall, wide characters and emoji.
const WORDS = [
  "a", "I", "the", "door", "opens", "slowly.", "Nell", "steps", "in!", "cold", "kitchen,", "where", "nothing?", "moves...",
  "rain-soaked", "well-to-do", "mother-in-law", "--", "-", "\u2014", "O'Hara", "Mr.", "(beat)", "\"Yes.\"", "antidisestablishmentarianism",
  "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch-on-sea", "x".repeat(70), "-".repeat(9), "\u20AC5", "Acme\u2122", "\u0E44\u0E17\u0E22", "\u0939\u093F\u0928\u094D\u0926\u0940",
  "日本語", "漢字、かな。", "「はい」", "한국어", "\u{1F3AC}", "\u{1F469}\u200D\u{1F4BB}", "\u00E9", "\u00E9", "\t",
];
const GAPS = [" ", " ", " ", " ", " ", "  ", "     ", "\n", "\n", " \n", "\n ", "\n\n", "- ", " -"];

function prose(next: () => number, words: readonly string[] = WORDS): string {
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const count = Math.floor(next() * 60);
  let out = next() < 0.1 ? pick(GAPS) : "";
  for (let i = 0; i < count; i++) out += pick(words) + pick(GAPS);
  return next() < 0.5 ? out.trimEnd() : out;
}

function proseCorpus(seed: number, count: number, words: readonly string[] = WORDS): string[] {
  const next = random(seed);
  return Array.from({ length: count }, () => prose(next, words));
}

const WIDTHS = Array.from({ length: 61 }, (_, i) => i + 1);
const HEAVY = process.env.SCREENPLAY_HEAVY_TESTS === "1";

// What breaks graphemes in odd places: wide characters that join (Hangul jamo, a tone mark, emoji joined by a
// zero-width joiner), marks that join what is before them, characters that join what is after them (U+0600),
// flags, half characters, and a run of marks longer than a stretch.
const WIDE_TOKENS: readonly string[] = [
  " ", " ", " ", " ", "  ", "\n", "\r\n", "\r", "\t", "\u3000", "-", "-", "--", "\u2014", ".", ". ", "? ", "a", "I", "the", "door", "rain-soaked", "x".repeat(70),
  "漢", "漢", "字", "日本語", "漢字、かな。", "「はい」", "（笑）", "。", "、", "ー", "っ", "ＡＢＣ", "１２", "￥", "\uFF76\uFF9E", "か\u3099", "\u3099", "一\u302A", "\u302A",
  "한국어", "\u1100", "\u1100\u1100", "\u1100\u1161\u11A8", "\u1100가", "가\u11A8", "\u1161", "\u11A8", "\u3297", "\u3297\u200D\u3299", "\u3030\uFE0F", "\u303D",
  "\u{1F3AC}", "\u{1F469}\u200D\u{1F4BB}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}", "\u{1F1EF}\u{1F1F5}", "\u{1F1EF}\u{1F1F5}\u{1F1FA}\u{1F1F8}", "\u{1F1EF}",
  "\u{1F44D}\u{1F3FD}", "\u{1F3FD}", "\u263A\uFE0F", "#\uFE0F\u20E3", "\u2764\uFE0F", "\uFE0F", "\u200D", "\u200D\u{1F3AC}", "\u200B", "\u00AD",
  "\u00E9", "e\u0301", "\u0301", "\u0301\u0301", "a" + "\u0301".repeat(40), "漢" + "\u0300".repeat(300), " \u0301", "e\u0301-", "-\u0301",
  "\ud83d", "\udc69", "\ud83c\ud83c", "a\ud800b", "\udc00\ud800", "\ud83c ", "\u0600", "\u06001", "\u0600 ", "\u0600漢", "\u0600\n",
  "\u0915\u094D\u0937", "\u0939\u093F\u0928\u094D\u0926\u0940", "\u0E44\u0E17\u0E22", "\u0E01\u0E33", "日-本", "本-", "-語", "a-日", "\u20AC5", "Acme\u2122",
];

/** The columns and grapheme starts of a whole text, as the old loop worked them out. */
function oldColumns(text: string): { cols: number[]; edges: Set<number> } {
  const cols = new Array<number>(text.length + 1).fill(0), edges = new Set([text.length]);
  for (const { index, segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
    edges.add(index);
    const width = OLD_WIDE.test(segment) || /[\uD800-\uDBFF\uFE0F]/.test(segment) ? 2 : 1;
    for (let k = 0; k < segment.length; k++) cols[index + k + 1] = cols[index + k]! + (k === 0 ? width : 0);
  }
  return { cols, edges };
}

/** Strings with wide characters: tokens glued together, the same with spaces between some characters, and prose. */
function wideCorpus(seed: number, count: number, prefixed: number): string[] {
  const next = random(seed);
  const spaced = corpus(seed + 1, count, 0, WIDE_TOKENS).map((text) => text.split("").map((char) => (next() < 0.05 ? `${char} ` : char)).join(""));
  return [...corpus(seed, count, prefixed, WIDE_TOKENS), ...spaced, ...proseCorpus(seed + 2, count, [...WORDS, ...WIDE_TOKENS])];
}

test("columns worked out a stretch at a time are the columns of the whole text, whatever the stretch", (t) => {
  const next = random(50);
  let checked = 0, wide = 0;
  for (const text of wideCorpus(51, HEAVY ? 1500 : 200, HEAVY ? 15 : 5)) {
    const { cols, edges } = oldColumns(text);
    const label = JSON.stringify(text);
    for (const stretch of [1, 2, 7, undefined]) {
      // Read in the order a wrap might: here and there, forward and back.
      const columns = new Columns(text, stretch);
      for (let k = 0; k < 6; k++) {
        const i = Math.floor(next() * (text.length + 3)), j = Math.floor(next() * (text.length + 1)), to = j + Math.floor(next() * (text.length + 1 - j));
        const limit = next() < 0.1 ? Number.NaN : Math.floor(next() * 70);
        assert.equal(columns.whole(i), edges.has(i), `${label} stretch ${stretch}: whole(${i})`);
        assert.equal(columns.fits(j, to, limit), cols[to]! - cols[j]! <= limit, `${label} stretch ${stretch}: fits(${j}, ${to}, ${limit})`);
        assert.equal(columns.col(j), cols[j], `${label} stretch ${stretch}: col(${j})`);
        assert.ok(columns.done <= text.length && (columns.done === text.length || edges.has(columns.done)), `${label} stretch ${stretch}: settled to ${columns.done}`);
        assert.equal(columns.at.length, columns.done + 1, `${label} stretch ${stretch}`);
      }
      columns.col(text.length);
      assert.deepEqual(columns.at, cols, `${label} stretch ${stretch}`);
      for (let i = 0; i <= text.length + 2; i++) assert.equal(columns.whole(i), edges.has(i), `${label} stretch ${stretch}: whole(${i})`);
      checked++;
    }
    if (WIDE.test(text)) wide++;
  }
  t.diagnostic(`${checked} readings of ${checked / 4} strings, ${wide} of them with a wide character`);
  assert.ok(checked > (HEAVY ? 25_000 : 2500) && wide > (HEAVY ? 5000 : 500), `checked ${checked}, wide ${wide}`);
});

test("a check that stops early reads no more of a long text than it needs", () => {
  const text = "日本語 and words ".repeat(20_000);
  const columns = new Columns(text);
  assert.equal(columns.fits(0, text.length, 61), false);
  assert.ok(columns.done < 2000, `settled ${columns.done} of ${text.length}`);
  const wrap = wrapping(text, 61, 61);
  assert.equal(wrap.more(60), true);
  assert.equal(wrap.lines.length, 60);
  assert.deepEqual(wrap.lines, wrapLines(text, 61, 61).slice(0, 60));
});

// Pagination's count for text with wide characters rests on these facts.
test("with wide characters a line holds at most its columns and a hanging hyphen, or its first grapheme and one, and only spaces and returns fall between lines", (t) => {
  const next = random(52);
  let checked = 0, full = 0, hung = 0;
  for (const text of wideCorpus(53, HEAVY ? 11_000 : 1100, HEAVY ? 10 : 5)) {
    if (!WIDE.test(text)) continue;
    const first = WIDTHS[Math.floor(next() * (next() < 0.2 ? 3 : 61))]!, width = WIDTHS[Math.floor(next() * (next() < 0.2 ? 3 : 61))]!;
    const lines = wrapLines(text, first, width);
    const { cols, edges } = oldColumns(text);
    const label = `${JSON.stringify(text)} first ${first} width ${width}`;
    let at = 0, printed = 0;
    lines.forEach(([from, to], index) => {
      const limit = index ? width : first, span = cols[to]! - cols[from]!;
      assert.ok(from >= at && to >= from, `${label}: line ${index} out of order`);
      assert.ok(span <= lineRoom(limit, true), `${label}: line ${index} is ${span} columns`);
      assert.ok(/^[ \n]*$/.test(text.slice(at, from)), `${label}: text skipped before line ${index}`);
      if (span === lineRoom(limit, true)) full++;
      if (span > limit) hung++;
      printed += span;
      at = to;
    });
    assert.ok(/^[ \n]*$/.test(text.slice(at)), `${label}: text skipped after the last line`);
    // Every grapheme that does not start with a space or a return starts on a line, so the lines hold its columns.
    let solid = 0;
    for (const index of edges) if (index < text.length && text[index] !== " " && text[index] !== "\n") solid += cols[index + 1]! - cols[index]!;
    assert.ok(printed >= solid, `${label}: ${printed} columns printed of ${solid}`);
    assert.ok(lines.length >= solid / lineRoom(Math.max(first, width), true), `${label}: ${lines.length} lines for ${solid} columns`);
    checked++;
  }
  // The bound is met, so it is no wider than it has to be.
  t.diagnostic(`${checked} strings with a wide character; ${hung} lines past their width, ${full} of them at the bound`);
  assert.ok(checked > (HEAVY ? 30_000 : 3000) && full > (HEAVY ? 100 : 10) && hung > (HEAVY ? 1000 : 100), `checked ${checked}, at the bound ${full}, past the width ${hung}`);
});

test("the count is two columns for a wide grapheme or an emoji, one for any other, none for one that starts with a space or return or is cut short", () => {
  const count = (text: string, end = text.length) => solidColumns(text)(end, Infinity);
  assert.equal(count("漢字かな"), 8);
  assert.equal(count("a 漢 b\n한"), 6);
  assert.equal(count("e\u0301"), 1);
  assert.equal(count("漢\u0300\u0300"), 2);
  assert.equal(count("\u{1F3AC}"), 2);
  assert.equal(count("\u{1F469}\u200D\u{1F4BB}"), 2);
  assert.equal(count("\u263A\uFE0F"), 2);
  // Alone, half an astral character and U+FE0F are two columns to the wrapper, but one character where no wide one is.
  assert.equal(count("\ud83d"), 1);
  assert.equal(count("a\uFE0F", 1), 0);
  // Marks after a space make one grapheme with it, which a wrap may drop.
  assert.equal(count(" \u0301\u0301x"), 1);
  // A grapheme counts once the part holds all of it.
  assert.equal(count("漢\u0300字", 1), 0);
  assert.equal(count("漢\u0300字", 2), 2);
  assert.equal(count("漢\u0300字", 3), 4);
  // Text of wide characters fills a line of 61 columns with 30 of them, and the count says so.
  const text = "漢".repeat(3000);
  assert.equal(count(text), 6000);
  assert.equal(wrapLines(text, 61, 61).length, 100);
  assert.equal(Math.ceil(6000 / lineRoom(61, true)), 97);
});

test("the first part of a text wraps to at least the lines its counted columns need, wherever the part ends", (t) => {
  const next = random(54);
  let checked = 0, texts = 0, wideParts = 0, narrowParts = 0, tight = 0;
  wideCorpus(55, HEAVY ? 10_000 : 1000, 0).forEach((text, n) => {
    const first = WIDTHS[Math.floor(next() * (next() < 0.2 ? 3 : 61))]!, width = WIDTHS[Math.floor(next() * (next() < 0.2 ? 3 : 61))]!;
    const room = lineRoom(Math.max(first, width, 1), true);
    const stretch = [1, 2, 7, undefined][n % 4];
    const count = solidColumns(text, stretch), capped = solidColumns(text, stretch);
    const most = Math.floor(next() * 40);
    const label = `${JSON.stringify(text)} first ${first} width ${width}`;
    // Every end for some texts, a few for the rest, always moving forward, and one past the end of the text.
    const every = n % 300 === 0;
    let before = 0;
    for (let end = 0; end <= text.length + 1; end += every ? 1 : 1 + Math.floor(next() * Math.max(1, text.length / 2))) {
      const part = text.slice(0, end);
      const columns = count(end, Infinity);
      const lines = wrapLines(part, first, width).length;
      assert.ok(lines * room >= columns, `${label} end ${end}: ${lines} lines for ${columns} columns`);
      assert.ok(columns >= before, `${label} end ${end}: the count went down`);
      // A count that stops once past `most` says the same about `most`.
      assert.equal(capped(end, most) > most, columns > most, `${label} end ${end} most ${most}`);
      // Asking again changes nothing.
      assert.equal(count(end, Infinity), columns, `${label} end ${end}`);
      before = columns;
      if (WIDE.test(part)) wideParts++;
      else narrowParts++;
      if (columns > 0 && (lines - 1) * room < columns) tight++;
      checked++;
    }
    texts++;
  });
  t.diagnostic(`${texts} strings, ${checked} first parts (${wideParts} with a wide character, ${narrowParts} without); for ${tight} of them one line fewer would not hold the count`);
  assert.ok(texts > (HEAVY ? 30_000 : 3000) && checked > (HEAVY ? 100_000 : 10_000) && wideParts > (HEAVY ? 50_000 : 5000) && narrowParts > (HEAVY ? 15_000 : 1500) && tight > (HEAVY ? 10_000 : 1000),
    `texts ${texts}, parts ${checked} (${wideParts} with a wide character, ${narrowParts} without), ${tight} where one line fewer would not hold the count`);
});
