// Plays random co-writing sessions until its time is up and reports each different way one failed, with the shortest list of
// steps found. For long runs after a change to merging, Undo, moves or the relay client:
//   npm run soak:collab -w @screenplay/desktop -- [--minutes=5] [--mix=structure] [--from=0] [--steps=120]
import { failure, kind, MIXES, plan, shrink, type MixName, type Step } from "./plan.ts";

import { relay } from "./room.ts";

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const minutes = Number(arg("minutes", "5")), only = arg("mix", ""), from = Number(arg("from", "0")), length = Number(arg("steps", "120"));
const names = (Object.keys(MIXES) as MixName[]).filter((name) => !only || name === only);
const started = performance.now(), found = new Map<string, { seed: number; mix: MixName; steps: Step[]; error: Error; times: number }>();
let seed = from;
for (; performance.now() - started < minutes * 60_000; seed++) for (const mix of names) {
  const steps = plan(seed, MIXES[mix], length), error = failure(seed, steps);
  if (!error) continue;
  const known = found.get(kind(error));
  if (known) known.times++;
  else {
    const short = shrink(seed, steps, 400);
    found.set(kind(error), { seed, mix, steps: short, error: failure(seed, short) ?? error, times: 1 });
  }
}
for (const [name, { seed, mix, steps, error, times }] of found) {
  console.log(`\n${times} × ${name}\n  ${mix}, seed ${seed}, ${steps.length} steps: ${error.message.split("\n").slice(0, 30).join("\n  ")}`);
  console.log(steps.map((step) => `  ${JSON.stringify(step)}`).join("\n"));
  console.log(error.stack?.split("\n").filter((line) => line.includes("file://") && !line.includes("node_modules")).slice(0, 8).join("\n"));
}
console.log(`\n${(seed - from) * names.length} sessions of ${length} steps (seeds ${from} to ${seed - 1}), ${found.size} kinds of failure.`);
await relay.close();
process.exitCode = found.size ? 1 : 0;
