// Cutting a stretch out of a paragraph's runs, for the printed lines of pagination. Kept apart from pagination.ts so
// tests can check it against the loop it replaces without making it part of the engine's exports.
import type { Run } from "./model.ts";

/** Where each run starts in the runs' joined text, with the text's length as one more entry at the end. */
export function runStarts(runs: readonly Run[]): number[] {
  const starts = [0];
  for (const run of runs) starts.push(starts.at(-1)! + run.text.length);
  return starts;
}

/**
 * The runs that cover [from, to) of the joined text, cut at both ends. `starts` is runStarts(runs): with it the
 * first run is found by halving, not by walking the runs from the start for every line of a paragraph.
 */
export function sliceRuns(runs: readonly Run[], starts: readonly number[], from: number, to: number): Run[] {
  const out: Run[] = [];
  // The first run that ends after `from`. Runs before it lie wholly before the stretch.
  let low = 0, high = runs.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (starts[mid + 1]! <= from) low = mid + 1;
    else high = mid;
  }
  // Runs that start at or after `to` lie wholly after it.
  for (let i = low; i < runs.length && starts[i]! < to; i++) {
    const run = runs[i]!, at = starts[i]!;
    const start = Math.max(from, at), end = Math.min(to, at + run.text.length);
    if (end > start) out.push({ ...run, text: run.text.slice(start - at, end - at) });
  }
  return out;
}
