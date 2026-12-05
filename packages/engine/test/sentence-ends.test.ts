// Sentence ends used to be found with a regex that rescanned a run of punctuation from each of its characters, so a
// paragraph of 50 KB of "." took seconds to break across pages. The forward pass that replaced it must give the
// same offsets for every input; the old function is kept here as the reference. The pass now gives its ends one at a
// time, so pagination can stop at the foot of a page and not scan the rest of a long paragraph: read to the end it
// must give the same list, and stopped early, the first of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { paginate, type Script } from "../src/index.ts";
import { sentenceEnds as eachSentenceEnd } from "../src/sentence-ends.ts";
import { corpus, random, TOKENS } from "./adversarial.ts";

/** Every sentence end, as a list. */
const sentenceEnds = (text: string, from: number, to: number) => [...eachSentenceEnd(text, from, to)];

/** sentenceEnds as it was: the regex search. */
function oldSentenceEnds(text: string, from: number, to: number): { end: number; next: number }[] {
  const ends: { end: number; next: number }[] = [];
  const pattern = /[.!?]+["'”’)\]]*(?=\s)/g;
  pattern.lastIndex = from;
  for (let match = pattern.exec(text); match && match.index < to; match = pattern.exec(text)) {
    const end = match.index + match[0].length;
    let next = end;
    while (next < to && /\s/.test(text[next]!)) next++;
    if (end > from && next < to) ends.push({ end, next });
  }
  return ends;
}

const PUNCTUATION = [
  ".", ".", ".", "!", "?", "\"", "'", "”", "’", ")", "]", "“", "‘", "(", "[", "}", " ", " ", "\t", "\n", "\r", " ",
  " ", "　", "﻿", "a", "Hi", "。", "！", "́", "👩‍💻", "\ud83d", "\udc69",
];

test("sentenceEnds gives the old regex's offsets for every range of generated strings", () => {
  const next = random(21);
  const strings = [...corpus(22, 30_000, 300), ...corpus(23, 30_000, 300, PUNCTUATION, 40, 30)];
  assert.ok(strings.length > 50_000);
  let checked = 0;
  for (const text of strings) {
    const n = text.length;
    // The whole text, then ranges that start and end anywhere, including inside a run of punctuation and past it.
    const ranges: [number, number][] = [[0, n]];
    for (let k = 0; k < 4; k++) {
      const a = Math.floor(next() * (n + 1)), b = Math.floor(next() * (n + 1));
      ranges.push([Math.min(a, b), Math.max(a, b)]);
    }
    for (const [from, to] of ranges) {
      const got = sentenceEnds(text, from, to), want = oldSentenceEnds(text, from, to);
      if (JSON.stringify(got) !== JSON.stringify(want)) assert.deepEqual(got, want, `${JSON.stringify(text)} [${from}, ${to})`);
      checked++;
    }
  }
  assert.ok(checked > 250_000, `checked ${checked}`);
});

test("sentenceEnds reads a fractional, negative, NaN or out-of-range start or end the way the old regex did", () => {
  for (const text of ["! x", "a. b! c", "..  x", "?) y"]) {
    for (const from of [0.5, 1.5, -1, -0.5, Number.NaN, 2.9]) {
      assert.deepEqual(sentenceEnds(text, from, text.length), oldSentenceEnds(text, from, text.length), `${JSON.stringify(text)} from ${from}`);
    }
    for (const to of [text.length + 5, Number.POSITIVE_INFINITY, -1, 1.5, Number.NaN]) {
      assert.deepEqual(sentenceEnds(text, 0, to), oldSentenceEnds(text, 0, to), `${JSON.stringify(text)} to ${to}`);
    }
  }
});

test("sentenceEnds gives the old regex's offsets at every start and end of short strings", () => {
  for (const text of corpus(24, 3000, 0, PUNCTUATION, 16, 8)) {
    for (let from = 0; from <= text.length; from++) {
      for (let to = from; to <= text.length; to++) assert.deepEqual(sentenceEnds(text, from, to), oldSentenceEnds(text, from, to));
    }
  }
});

test("stopped early, sentenceEnds has given the first of the old regex's offsets", () => {
  const next = random(25);
  let checked = 0;
  for (const text of [...corpus(26, 10_000, 0), ...corpus(27, 10_000, 0, PUNCTUATION, 40, 30)]) {
    const want = oldSentenceEnds(text, 0, text.length);
    const count = Math.floor(next() * (want.length + 1));
    const got: { end: number; next: number }[] = [];
    for (const end of eachSentenceEnd(text, 0, text.length)) {
      if (got.length === count) break;
      got.push(end);
    }
    assert.deepEqual(got, want.slice(0, count), JSON.stringify(text));
    checked += count;
  }
  assert.ok(checked > 5000, `checked ${checked}`);
});

test("sentenceEnds takes time in proportion to the run of punctuation", () => {
  // Doubling the text doubles the work. The old regex took four times as long, and 1 MB took hours.
  const time = (size: number) => {
    let best = Infinity;
    for (let k = 0; k < 3; k++) {
      const text = ".".repeat(size) + "\"".repeat(size);
      const started = performance.now();
      sentenceEnds(text, 0, text.length);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  time(100_000);
  const small = time(1_000_000), large = time(2_000_000);
  assert.ok(large < 3 * small + 50, `1M: ${small.toFixed(1)} ms, 2M: ${large.toFixed(1)} ms`);
});

test("a paragraph of 100 KB of sentence punctuation paginates quickly", () => {
  // Before: 24 KB of "." took a second, and each page's search grew with the square of the run, so 100 KB took far
  // longer. The bound is wide for a busy machine.
  for (const unit of [".", "!?", ".”", ".)", "?!'"]) {
    const script: Script = {
      titlePage: [],
      paragraphs: [
        { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. A - DAY" }] },
        { id: "a", type: "action", runs: [{ text: unit.repeat(Math.ceil(100_000 / unit.length)) }] },
      ],
    };
    const started = performance.now();
    const pagination = paginate(script);
    const ms = performance.now() - started;
    assert.ok(pagination.pages.length > 25, `${JSON.stringify(unit)} pages: ${pagination.pages.length}`);
    assert.ok(ms < 5000, `${JSON.stringify(unit)}: paginate took ${Math.round(ms)} ms`);
  }
});
