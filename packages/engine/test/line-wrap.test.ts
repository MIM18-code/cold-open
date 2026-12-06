// The wrapper used to wrap a whole paragraph in one go. It now finds lines as they are asked for, so pagination can
// read the first lines of a paragraph of many pages without wrapping the rest of it for every page. Asked for every
// line it must give the ranges the old loop gave, and asked for fewer, the first of them. The old loop is kept
// here as the reference.
import assert from "node:assert/strict";
import { test } from "node:test";

import { WIDE, wrapLines, wrapping } from "../src/line-wrap.ts";
import { wrap } from "../src/pagination.ts";
import { corpus, random } from "./adversarial.ts";

// The old loop's own patterns, as main had them, so a change to the wrapper's cannot change the reference with it.
const OLD_WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u3098\u309B-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;
const NO_LINE_START = /[、。，．・：；？！ー々〟」』）］｝〕〉》】〙〗ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]/;
const NO_LINE_END = /[「『（［｛〔〈《【〘〖〝]/;

/** wrapLines as it was: one pass over the whole text. */
function oldWrapLines(text: string, firstWidth: number, width: number): [number, number][] {
  const lines: [number, number][] = [];
  let cols: number[] | undefined, edges: Set<number> | undefined;
  if (OLD_WIDE.test(text)) {
    cols = new Array<number>(text.length + 1).fill(0); edges = new Set([text.length]);
    for (const { index, segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
      edges.add(index);
      const width = OLD_WIDE.test(segment) || /[\uD800-\uDBFF\uFE0F]/.test(segment) ? 2 : 1;
      for (let k = 0; k < segment.length; k++) cols[index + k + 1] = cols[index + k]! + (k === 0 ? width : 0);
    }
  }
  const span = (from: number, to: number) => cols ? cols[to]! - cols[from]! : to - from;
  const whole = (i: number) => !edges || edges.has(i);
  const reach = (from: number, limit: number) => {
    if (!cols) return from + limit;
    let i = from;
    while (i < text.length && cols[i + 1]! - cols[from]! <= limit) i++;
    while (i > from + 1 && !whole(i)) i--;
    while (i < text.length && (i <= from || !whole(i))) i++;
    return i;
  };
  let start = 0, nextHard = -2;
  while (start < text.length) {
    const limit = Math.max(1, lines.length ? width : firstWidth);
    if (nextHard !== -1 && nextHard < start) nextHard = text.indexOf("\n", start);
    const hard = nextHard;
    const end = hard >= 0 ? hard : text.length;
    if (span(start, end) <= limit) {
      lines.push([start, end]);
      if (hard < 0) break;
      start = hard + 1;
      if (start === text.length) lines.push([start, start]);
      continue;
    }
    let cut = -1, next = -1;
    const hang = reach(start, limit);
    if (text[hang] === "-" && text[hang - 1] !== " " && text[hang + 1] !== "-" && whole(hang + 1)) {
      cut = next = hang + 1;
    }
    for (let i = hang; i > start && cut < 0; i--) {
      if (cols && whole(i) && (OLD_WIDE.test(text[i - 1]!) || OLD_WIDE.test(text[i] ?? "")) && !NO_LINE_START.test(text[i] ?? "") && !NO_LINE_END.test(text[i - 1]!)) {
        cut = next = i;
        break;
      }
      if (text[i] === " " && whole(i + 1)) {
        cut = i;
        next = i;
        break;
      }
      if (text[i - 1] === "-" && i - 1 > start && text[i - 2] !== " " && i < end && text[i] !== "-" && whole(i)) {
        cut = next = i;
        break;
      }
    }
    if (cut < 0) cut = next = hang;
    lines.push([start, cut]);
    start = next;
    while (text[start] === " ") start++;
    if (text[start] === "\n") {
      start++;
      if (start === text.length) lines.push([start, start]);
    }
  }
  if (!lines.length) lines.push([0, 0]);
  return lines;
}

// What a script holds: words, words longer than a line, hyphens that hang or break, runs of spaces, soft returns,
// glyphs that make a line tall, wide characters and emoji.
const WORDS = [
  "a", "I", "the", "door", "opens", "slowly.", "Nell", "steps", "in!", "cold", "kitchen,", "where", "nothing?", "moves...",
  "rain-soaked", "well-to-do", "mother-in-law", "--", "-", "—", "O'Hara", "Mr.", "(beat)", "\"Yes.\"", "antidisestablishmentarianism",
  "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch-on-sea", "x".repeat(70), "-".repeat(9), "€5", "Acme™", "ไทย", "हिन्दी",
  "日本語", "漢字、かな。", "「はい」", "한국어", "🎬", "👩‍💻", "é", "é", "\t",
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

test("wrapLines gives the old loop's ranges for generated strings at widths 1 to 61", () => {
  const next = random(31);
  let checked = 0;
  const check = (text: string, first: number, width: number) => {
    const got = wrapLines(text, first, width), want = oldWrapLines(text, first, width);
    if (JSON.stringify(got) !== JSON.stringify(want)) assert.deepEqual(got, want, `${JSON.stringify(text)} first ${first} width ${width}`);
    checked++;
  };
  // Every width, with the first line the same, wider and narrower.
  const allWidthCount = HEAVY ? 300 : 40;
  for (const text of [...proseCorpus(32, allWidthCount), ...corpus(33, allWidthCount, 0)]) {
    for (const width of WIDTHS) {
      check(text, width, width);
      check(text, WIDTHS[Math.floor(next() * 61)]!, width);
    }
  }
  // Three pairs of widths on many more strings, and on every prefix of some of them.
  const broadCount = HEAVY ? 20_000 : 2000;
  for (const text of [...proseCorpus(34, broadCount), ...corpus(35, broadCount, HEAVY ? 150 : 25)]) {
    for (let k = 0; k < 3; k++) check(text, WIDTHS[Math.floor(next() * 61)]!, WIDTHS[Math.floor(next() * 61)]!);
  }
  assert.ok(checked > (HEAVY ? 200_000 : 20_000), `checked ${checked}`);
  assert.deepEqual(wrap("one two three", 7), oldWrapLines("one two three", 7, 7));
});

test("wrapLines reads a zero, negative, fractional, infinite or NaN width the way the old loop did", () => {
  const odd = [0, -1, -0.5, 0.5, 1.5, 34.9, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];
  const count = HEAVY ? 200 : 30;
  for (const text of [...proseCorpus(36, count), ...corpus(37, count, 0)]) {
    for (const first of odd) {
      for (const width of [...odd, 10]) {
        assert.deepEqual(wrapLines(text, first, width), oldWrapLines(text, first, width), `${JSON.stringify(text)} first ${first} width ${width}`);
      }
    }
  }
});

test("asked for some lines, the wrapper gives the first of all the lines and says whether there are that many", () => {
  const next = random(38);
  let checked = 0;
  const count = HEAVY ? 8000 : 800;
  for (const text of [...proseCorpus(39, count), ...corpus(40, count, HEAVY ? 50 : 10)]) {
    const first = WIDTHS[Math.floor(next() * 61)]!, width = WIDTHS[Math.floor(next() * 61)]!;
    const all = oldWrapLines(text, first, width);
    const label = `${JSON.stringify(text)} first ${first} width ${width}`;
    // In steps of random size up to the end, then past it.
    const steps = wrapping(text, first, width);
    assert.equal(steps.lines.length, 0, label);
    for (let count = 0; count <= all.length + 2; count += 1 + Math.floor(next() * 4)) {
      assert.equal(steps.more(count), all.length >= count, `${label} count ${count}`);
      assert.ok(steps.lines.length >= Math.min(count, all.length), `${label} count ${count}`);
      assert.deepEqual(steps.lines, all.slice(0, steps.lines.length), `${label} count ${count}`);
      // Asking again, or for fewer, changes nothing.
      const before: number = steps.lines.length;
      steps.more(count - 1);
      steps.more(count);
      assert.equal(steps.lines.length, before, `${label} count ${count}`);
      checked++;
    }
    steps.more(Infinity);
    assert.deepEqual(steps.lines, all, label);
    // One line at a time.
    const single = wrapping(text, first, width);
    for (let count = 1; single.more(count); count++) assert.ok(single.lines.length <= count + 1, label);
    assert.deepEqual(single.lines, all, label);
    // A fractional, negative or NaN count wraps no more than it must.
    const odd = wrapping(text, first, width);
    assert.equal(odd.more(Number.NaN), false, label);
    assert.equal(odd.more(-1), true, label);
    assert.equal(odd.more(0), true, label);
    assert.equal(odd.lines.length, 0, label);
    assert.equal(odd.more(0.5), true, label);
    assert.deepEqual(odd.lines, all.slice(0, odd.lines.length), label);
  }
  assert.ok(checked > (HEAVY ? 50_000 : 5000), `checked ${checked}`);
});

test("an offset is added to every range, and text the caller has searched for a wide character wraps the same without the search", () => {
  const next = random(41);
  let narrow = 0, wide = 0;
  const count = HEAVY ? 10_000 : 1000;
  for (const text of [...proseCorpus(42, count), ...corpus(43, count, 0)]) {
    const first = WIDTHS[Math.floor(next() * 61)]!, width = WIDTHS[Math.floor(next() * 61)]!, offset = Math.floor(next() * 5000);
    const want = oldWrapLines(text, first, width).map(([from, to]) => [from + offset, to + offset]);
    const shifted = wrapping(text, first, width, offset);
    shifted.more(Infinity);
    assert.deepEqual(shifted.lines, want, `${JSON.stringify(text)} first ${first} width ${width} offset ${offset}`);
    const told = wrapping(text, first, width, offset, WIDE.test(text));
    told.more(Infinity);
    assert.deepEqual(told.lines, want, `${JSON.stringify(text)} first ${first} width ${width} offset ${offset}`);
    if (WIDE.test(text)) wide++;
    else narrow++;
  }
  assert.ok(narrow > (HEAVY ? 5000 : 500) && wide > (HEAVY ? 5000 : 500), `narrow ${narrow}, wide ${wide}`);
});

test("the wrapper's wide characters are main's, at every range's edges and for every code unit", () => {
  // Main's ranges, written out apart from the pattern above.
  const ranges: [number, number][] = [
    [0x1100, 0x115F], [0x2E80, 0x303E], [0x3041, 0x3098], [0x309B, 0x33FF], [0x3400, 0x4DBF], [0x4E00, 0x9FFF], [0xA000, 0xA4CF],
    [0xAC00, 0xD7A3], [0xF900, 0xFAFF], [0xFE30, 0xFE4F], [0xFF00, 0xFF60], [0xFFE0, 0xFFE6],
  ];
  const inRange = (code: number) => ranges.some(([low, high]) => code >= low && code <= high);
  for (const [low, high] of ranges) {
    for (const code of [low, high]) assert.equal(WIDE.test(String.fromCharCode(code)), true, `U+${code.toString(16)} is wide`);
    for (const code of [low - 1, high + 1]) assert.equal(WIDE.test(String.fromCharCode(code)), inRange(code), `U+${code.toString(16)}`);
  }
  // The gaps a slip would close: between hiragana's voiced marks, and either side of the CJK blocks.
  for (const code of [0x10FF, 0x1160, 0x2E7F, 0x303F, 0x3040, 0x3099, 0x309A, 0x4DC0, 0x4DFF, 0xA4D0, 0xABFF, 0xD7A4, 0xF8FF, 0xFB00, 0xFE2F, 0xFE50, 0xFEFF, 0xFF61, 0xFFDF, 0xFFE7]) {
    assert.equal(WIDE.test(String.fromCharCode(code)), false, `U+${code.toString(16)} is not wide`);
  }
  for (let code = 0; code <= 0xFFFF; code++) {
    const char = String.fromCharCode(code);
    if (WIDE.test(char) !== OLD_WIDE.test(char) || WIDE.test(char) !== inRange(code)) assert.fail(`U+${code.toString(16)}: the wrapper says ${WIDE.test(char)}, main ${OLD_WIDE.test(char)}`);
  }
});

// Pagination passes over a first part of a paragraph without wrapping it when the part is sure to be taller than a
// page. It is sure from a count of characters, which rests on these three facts about text with no wide character.
test("without wide characters a line holds at most its width and one more, and only spaces and returns fall between lines", () => {
  const next = random(44);
  const narrowWords = WORDS.filter((word) => !OLD_WIDE.test(word));
  let checked = 0;
  const narrowCount = HEAVY ? 30_000 : 3000;
  for (const text of [...proseCorpus(45, narrowCount, narrowWords), ...corpus(46, narrowCount, HEAVY ? 100 : 20)]) {
    if (OLD_WIDE.test(text)) continue;
    const first = WIDTHS[Math.floor(next() * 61)]!, width = WIDTHS[Math.floor(next() * 61)]!;
    const lines = wrapLines(text, first, width);
    const label = `${JSON.stringify(text)} first ${first} width ${width}`;
    let at = 0, solid = 0;
    lines.forEach(([from, to], index) => {
      assert.ok(from >= at && to >= from, `${label}: line ${index} out of order`);
      assert.ok(to - from <= (index ? width : first) + 1, `${label}: line ${index} too long`);
      assert.ok(/^[ \n]*$/.test(text.slice(at, from)), `${label}: text skipped before line ${index}`);
      at = to;
    });
    assert.ok(/^[ \n]*$/.test(text.slice(at)), `${label}: text skipped after the last line`);
    for (const char of text.split("")) if (char !== " " && char !== "\n") solid++;
    assert.ok(lines.length >= solid / (Math.max(first, width) + 1), `${label}: ${lines.length} lines for ${solid} characters`);
    checked++;
  }
  assert.ok(checked > (HEAVY ? 30_000 : 3000), `checked ${checked}`);
});
