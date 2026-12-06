// One paragraph of 150,000 characters (a Fountain file with no blank lines reads as one) took ten minutes to
// paginate: for every page, every sentence end left in the paragraph was tried as a place to break, and each try laid
// out everything from the top of the page to that sentence. Time grew with the cube of the length. It must grow in
// step with the length: twice the paragraph, about twice the time. Where the pages break is checked against the
// old code in pagination-differential.test.ts; here, that nothing is lost and no page overfills.
//
// A paragraph with East Asian wide characters wraps by columns and graphemes, not by index, and was left on the
// old path at first. It is held to the same rule here, at sizes its slower wrap allows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { linesPerPage, locksFromPagination, paginate, type Pagination, type PaginationOptions, type Paragraph, type Run, type Script } from "../src/index.ts";
import { random } from "./adversarial.ts";

const WORDS = ["the", "door", "opens", "slowly", "and", "Nell", "steps", "into", "a", "cold", "kitchen", "where", "nothing", "moves", "rain-soaked", "coat"];

/** About `chars` characters shaped like the file that was slow: short lines under soft returns, a new run every few lines. */
function longRuns(chars: number, seed: number, stops = true): Run[] {
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const runs: Run[] = [];
  let run = "", length = 0;
  while (length < chars) {
    let line = pick(WORDS);
    line = line[0]!.toUpperCase() + line.slice(1);
    while (line.length < 50) line += ` ${pick(WORDS)}`;
    run += `${line}${stops ? pick([".", ".", "?", "!", ","]) : ""}\n`;
    if (next() < 0.4) {
      runs.push(next() < 0.3 ? { text: run, italic: true } : { text: run });
      length += run.length;
      run = "";
    }
  }
  return runs;
}

const WIDE_WORDS = ["日本語", "漢字", "かな", "台所", "雨", "彼女は", "ドアを", "開ける", "ゆっくり", "한국어", "寒い", "何も", "動かない"];

/**
 * About `chars` characters with wide ones among them, a new run every few sentences. "mixed": English with a wide
 * word one time in four. "wide": wide words run together, with a full stop and a space here and there. "tail":
 * English that ends in one wide character, which every page before it has to be told from.
 */
function wideRuns(chars: number, kind: "mixed" | "wide" | "tail", seed = 1): Run[] {
  if (kind === "tail") return [...longRuns(chars, seed), { text: "終" }];
  const next = random(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  const runs: Run[] = [];
  let run = "", length = 0;
  while (length < chars) {
    if (kind === "mixed") {
      let sentence = pick(WORDS);
      sentence = sentence[0]!.toUpperCase() + sentence.slice(1);
      for (let k = 3 + Math.floor(next() * 9); k > 0; k--) sentence += ` ${next() < 0.25 ? pick(WIDE_WORDS) : pick(WORDS)}`;
      run += `${sentence}${pick([".", ".", "?", "!", ","])}${next() < 0.1 ? "\n" : " "}`;
    } else {
      for (let k = 2 + Math.floor(next() * 8); k > 0; k--) run += pick(WIDE_WORDS);
      run += pick(["。", "。", "、", "！", ". ", "? "]);
    }
    if (next() < 0.3) {
      runs.push(next() < 0.3 ? { text: run, italic: true } : { text: run });
      length += run.length;
      run = "";
    }
  }
  return runs;
}

const speech = (chars: number, seed = 1, stops = true): Script => ({
  titlePage: [],
  paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. KITCHEN - NIGHT" }] },
    { id: "c", type: "character", runs: [{ text: "NELL" }] },
    { id: "d", type: "dialogue", runs: longRuns(chars, seed, stops) },
    { id: "t", type: "transition", runs: [{ text: "CUT TO:" }] },
  ],
});
const action = (chars: number, seed = 1, stops = true): Script => ({
  titlePage: [],
  paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. KITCHEN - NIGHT" }] },
    { id: "d", type: "action", runs: longRuns(chars, seed, stops) },
  ],
});

/** The same two scripts with the long paragraph's runs replaced. */
const speechOf = (runs: Run[]): Script => {
  const script = speech(0);
  script.paragraphs.find((p) => p.id === "d")!.runs = runs;
  return script;
};
const actionOf = (runs: Run[]): Script => {
  const script = action(0);
  script.paragraphs.find((p) => p.id === "d")!.runs = runs;
  return script;
};

/** The long paragraph's text comes out whole and in order, only spaces and returns dropped at line ends, and no page holds more lines than fit. */
function intact(script: Script, pagination: Pagination, options: PaginationOptions = {}): void {
  const paragraph = script.paragraphs.find((p) => p.id === "d") as Paragraph;
  const text = paragraph.runs.map((run) => run.text).join("");
  const capacity = linesPerPage() - (options.sceneContinueds ? 2 : 0);
  let at = 0;
  for (const page of pagination.pages) {
    const lines = page.lines.filter((line) => line.paragraphId === "d" && !line.generated);
    for (const line of lines) {
      assert.ok(line.from >= at, `page ${page.number}: a line starts at ${line.from}, before ${at}`);
      assert.ok(/^[ \n]*$/.test(text.slice(at, line.from)), `page ${page.number}: text lost before ${line.from}`);
      assert.equal(line.runs.map((run) => run.text).join(""), text.slice(line.from, line.to), `page ${page.number}: line at ${line.from}`);
      at = line.to;
    }
    assert.ok(page.lines.every((line) => line.generated || line.y < capacity), `page ${page.number} overfills`);
  }
  assert.ok(/^[ \n]*$/.test(text.slice(at)), "text lost at the end");
}

const HEAVY = process.env.SCREENPLAY_HEAVY_TESTS === "1";
const TIMED_RUNS = HEAVY ? 3 : 2;

/**
 * The quickest of `TIMED_RUNS` runs of each of two scripts, taken turn about: timed one after the
 * other a busy spell on the machine would fall on one of them alone.
 */
function timeBoth(a: Script, b: Script, options: PaginationOptions = {}): [number, number] {
  let bestA = Infinity, bestB = Infinity;
  for (let k = 0; k < TIMED_RUNS; k++) {
    let started = performance.now();
    paginate(a, options);
    bestA = Math.min(bestA, performance.now() - started);
    started = performance.now();
    paginate(b, options);
    bestB = Math.min(bestB, performance.now() - started);
  }
  return [bestA, bestB];
}

const CASES: [string, (chars: number) => Script, PaginationOptions, number][] = [
  ["a speech", (chars) => speech(chars), {}, HEAVY ? 600_000 : 250_000],
  ["a speech with scene continueds", (chars) => speech(chars), { sceneContinueds: true }, HEAVY ? 600_000 : 250_000],
  ["an action paragraph", (chars) => action(chars), {}, HEAVY ? 600_000 : 250_000],
  ["a speech broken at any line", (chars) => speech(chars), { breakAtSentences: false }, HEAVY ? 600_000 : 250_000],
  ["an action paragraph with no sentence ends", (chars) => action(chars, 1, false), {}, 600_000],
];

for (const [name, make, options, smallChars] of CASES) {
  test(`${name} of 150,000 characters paginates whole, and twice the length takes about twice the time`, () => {
    const script = make(150_000);
    const pagination = paginate(script, options);
    assert.ok(pagination.pages.length > 40, `pages: ${pagination.pages.length}`);
    intact(script, pagination, options);
    // Large enough that the time is the paragraph's and not the clock's grain. The old code took four times as long
    // for twice the length at a tenth of this size, and never finished at this one.
    const largeChars = smallChars * 2;
    paginate(make(HEAVY ? 100_000 : 50_000), options);
    const [small, large] = timeBoth(make(smallChars), make(largeChars), options);
    assert.ok(large < 3 * small + 50, `${smallChars} characters: ${small.toFixed(0)} ms; ${largeChars}: ${large.toFixed(0)} ms`);
  });
}

test("a speech of 150,000 characters with every page locked paginates as it did unlocked", () => {
  const script = speech(150_000);
  const flow = paginate(script);
  const started = performance.now();
  const locked = paginate(script, { locks: locksFromPagination(flow) });
  const ms = performance.now() - started;
  assert.deepEqual(locked.pages, flow.pages);
  // Wide for a busy machine: this took minutes when every lock tried every sentence end left in the paragraph.
  assert.ok(ms < 20_000, `took ${Math.round(ms)} ms`);
});

const WIDE_CASES: [string, (chars: number) => Script, PaginationOptions, number][] = [
  ["an action paragraph of English and wide words", (chars) => actionOf(wideRuns(chars, "mixed")), {}, HEAVY ? 40_000 : 20_000],
  ["a speech of English and wide words", (chars) => speechOf(wideRuns(chars, "mixed")), {}, HEAVY ? 40_000 : 20_000],
  ["a speech of English and wide words with scene continueds", (chars) => speechOf(wideRuns(chars, "mixed")), { sceneContinueds: true }, HEAVY ? 40_000 : 20_000],
  ["an action paragraph of wide words", (chars) => actionOf(wideRuns(chars, "wide")), {}, HEAVY ? 40_000 : 20_000],
  ["a speech of wide words broken at any line", (chars) => speechOf(wideRuns(chars, "wide")), { breakAtSentences: false }, HEAVY ? 40_000 : 20_000],
  ["a speech of English that ends in one wide character", (chars) => speechOf(wideRuns(chars, "tail")), {}, HEAVY ? 300_000 : 120_000],
];

for (const [name, make, options, size] of WIDE_CASES) {
  test(`${name} paginates whole, and twice the length takes about twice the time`, () => {
    const script = make(size);
    const pagination = paginate(script, options);
    assert.ok(pagination.pages.length > (HEAVY ? 12 : 4), `pages: ${pagination.pages.length}`);
    intact(script, pagination, options);
    // The old code took eight times as long for twice the length, and minutes at the smaller of these sizes.
    paginate(make(size / 4), options);
    const [small, large] = timeBoth(make(size), make(2 * size), options);
    assert.ok(large < 3 * small + 50, `${size} characters: ${small.toFixed(0)} ms; ${2 * size}: ${large.toFixed(0)} ms`);
  });
}
