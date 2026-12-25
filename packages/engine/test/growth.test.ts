// Work that once grew with the square of a script: twice the script must take about twice the time, not four times.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenplayDoc, characterPresence, characterReport, findMentions, paginate, parseFdx, type Paragraph, type Script } from "../src/index.ts";

const line = (id: string, type: Paragraph["type"], text: string): Paragraph => ({ id, type, runs: [{ text }] });

/** The quickest of three runs at a size and at twice the size, taken turn about so a busy spell falls on both. */
function doubles(what: string, size: number, prepare: (size: number) => () => unknown): void {
  const runs = [prepare(size), prepare(size * 2)], best = [Infinity, Infinity];
  for (let k = 0; k < 3; k++) runs.forEach((run, i) => {
    const started = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(started);
    best[i] = Math.min(best[i]!, (user + system) / 1000);
  });
  assert.ok(best[1]! < 3 * best[0]! + 50, `${what}, ${size}: ${best[0]!.toFixed(0)} ms; twice as many: ${best[1]!.toFixed(0)} ms`);
}

/** A different name for every number, in letters. */
const name = (i: number) => `Q${[...i.toString(26)].map((digit) => String.fromCharCode(65 + Number.parseInt(digit, 26))).join("")}X`;

test("the character report grows with the names a script introduces", () => {
  doubles("names", 6000, (size) => {
    const script: Script = { titlePage: [], paragraphs: Array.from({ length: size / 50 }, (_, p) =>
      line(`a${p}`, "action", Array.from({ length: 50 }, (_, i) => `${name(p * 50 + i)} (30).`).join(" "))) };
    assert.equal(characterReport(script, null).length, size);
    return () => characterReport(script, null);
  });
});

test("pagination grows with the paragraphs of one speech", () => {
  doubles("paragraphs", 1000, (size) => {
    const script: Script = { titlePage: [], paragraphs: [line("c", "character", "NELL"), ...Array.from({ length: size }, (_, i) => line(`l${i}`, "lyrics", "La la la."))] };
    const lines = paginate(script).pages.flatMap((page) => page.lines).filter((printed) => !printed.generated);
    assert.deepEqual(lines.map((printed) => printed.paragraphId), script.paragraphs.map((paragraph) => paragraph.id));
    return () => paginate(script);
  });
});

test("reading a live script grows with its notes and paragraphs", () => {
  doubles("notes", 1000, (size) => {
    const body = Array.from({ length: size }, (_, i) => `<Paragraph Type="Action"><Text>Line ${String(i).padStart(5, "0")}</Text></Paragraph>`).join("");
    const notes = Array.from({ length: size }, (_, i) => `<ScriptNote Id="${i}" Range="${i * 11},${i * 11 + 4}"/>`).join("");
    const doc = ScreenplayDoc.fromScript(parseFdx(`<FinalDraft DocumentType="Script" Version="5"><Content>${body}</Content><ScriptNotes>${notes}</ScriptNotes></FinalDraft>`));
    return () => doc.toScript();
  });
});

test("reading a live script grows with the tags made in it", () => {
  doubles("tags", 8000, (size) => {
    const doc = ScreenplayDoc.fromScript({ titlePage: [], paragraphs: [line("a", "action", "A key.")] });
    doc.ydoc.transact(() => {
      for (let i = 0; i < size; i++) doc.meta.set(`fdx.tagDefinition.t${i}`, { id: `t${i}`, label: `prop ${i}`, category: "Props", categoryId: "c", categoryNumber: 1 });
    });
    return () => doc.toScript();
  });
});

test("the character report finds the names findMentions finds, however they are written", () => {
  const names = ["KIT", "SKIPPER", "JO ANN", "ÉLISE", "日本", "MAN #2", "#2", "R2-D2", "O'HARA", "ΟΔΥΣΣΕΥΣ", "MARIE-ÈVE", "JO_ÉMI ROY"];
  const lines = ["Kit waits.", "\u212Ait waits.", "Kitty waits.", "S\u212AIPPER and ſkipper.", "ſKIPPER", "JO ANN sits.", "Jo Ann  sits.", "Jo-Ann sits.", "Élise, élise.", "日本 waits.", "Man #2 runs.", "R2-D2's lamp.", "_KIT", "Οδυσσευς runs.", "O'Hara.", "Marie-Ève's cup.", "Jo_Émi Roy waits."];
  const script: Script = { titlePage: [], paragraphs: [
    ...names.flatMap((cue, i) => [line(`c${i}`, "character", cue), line(`d${i}`, "dialogue", "Hi.")]),
    ...lines.map((text, i): Paragraph => ({ ...line(`h${i}`, "sceneHeading", "INT. ROOM - DAY"), sceneId: `h${i}` })).flatMap((heading, i) => [heading, line(`a${i}`, "action", lines[i]!)]),
  ] };
  const found = Object.fromEntries(characterPresence(script).map((row) => [row.name, row.scenes.map((scene) => scene.sceneId)]));
  for (const cue of names) assert.deepEqual(found[cue] ?? [], lines.flatMap((text, i) => findMentions(text, cue).length ? [`h${i}`] : []), cue);
});

test("a mention inside a longer word is passed over, and the search goes on after it", () => {
  const at = (text: string, name: string) => findMentions(text, name).map((mention) => mention.from);
  assert.deepEqual(at("xANA ANA ANA", "ANA ANA"), [5]);
  assert.deepEqual(at("\u{10400}\u{10400} \u{10400}", "\u{10400}"), [5]);
  assert.deepEqual(at("JO\u0345 JO", "JO"), [4]);
});
