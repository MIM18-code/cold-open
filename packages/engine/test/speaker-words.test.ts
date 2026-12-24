import assert from "node:assert/strict";
import { test } from "node:test";

import { type Paragraph, speakerTerms, termRanges } from "../src/index.ts";

let next = 0;
const p = (type: Paragraph["type"], text: string): Paragraph => ({ id: `p${next++}`, type, runs: [{ text }] });
const says = (name: string, ...lines: string[]) => lines.flatMap((line) => [p("character", name), p("dialogue", line)]);
const texts = (list: { text: string; count: number }[]) => list.map(({ text, count }) => `${text} ${count}`);
const at = (text: string, words: string) => termRanges(text, words.split(" ")).map(({ from, to }) => text.slice(from, to));

test("lists the words one speaker uses more than the others, and not the ones everyone uses", () => {
  const script = [
    ...says("MAE", "The boat, buddy.", "Look, buddy, the boat is gone.", "Buddy. Where is the boat?"),
    ...says("OTTO", "The boat sank.", "That boat was mine.", "A boat like that. Buy a boat."),
  ];
  assert.deepEqual(texts(speakerTerms(script, "MAE").words), ["buddy 3"]);
  assert.deepEqual(texts(speakerTerms(script, "OTTO").words), []);
});

test("compares rates, so a talkative cast doesn't hide a quiet character's word", () => {
  const script = [
    ...says("MAE", "Fine.", "Fine, fine."),
    ...Array.from({ length: 40 }, () => says("OTTO", "Nobody told me about the harbor lights going dark tonight.")).flat(),
    ...says("OTTO", "Fine.", "Fine.", "Fine.", "Fine."),
  ];
  assert.deepEqual(texts(speakerTerms(script, "MAE").words), ["fine 3"]);
});

test("function words and their contractions stay out, curly or straight", () => {
  const lines = ["I'm with you, and it’s the one.", "I’m with you, and it's the one.", "I'm with you and it's the one."];
  assert.deepEqual(speakerTerms(says("MAE", ...lines), "MAE"), { words: [], phrases: [] });
});

test("a repeated phrase is listed once at its full length", () => {
  const script = [
    ...says("MAE", "Here's the thing, Otto.", "Well, here’s the thing.", "You know what I mean? You know what I mean."),
    ...says("OTTO", "What do you mean?"),
  ];
  const { phrases, words } = speakerTerms(script, "MAE");
  assert.deepEqual(texts(phrases).sort(), ["You know what I mean 2", "here’s the thing 2"]);
  assert.deepEqual(words, []);
});

test("phrases never cross a sentence end or stop on a dangling word", () => {
  const script = says("MAE", "Stop. Running to the river.", "Stop. Running to the hill.");
  assert.deepEqual(texts(speakerTerms(script, "MAE").phrases), []);
});

test("counts what is said: every dialogue block of a speech and lyrics, but no parenthetical or inline note", () => {
  const script: Paragraph[] = [
    p("character", "MAE (V.O.)"), p("parenthetical", "(harbor)"), p("dialogue", "Harbor."), p("parenthetical", "(harbor)"), p("lyrics", "Harbor lights"),
    p("character", "Mae (CONT'D)"), { ...p("dialogue", ""), runs: [{ text: "The harbor" }, { text: " harbor harbor", note: true }] },
    p("action", "The harbor."),
  ];
  assert.deepEqual(texts(speakerTerms(script, "MAE").words), ["harbor 3"]);
});

test("keeps a name's capital and drops one that only starts a sentence", () => {
  const { words } = speakerTerms(says("MAE", "Listen to Otto.", "Otto, listen.", "Otto. Listen."), "MAE");
  assert.deepEqual(texts(words).sort(), ["Otto 3", "listen 3"]);
  const { phrases } = speakerTerms(says("MAE", "River Rats, go.", "River Rats.", "We want all night parties. All night parties."), "MAE");
  assert.deepEqual(texts(phrases), ["all night parties 2", "River Rats 2"]);
});

test("finds a term again exactly where it was counted", () => {
  assert.deepEqual(at("Here’s the thing. Here's the THING, here's the. Thing", "here's the thing"), ["Here’s the thing", "Here's the THING"]);
  assert.deepEqual(at("No, no, no. Nothing.", "no no"), ["No, no"]);
  assert.deepEqual(at("‘Right’ is right-handed", "right"), ["Right"]);
  const lines = ["No no no.", "No no."];
  const { phrases } = speakerTerms(says("MAE", ...lines), "MAE");
  assert.deepEqual(texts(phrases), ["No no 2"]);
  assert.equal(lines.flatMap((line) => at(line, "no no")).length, 2);
});

test("handles an unknown name, an empty script and someone who speaks alone", () => {
  assert.deepEqual(speakerTerms([], "MAE"), { words: [], phrases: [] });
  assert.deepEqual(speakerTerms(says("OTTO", "Boat boat boat."), "MAE"), { words: [], phrases: [] });
  assert.deepEqual(texts(speakerTerms(says("OTTO", "Boat, boat, boat."), "OTTO").words), ["boat 3"]);
});
