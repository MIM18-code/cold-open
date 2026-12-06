// wrapLines used to search for the next hard return from the start of every wrapped line, so a long paragraph with
// no return took time growing with the square of its length. It now remembers the next return. These tests hold the
// old loop as a reference and check that every line range is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import { wrap } from "../src/index.ts";
import { corpus, random, TOKENS } from "./adversarial.ts";

// ----- Reference: wrapLines as it was before the next return was remembered ---------------------------------
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u3098\u309B-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/** CJK line-breaking rules (kinsoku): closing punctuation never starts a line, and opening brackets never end one. */
const NO_LINE_START = /[、。，．・：；？！ー々〟」』）］｝〕〉》】〙〗ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]/;
const NO_LINE_END = /[「『（［｛〔〈《【〘〖〝]/;

/** wrap() with a different width for the first line (a hanging or indented first line). */
function oldWrapLines(text: string, firstWidth: number, width: number): [number, number][] {
  const lines: [number, number][] = [];
  // Column offsets and grapheme boundaries, only for text with wide characters; everything else keeps plain
  // index arithmetic. A grapheme is two columns when wide or an emoji, else one, and a line never ends inside one.
  let cols: number[] | undefined, edges: Set<number> | undefined;
  if (WIDE.test(text)) {
    cols = new Array<number>(text.length + 1).fill(0); edges = new Set([text.length]);
    for (const { index, segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)) {
      edges.add(index);
      const width = WIDE.test(segment) || /[\uD800-\uDBFF\uFE0F]/.test(segment) ? 2 : 1;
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
  let start = 0;
  while (start < text.length) {
    const limit = Math.max(1, lines.length ? width : firstWidth);
    const hard = text.indexOf("\n", start);
    const end = hard >= 0 ? hard : text.length;
    if (span(start, end) <= limit) {
      lines.push([start, end]);
      if (hard < 0) break;
      start = hard + 1;
      if (start === text.length) lines.push([start, start]);
      continue;
    }
    let cut = -1, next = -1;
    // A hyphen just past the margin hangs there, ending the line (measured: Final Draft prints 62-character
    // action lines that end in a hyphen).
    const hang = reach(start, limit);
    if (text[hang] === "-" && text[hang - 1] !== " " && text[hang + 1] !== "-" && whole(hang + 1)) {
      cut = next = hang + 1;
    }
    for (let i = hang; i > start && cut < 0; i--) {
      if (cols && whole(i) && (WIDE.test(text[i - 1]!) || WIDE.test(text[i] ?? "")) && !NO_LINE_START.test(text[i] ?? "") && !NO_LINE_END.test(text[i - 1]!)) {
        cut = next = i;
        break;
      }
      if (text[i] === " " && whole(i + 1)) {
        cut = i;
        next = i;
        break;
      }
      // Final Draft also breaks after a hyphen inside a word (not after an em dash; measured).
      if (text[i - 1] === "-" && i - 1 > start && text[i - 2] !== " " && i < end && text[i] !== "-" && whole(i)) {
        cut = next = i;
        break;
      }
    }
    if (cut < 0) cut = next = hang;
    lines.push([start, cut]);
    start = next;
    while (text[start] === " ") start++;
    // A hanging hyphen or trailing spaces before a soft return already ended the line, so consume that break.
    if (text[start] === "\n") {
      start++;
      if (start === text.length) lines.push([start, start]);
    }
  }
  if (!lines.length) lines.push([0, 0]);
  return lines;
}

// ----- Tests -----------------------------------------------------------------------------------------------

const WIDTHS = [1, 2, 3, 5, 10, 29, 35, 61];
const HEAVY = process.env.SCREENPLAY_HEAVY_TESTS === "1";

// Soft returns after hyphens and after trailing spaces are where the loop consumes a return without wrapping to it.
const BREAKS = ["-\n", "-\n\n", " \n", "  \n", "   \n\n", "\n", "\n\n", "--\n", "- \n", "x-\n", "word-\n", " -\n"];
const WORDS = ["lorem", "ipsum", "dolor", "a", "x", "supercalifragilistic", "re-enter", "well--known", "漢字", "日本語の文章", "「a」", "👩‍💻", "é"];

test("wrap gives the same lines as the old loop on generated paragraphs at every width", () => {
  const paragraphs = [
    ...corpus(11, HEAVY ? 1000 : 150, HEAVY ? 10 : 4),
    ...corpus(12, HEAVY ? 1000 : 150, HEAVY ? 10 : 4, [...BREAKS, ...WORDS, " ", "  ", "-", "\n"], 80, 12),
    ...corpus(13, HEAVY ? 400 : 80, HEAVY ? 5 : 2, [...BREAKS, ...WORDS, ...TOKENS], 200, 8),
  ];
  let checked = 0;
  for (const text of paragraphs) {
    for (const width of WIDTHS) {
      const got = wrap(text, width), want = oldWrapLines(text, width, width);
      if (JSON.stringify(got) !== JSON.stringify(want)) assert.deepEqual(got, want, `${JSON.stringify(text)} at ${width}`);
      checked++;
    }
  }
  assert.ok(checked > (HEAVY ? 50_000 : 5000), `checked ${checked}`);
});

test("wrap gives the same lines as the old loop on long paragraphs with few returns", () => {
  const next = random(14);
  for (let i = 0; i < (HEAVY ? 40 : 8); i++) {
    let text = "";
    while (text.length < 5000) text += next() < 0.002 ? BREAKS[Math.floor(next() * BREAKS.length)]! : WORDS[Math.floor(next() * WORDS.length)]! + (next() < 0.8 ? " " : "");
    for (const width of WIDTHS) assert.deepEqual(wrap(text, width), oldWrapLines(text, width, width));
  }
});

test("wrap searches for each hard return once, not once per line", () => {
  // Counting the searches measures the work without depending on the machine's speed. Before: one search per line,
  // 3,279 for 200,000 characters at 61 with no return at all.
  const original = String.prototype.indexOf;
  const count = (text: string, width: number) => {
    let calls = 0;
    String.prototype.indexOf = function (this: string, search: string, position?: number) {
      if (search === "\n") calls++;
      return original.call(this, search, position);
    } as typeof original;
    try {
      const lines = wrap(text, width);
      assert.ok(lines.length > 1000);
    } finally {
      String.prototype.indexOf = original;
    }
    return calls;
  };
  for (const unit of ["x", "lorem ipsum dolor sit amet ", "日本語の文章です"]) {
    assert.equal(count(unit.repeat(Math.ceil(200_000 / unit.length)), 61), 1, unit);
  }
  // With returns: one search per return, plus the one that finds none after the last.
  const returns = 50;
  const text = ("lorem ipsum ".repeat(500) + "\n").repeat(returns);
  assert.ok(count(text, 61) <= returns + 1);
});
