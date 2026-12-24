// The Characters panel's rows, next and previous speech, rename tracking and highlight colors.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { SCENE_COLORS, ScreenplayDoc, characterReport, omitScene, parseFountain, plainText, unomitScene, type Script } from "@screenplay/engine";

import {
  HUES, characterRows, followName, freeHue, highlightMarks, listRows, speechIndex, stepSpeech,
} from "../src/renderer/features/characters/model.ts";

const SCRIPT = `INT. KITCHEN - DAY

NELL (40s) waits. OLD PIET (80s) sleeps in the corner.

NELL
Well?

BOB (V.O.)
Coming.

NELL (CONT'D)
(quietly)
Now.

INT. HALL - DAY

Old Piet snores. Nell steps over him.

ANNA
Me first.

BOB ^
No, me.

EXT. YARD - NIGHT

NELL (O.S.)
Enough.
`;

const script = (text = SCRIPT): Script => ScreenplayDoc.fromScript(parseFountain(text)).toScript();
const find = (s: Script, text: string) => s.paragraphs.find((p) => plainText(p.runs) === text)!.id;

test("rows count speeches and scenes as Reports does, whatever the cue's extension", () => {
  const s = script();
  const rows = characterRows(s);
  assert.deepEqual(rows.map((r) => [r.name, r.speeches, r.scenes, r.speaking]), [
    ["NELL", 3, 3, true], ["OLD PIET", 0, 2, false], ["BOB", 2, 2, true], ["ANNA", 1, 1, true],
  ]);
  // The same rows as the report, apart from the pages it needs a layout for.
  const pages = { firstPage: "", lastPage: "", pages: 0 };
  assert.deepEqual(rows, characterReport(s).map((r) => ({ ...r, ...pages })));
  // Every speech the rows count is one the arrows can reach.
  const index = speechIndex(s.paragraphs);
  for (const row of rows) assert.equal(index.cues.get(row.name)?.length ?? 0, row.speeches);
});

test("sorting and filtering keep people who never speak last", () => {
  const rows = characterRows(script());
  const names = (...args: [Parameters<typeof listRows>[1], string]) => listRows(rows, ...args).map((r) => r.name);
  assert.deepEqual(names("speeches", ""), ["NELL", "BOB", "ANNA", "OLD PIET"]);
  assert.deepEqual(names("appearance", ""), ["NELL", "BOB", "ANNA", "OLD PIET"]);
  assert.deepEqual(names("name", ""), ["ANNA", "BOB", "NELL", "OLD PIET"]);
  assert.deepEqual(names("name", " piet o"), ["OLD PIET"]);
  assert.deepEqual(names("name", "zed"), []);
});

test("next and previous walk a character's speeches and wrap, through extensions and dual dialogue", () => {
  const s = script();
  const index = speechIndex(s.paragraphs);
  const nell = ["NELL", "NELL (CONT'D)", "NELL (O.S.)"].map((cue) => find(s, cue));
  assert.deepEqual(index.cues.get("NELL"), nell);

  const heading = s.paragraphs[0]!.id;
  assert.equal(stepSpeech(index, "NELL", heading, 1), nell[0]);
  assert.equal(stepSpeech(index, "NELL", nell[0]!, 1), nell[1]);
  assert.equal(stepSpeech(index, "NELL", nell[2]!, 1), nell[0]);
  assert.equal(stepSpeech(index, "NELL", heading, -1), nell[2]);
  assert.equal(stepSpeech(index, "NELL", nell[0]!, -1), nell[2]);

  // From inside a speech, previous leaves it; from another character's line, it finds the nearest one above.
  assert.equal(stepSpeech(index, "NELL", find(s, "Now."), -1), nell[0]);
  assert.equal(stepSpeech(index, "NELL", find(s, "Now."), 1), nell[2]);
  assert.equal(stepSpeech(index, "NELL", find(s, "Me first."), -1), nell[1]);
  assert.equal(stepSpeech(index, "NELL", find(s, "Enough."), 1), nell[0]);

  // Side by side, each column is its own speech.
  const left = find(s, "Me first."), right = find(s, "No, me.");
  assert.ok(s.paragraphs.find((p) => p.id === left)!.dual && s.paragraphs.find((p) => p.id === right)!.dual);
  assert.deepEqual(index.lines.get(left), { name: "ANNA", speech: 0 });
  assert.deepEqual(index.lines.get(right), { name: "BOB", speech: 1 });
  assert.equal(stepSpeech(index, "BOB", left, 1), index.cues.get("BOB")![1]);
  assert.equal(stepSpeech(index, "BOB", right, 1), index.cues.get("BOB")![0]);

  // One speech: both ways lead to it, also from inside it.
  const anna = index.cues.get("ANNA")![0];
  for (const from of [heading, anna!, left, find(s, "Enough."), null, "gone"]) {
    assert.equal(stepSpeech(index, "ANNA", from, 1), anna);
    assert.equal(stepSpeech(index, "ANNA", from, -1), anna);
  }
  assert.equal(stepSpeech(index, "NELL", null, 1), nell[0]);
  assert.equal(stepSpeech(index, "NELL", null, -1), nell[2]);
  assert.equal(stepSpeech(index, "OLD PIET", heading, 1), null);
});

test("an omitted scene's speeches are out until it is restored", () => {
  const doc = ScreenplayDoc.fromScript(parseFountain(SCRIPT));
  const hall = doc.scenes()[1]!;
  omitScene(doc, hall.sceneId);
  assert.deepEqual(characterRows(doc.toScript()).map((r) => [r.name, r.speeches]), [["NELL", 3], ["OLD PIET", 0], ["BOB", 1]]);
  const index = speechIndex(doc.paragraphs());
  assert.equal(index.cues.has("ANNA"), false);
  const bob = index.cues.get("BOB")![0]!;
  assert.equal(stepSpeech(index, "BOB", bob, 1), bob);

  const omitted = doc.paragraphs().find((p) => plainText(p.runs) === "OMITTED")!;
  assert.ok(unomitScene(doc, omitted.id));
  assert.equal(speechIndex(doc.paragraphs()).cues.get("BOB")!.length, 2);
});

test("an inline note in a cue is no part of the name, and a blank cue is nobody", () => {
  const s: Script = { titlePage: [], paragraphs: [
    { id: "c1", type: "character", runs: [{ text: "NELL" }, { text: "check spelling", note: true }] },
    { id: "d1", type: "dialogue", runs: [{ text: "Hi." }] },
    { id: "c2", type: "character", runs: [] },
    { id: "d2", type: "dialogue", runs: [{ text: "Who?" }] },
  ] };
  assert.deepEqual([...speechIndex(s.paragraphs).cues], [["NELL", ["c1"]]]);
  assert.deepEqual(characterRows(s).map((r) => r.name), ["NELL"]);
});

test("highlights mark cues, parentheticals and dialogue of the chosen characters only", () => {
  const s = script();
  const marks = highlightMarks(speechIndex(s.paragraphs), new Map([["NELL", 0], ["ANNA", 3]]));
  const text = new Map(s.paragraphs.map((p) => [p.id, plainText(p.runs)]));
  assert.deepEqual(marks.map((m) => [text.get(m.paragraphId), m.className.at(-1)]), [
    ["NELL", "0"], ["Well?", "0"], ["NELL (CONT'D)", "0"], ["(quietly)", "0"], ["Now.", "0"],
    ["ANNA", "3"], ["Me first.", "3"], ["NELL (O.S.)", "0"], ["Enough.", "0"],
  ]);
  assert.deepEqual(highlightMarks(speechIndex(s.paragraphs), new Map()), []);
});

test("a highlight follows a renamed character and waits for a deleted one", () => {
  const before = script(), cues = speechIndex(before.paragraphs).cues.get("NELL")!;
  const retype = (names: Record<string, string>) => speechIndex(before.paragraphs.map((p) => names[p.id] ? { ...p, runs: [{ text: names[p.id]! }] } : p));
  assert.equal(followName(retype(Object.fromEntries(cues.map((id) => [id, "NORA"]))), "NELL", cues), "NORA");
  // One of three cues retyped: NELL is still there.
  assert.equal(followName(retype({ [cues[0]!]: "NORA" }), "NELL", cues), "NELL");
  // Split between two names, or gone: the name stands.
  assert.equal(followName(retype({ [cues[0]!]: "NORA", [cues[1]!]: "NORA", [cues[2]!]: "JO" }), "NELL", cues), "NELL");
  assert.equal(followName(speechIndex([]), "NELL", cues), "NELL");
});

test("each highlighted character gets a color of their own until the palette runs out", () => {
  const used: number[] = [];
  for (let i = 0; i < HUES; i++) used.push(freeHue(used));
  assert.deepEqual(used, [0, 1, 2, 3, 4, 5]);
  assert.equal(freeHue([0, 2]), 1);
  assert.equal(freeHue([...used, 0]), 1);
});

test("script text stays readable on every tint, in light and dark", () => {
  const css = readFileSync(new URL("../src/renderer/features/characters/characters.css", import.meta.url), "utf8");
  const hues = [...css.matchAll(/\.characters-hue-(\d) \{ --characters-hue: (#[\da-f]{6}); \}/g)].map((m) => m[2]!);
  assert.equal(hues.length, HUES);
  const allowed = SCENE_COLORS.filter((c) => !["Orange", "Yellow", "Brown", "Gray"].includes(c.name)).map((c) => c.value.toLowerCase());
  for (const hue of hues) assert.ok(allowed.includes(hue), `${hue} is not from the scene palette`);
  const [light, dark] = css.match(/light-dark\(color-mix\(in srgb, var\(--characters-hue\) (\d+)%, transparent\), color-mix\(in srgb, var\(--characters-hue\) (\d+)%/)!.slice(1).map((n) => Number(n) / 100);
  const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const luminance = (rgb: number[]) => {
    const [r, g, b] = rgb.map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
  };
  for (const theme of [{ paper: "#ffffff", inks: ["#17191c", "#4c5157"], weight: light! }, { paper: "#26282b", inks: ["#e9eaec", "#aeb2b8"], weight: dark! }]) {
    for (const hue of hues) {
      const tint = luminance(channels(hue).map((x, i) => x * theme.weight + channels(theme.paper)[i]! * (1 - theme.weight)));
      for (const ink of theme.inks) {
        const text = luminance(channels(ink));
        const ratio = (Math.max(tint, text) + 0.05) / (Math.min(tint, text) + 0.05);
        assert.ok(ratio >= 4.5, `${ink} on ${hue} over ${theme.paper}: ${ratio.toFixed(2)}`);
      }
    }
  }
});
