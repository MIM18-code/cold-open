// The change list Cold Open sends with a handoff must fit what Backlot validates. Backlot checks in its limits
// (production-changes-limits.json, copied here byte for byte) and tests its schema against them; this side checks that
// the engine's output for a demanding script stays inside them, so a narrowing on either side fails a test.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { backlotChanges, parseFdx, productionSnapshot, type ProductionChanges } from "@screenplay/engine";

const limits = JSON.parse(readFileSync(new URL("./fixtures/backlot-production-changes-limits.json", import.meta.url), "utf8")) as {
  version: number; maxString: number; maxScenes: number; maxKinds: number; kinds: string[]; maxBodyBytes: number;
};

/** Every way a change list can break Backlot's limits, as plain messages; empty when it fits. */
function outsideLimits(changes: ProductionChanges): string[] {
  const problems: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") { if (value.length > limits.maxString) problems.push(`${path} is ${value.length} characters`); }
    else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}/${i}`));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}/${key}`);
  };
  if (changes.version !== limits.version) problems.push(`version ${changes.version}`);
  if (changes.scenes.length > limits.maxScenes) problems.push(`${changes.scenes.length} scenes`);
  changes.scenes.forEach((scene, i) => {
    if (scene.kinds.length > limits.maxKinds) problems.push(`/scenes/${i}/kinds has ${scene.kinds.length}`);
    for (const kind of scene.kinds) if (!limits.kinds.includes(kind)) problems.push(`/scenes/${i}/kinds has ${kind}`);
  });
  walk(changes, "");
  const bytes = Buffer.byteLength(JSON.stringify({ productionChanges: changes }));
  if (bytes > limits.maxBodyBytes) problems.push(`${bytes} bytes`);
  return problems;
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
/** One scene with a 5,000-character heading, a 300-character number, 600 speaking characters and 2,500 tags, one labelled with 2,000 characters. */
function demandingScript(labelSuffix = "") {
  const heading = `INT. ${"LONG CORRIDOR ".repeat(400)}`.slice(0, 4990) + " - NIGHT";
  const tags = Array.from({ length: 2500 }, (_, i) => `<Text TagNumber="${i + 1}">prop ${i + 1}</Text><Text> </Text>`).join("");
  const definitions = Array.from({ length: 2500 }, (_, i) =>
    `<TagDefinition Id="def-${i + 1}" CatId="props" Number="${i + 1}" Label="${escape(i === 0 ? "L".repeat(2000) : `Prop ${i + 1}${labelSuffix}`)}"/>`).join("");
  const cast = Array.from({ length: 600 }, (_, i) => `<Paragraph Type="Character"><Text>PLAYER ${String(i + 1).padStart(3, "0")}</Text></Paragraph><Paragraph Type="Dialogue"><Text>Here.</Text></Paragraph>`).join("");
  return parseFdx(`<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5"><Content>
<Paragraph Type="Scene Heading" Number="${"9".repeat(300)}"><Text>${escape(heading)}</Text></Paragraph>
<Paragraph Type="Action">${tags}</Paragraph>${cast}
</Content><TagData><TagCategories><TagCategory Id="props" Name="Props" Number="1"/></TagCategories><TagDefinitions>${definitions}</TagDefinitions></TagData></FinalDraft>`);
}

test("the change list for a long heading, a long tag label and thousands of tags stays within Backlot's limits", () => {
  const first = productionSnapshot(demandingScript());
  const scene = first.scenes[0]!;
  assert.equal(scene.heading.length, 4998);
  assert.equal(scene.number?.length, 300);
  assert.equal(scene.characters.length, 600);
  assert.equal(scene.tags.length, 2500);
  assert.equal(scene.tags.find(t => t.id === "def-1")!.label.length, 2000);
  const added = backlotChanges(null, first);
  assert.deepEqual(outsideLimits(added), []);
  // A later send of the same scene with every tag relabelled carries both versions of it.
  const revised = productionSnapshot(demandingScript(" (revised)"));
  revised.scenes[0] = { ...revised.scenes[0]!, sceneId: scene.sceneId, headingId: scene.headingId };
  const changed = backlotChanges({ ...first, sentAt: "2027-02-01T12:00:00.000Z", projectId: "p" }, revised);
  assert.deepEqual(changed.scenes[0]!.kinds, ["tags"]);
  assert.ok(changed.scenes[0]!.before && changed.scenes[0]!.after);
  assert.deepEqual(outsideLimits(changed), []);
});

test("the limits walker refuses what Backlot refuses", () => {
  const base = backlotChanges(null, productionSnapshot(demandingScript()));
  const long = structuredClone(base);
  long.scenes[0]!.after!.heading = "H".repeat(limits.maxString + 1);
  assert.match(outsideLimits(long).join(), /heading is 20001 characters/);
  const kinds = structuredClone(base);
  kinds.scenes[0]!.kinds = [...limits.kinds, "added"] as typeof kinds.scenes[0]["kinds"];
  assert.match(outsideLimits(kinds).join(), /kinds has 9/);
  assert.match(outsideLimits({ ...base, version: 2 as 1 }).join(), /version 2/);
});
