// Random co-writing sessions: two to seven people type, restructure, number, review and undo over connections that lag,
// drop, half-close and come back, while the relay restarts and others join. Whatever happens, everyone ends with the same
// well-formed script, and nothing anyone typed is lost unless someone took it out.
//
// A failure prints the seed and the shortest list of steps found that still fails. To play one again, or to run longer:
//   COLLAB_MIX=structure COLLAB_SEED=1234 node --test test/collab/fuzz.test.ts
//   COLLAB_SEEDS=5000 COLLAB_STEPS=400 node --test test/collab/fuzz.test.ts
import { failure, MIXES, plan, shrink, type MixName } from "./plan.ts";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { relay } from "./room.ts";

const { COLLAB_MIX, COLLAB_SEED, COLLAB_FROM = "0", COLLAB_SEEDS = "25", COLLAB_STEPS = "120" } = process.env;
after(() => relay.close());
// Seeds of longer runs that failed once.
const FOUND: Partial<Record<MixName, number[]>> = {
  writing: [52658, 11105896, 12110793],
  structure: [
    970030, 701191, 702706, 709241, 711101, 711329, 713122, 717926, 718658, 720034, 731566, 731839, 733095, 735008, 756277, 757960,
    7200146, 7203314, 8500404, 11202844, 11500446, 12204986,
  ],
  production: [702746, 708535, 711295, 712404, 714966, 732567, 738508, 8500165],
  folder: [6224, 6341, 7300, 23203, 23497, 26182, 40426, 41712, 304223, 500434, 502629, 510977],
  review: [704275, 705044, 707225, 710479, 712254, 713015, 713066, 714292, 715113, 723211, 7300731, 9406224, 11405127],
};

for (const mix of Object.keys(MIXES) as MixName[]) test(`random sessions end in one script with nothing lost: ${mix}`, { skip: !!COLLAB_MIX && COLLAB_MIX !== mix }, () => {
  const from = Number(COLLAB_SEED ?? COLLAB_FROM), count = COLLAB_SEED ? 1 : Number(COLLAB_SEEDS);
  for (const seed of [...COLLAB_SEED ? [] : FOUND[mix] ?? [], ...Array.from({ length: count }, (_, i) => from + i)]) {
    const steps = plan(seed, MIXES[mix], Number(COLLAB_STEPS)), error = failure(seed, steps);
    if (!error) continue;
    const short = shrink(seed, steps), last = failure(seed, short) ?? error;
    assert.fail(`${mix}, seed ${seed}: ${error.message}\n\nShortest: ${last.message}\n${short.map((step) => JSON.stringify(step)).join("\n")}\n${last.stack}`);
  }
});
