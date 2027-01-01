// The grammar rules, on lines the Mac's checker and tagger read once (fixtures/grammar.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { type ElementType, type GrammarReading, type Paragraph, grammarFindings, grammarText, hasGrammar } from "../src/index.ts";

interface Line { type: ElementType; text: string; bad?: string; fix?: string; reading: GrammarReading }
const LINES: Line[] = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/grammar.json"), "utf8"));
const NAMES = new Set(["mike", "ray", "june", "lena", "marcus"]);
const paragraph = ({ type, text }: Pick<Line, "type" | "text">, id = "p"): Paragraph => ({ id, type, runs: [{ text }] });
const found = (line: Line) => grammarFindings(paragraph(line), line.reading, NAMES).map(({ from, to, replacement }) => [line.text.slice(from, to), replacement]);

for (const line of LINES.filter((line) => line.bad)) test(`grammar: ${line.text}`, () => {
  assert.ok(found(line).some(([bad, fix]) => bad === line.bad && fix === line.fix), JSON.stringify(found(line)));
});

test("slang, fragments, other languages and correct lines are left alone", () => {
  for (const line of LINES.filter((line) => !line.bad)) assert.deepEqual(found(line), [], line.text);
});

test("dialogue keeps only what an audience can't hear; the same words in action are flagged", () => {
  const spoken = LINES.find((line) => line.text.startsWith("We was robbed"))!;
  assert.deepEqual(found(spoken), []);
  assert.ok(found({ ...spoken, type: "action" }).some(([bad]) => bad === "was"));
});

test("a finding keeps its ID while the line is unchanged, and the same slip twice gets two", () => {
  const line = LINES.find((line) => line.text.startsWith("Two detectives"))!;
  const ids = () => grammarFindings(paragraph(line, "a"), line.reading).map((finding) => finding.id);
  assert.deepEqual(ids(), ids());
  assert.notDeepEqual(ids(), grammarFindings(paragraph(line, "b"), line.reading).map((finding) => finding.id));
  const twice: GrammarReading = { issues: [{ from: 0, to: 4, fixes: ["You're"] }, { from: 9, to: 13, fixes: ["You're"] }], words: [] };
  const both = grammarFindings(paragraph({ type: "dialogue", text: "Your up. Your late." }), twice);
  assert.equal(new Set(both.map((finding) => finding.id)).size, 2);
  assert.ok(both.every((finding) => finding.kind === "grammar"));
});

test("a private note is never marked, and a fix keeps the line break inside it", () => {
  const noted: Paragraph = { id: "n", type: "action", runs: [{ text: "She waits. " }, { text: "dont cut this", note: true }] };
  assert.ok(!/dont/.test(grammarText(noted)));
  assert.equal(grammarText(noted).length, 24);
  const word = (text: string, from: number, tag: string, lemma = text.toLowerCase()): GrammarReading["words"][number] => [from, from + text.length, tag, lemma];
  const broken = "She stands in\nfront the car.";
  const reading: GrammarReading = { issues: [], words: [word("She", 0, "Pronoun"), word("stands", 4, "Verb", "stand"), word("in", 11, "Preposition"), word("front", 14, "Noun"), word("the", 20, "Determiner"), word("car", 24, "Noun")] };
  const fixes = grammarFindings(paragraph({ type: "action", text: broken }), reading);
  assert.deepEqual(fixes.map(({ from, to, replacement }) => broken.slice(0, from) + replacement + broken.slice(to)), ["She stands in\nfront of the car."]);
  const across: GrammarReading = { issues: [{ from: 11, to: 19, fixes: ["in front of"] }], words: [] };
  assert.deepEqual(grammarFindings(paragraph({ type: "action", text: broken }), across), []);
});

test("an ignored slip stays ignored when the same slip before it is fixed", () => {
  const ids = (text: string, ...at: number[]) => grammarFindings(paragraph({ type: "action", text }), { issues: at.map((from) => ({ from, to: from + 3, fixes: ["It's"] })), words: [] }).map(({ id }) => id);
  assert.equal(ids("It's late. Its over.", 11)[0], ids("Its late. Its over.", 0, 10)[1]);
});

test("him and Maya stand: caught though the Mac calls the verb a noun; a fragment is not", () => {
  const fixes = (text: string, tags: string[]) => {
    let at = 0;
    const words = text.match(/[A-Za-z]+/g)!.map((word, i): GrammarReading["words"][number] => { const from = text.indexOf(word, at); at = from + word.length; return [from, at, tags[i]!, word.toLowerCase()]; });
    return grammarFindings(paragraph({ type: "action", text }), { issues: [], words }, NAMES).map(({ replacement }) => replacement);
  };
  assert.deepEqual(fixes("Him and June stand at the pier.", ["Pronoun", "Conjunction", "Noun", "Noun", "Preposition", "Determiner", "Noun"]), ["He"]);
  assert.deepEqual(fixes("Him and June side by side.", ["Pronoun", "Conjunction", "Noun", "Noun", "Preposition", "Noun"]), []);
});

test("only text a writer composes is checked", () => {
  assert.deepEqual((["action", "dialogue", "parenthetical", "sceneHeading", "character", "transition"] as const).map((type) => hasGrammar(paragraph({ type, text: "x" }))), [true, true, true, false, false, false]);
});

test("words that JavaScript objects already know are only words, and im Wald is German", () => {
  const read = (text: string) => {
    let at = 0;
    const words = text.match(/[\p{L}]+|[.]/gu)!.map((word): GrammarReading["words"][number] => { const from = text.indexOf(word, at); at = from + word.length; return [from, at, /[.]/.test(word) ? "SentenceTerminator" : "Noun", word.toLowerCase()]; });
    return grammarFindings(paragraph({ type: "action", text }), { issues: [], words }, NAMES).map(({ replacement }) => replacement);
  };
  assert.deepEqual(read("Constructor walks in."), []);
  assert.deepEqual(read("The constructor waits. A valueOf toString."), []);
  assert.deepEqual(read("Im Wald."), []);
  assert.deepEqual(read("Im here."), ["I'm"]);
});
