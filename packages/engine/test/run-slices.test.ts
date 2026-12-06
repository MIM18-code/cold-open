// Cutting a printed line out of a paragraph's runs used to walk every run from the first, for each line: a paragraph
// of 1,125 runs and 6,000 lines made 6.7 million visits to print once, and pagination printed it many times over.
// The first run is now found by halving over the runs' offsets. The old loop is kept here as the reference.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Run } from "../src/index.ts";
import { runStarts, sliceRuns } from "../src/run-slices.ts";
import { random } from "./adversarial.ts";

/** sliceRuns as it was. */
function oldSliceRuns(runs: readonly Run[], from: number, to: number): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const run of runs) {
    const start = Math.max(from, at), end = Math.min(to, at + run.text.length);
    if (end > start) out.push({ ...run, text: run.text.slice(start - at, end - at) });
    at += run.text.length;
  }
  return out;
}

const TEXTS = ["", "", "a", " ", "\n", "ab", "one two", "Nell steps in. ", "日本語", "👩‍💻", "\ud83d", "x".repeat(40)];
const MARKS: Partial<Run>[] = [{}, {}, { bold: true }, { italic: true }, { underline: true, allCaps: true }, { note: true }, { fdx: { Color: "#FF0000" } }, { styleExtra: "Shadow" }];

function randomRuns(next: () => number, most: number): Run[] {
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!;
  return Array.from({ length: Math.floor(next() * (most + 1)) }, () => ({ ...pick(MARKS), text: pick(TEXTS) }));
}

const HEAVY = process.env.SCREENPLAY_HEAVY_TESTS === "1";

test("sliceRuns gives the old loop's runs for every stretch of generated runs", () => {
  const next = random(51);
  let checked = 0;
  const rounds = HEAVY ? 3000 : 400;
  for (let round = 0; round < rounds; round++) {
    const runs = randomRuns(next, round % 10 === 0 ? 1500 : 12);
    const starts = runStarts(runs);
    const length = starts.at(-1)!;
    assert.equal(starts.length, runs.length + 1);
    assert.equal(length, runs.map((run) => run.text).join("").length);
    const check = (from: number, to: number) => {
      const got = sliceRuns(runs, starts, from, to), want = oldSliceRuns(runs, from, to);
      if (JSON.stringify(got) !== JSON.stringify(want)) assert.deepEqual(got, want, `round ${round} [${from}, ${to})`);
      checked++;
    };
    if (length <= 40) {
      // Every stretch, the ones that run backwards and past either end included.
      for (let from = -2; from <= length + 2; from++) for (let to = -2; to <= length + 2; to++) check(from, to);
    } else {
      for (let k = 0; k < 400; k++) {
        const from = Math.floor(next() * (length + 1));
        check(from, from + Math.floor(next() * 70));
        check(Math.floor(next() * (length + 1)), Math.floor(next() * (length + 1)));
      }
      check(0, length);
    }
  }
  assert.ok(checked > (HEAVY ? 500_000 : 60_000), `checked ${checked}`);
});

test("sliceRuns reads a fractional, infinite or NaN end of a stretch the way the old loop did", () => {
  const next = random(52);
  const odd = [0.5, 2.5, -0.5, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e9];
  for (let round = 0; round < (HEAVY ? 500 : 100); round++) {
    const runs = randomRuns(next, 12);
    const starts = runStarts(runs);
    for (const from of [...odd, 0, 3]) {
      for (const to of [...odd, 0, 7]) {
        assert.deepEqual(sliceRuns(runs, starts, from, to), oldSliceRuns(runs, from, to), `round ${round} [${from}, ${to})`);
      }
    }
  }
});

test("a cut run keeps its marks and the runs it came from are not changed", () => {
  const runs: Run[] = [{ text: "one " }, { text: "two", bold: true, fdx: { Color: "#FF0000" } }, { text: "" }, { text: " three", italic: true }];
  const kept = structuredClone(runs);
  assert.deepEqual(sliceRuns(runs, runStarts(runs), 2, 9), [{ text: "e " }, { text: "two", bold: true, fdx: { Color: "#FF0000" } }, { text: " t", italic: true }]);
  assert.deepEqual(runs, kept);
});
