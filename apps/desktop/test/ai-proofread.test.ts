import assert from "node:assert/strict";
import { test } from "node:test";

import { type ElementType, type FindingKind, type Paragraph } from "@screenplay/engine";

import { AI_CHECK_SYSTEM, AI_TYPO_SYSTEM, chunkParagraphs, characterNames, checkPrompt, isReadable, parseAiFindings, sceneParagraphs } from "../src/renderer/features/proofread/aicheck.ts";
import { SpellCache, computeFindings, formatFindings, spellingFindings } from "../src/renderer/features/proofread/check.ts";

let n = 0;
const p = (type: ElementType, text: string): Paragraph => ({ id: `q${++n}`, type, runs: text ? [{ text }] : [] });

const DICTIONARY = new Set(["the", "dog", "met", "and", "went", "home", "nods", "she", "said", "walks", "door", "quiet", "room", "hello", "morning"]);
const checker = () => {
  const asked: string[] = [];
  return {
    asked,
    isMisspelled: (word: string) => (asked.push(word), !DICTIONARY.has(word.toLowerCase())),
    suggestions: (word: string) => (word.toLowerCase() === "teh" ? ["the", "tech"] : word.toLowerCase() === "dgo" ? ["dog"] : []),
  };
};
const ALL: ReadonlySet<FindingKind> = new Set(["name", "structure", "punctuation", "spacing", "repeat", "capital", "spelling"]);

test("a delivery check keeps off-page cues as context, leaves spelling alone and respects stage play headings", () => {
  const dialogue = p("dialogue", "Teh dog went home."), cue = p("character", "KIT");
  const script = { titlePage: [], paragraphs: [p("sceneHeading", "SCENE ONE"), p("character", "JO"), dialogue, cue] };
  assert.deepEqual(formatFindings(script, new Set([dialogue.id])), []);
  assert.deepEqual(formatFindings({ ...script, template: "stage" }).map(f => f.paragraphId), [cue.id]);
  assert.deepEqual(formatFindings(script).map(f => f.rule), ["structure.heading-prefix", "structure.heading-time", "structure.cue-without-dialogue"]);
});

test("spelling findings: suggestions with the writer's capitals, one finding per misspelling", () => {
  const spell = new SpellCache(checker());
  const paragraphs = [p("action", "Teh dog went home and teh dog met dgo.")];
  const found = spellingFindings(paragraphs, spell, new Set());
  assert.deepEqual(found.map((f) => [f.message, f.replacement]), [['"Teh" may be misspelled.', "The"], ['"teh" may be misspelled.', "the"], ['"dgo" may be misspelled.', "dog"]]);
  assert.deepEqual(found[0]!.alternatives, ["The", "Tech"]);
  assert.equal(paragraphs[0]!.runs[0]!.text.slice(found[0]!.from, found[0]!.to), "Teh");
  assert.equal(new Set(found.map((f) => f.id)).size, 3);
});

test("names, locations, learned words and capitals are not spell checked", () => {
  const asked = checker();
  const spell = new SpellCache(asked);
  const paragraphs = [
    p("sceneHeading", "INT. ZANZIBAR BAR - NIGHT"),
    p("action", "Zanzibar is quiet. Odalys walks in. Zorp nods. A WHOOSH."),
    p("character", "ODALYS"), p("dialogue", "Hello zorp."),
  ];
  const found = spellingFindings(paragraphs, spell, new Set(["zorp"]));
  assert.deepEqual(found.map((f) => f.message), []);
  assert.ok(!asked.asked.includes("Zanzibar"));
  assert.ok(!asked.asked.includes("Odalys"));
  assert.ok(!asked.asked.includes("zorp"));
});

test("the checker is asked about each word once", () => {
  const asked = checker();
  const spell = new SpellCache(asked);
  const paragraphs = Array.from({ length: 20 }, () => p("action", "The dog went home."));
  spellingFindings(paragraphs, spell, new Set());
  spellingFindings(paragraphs, spell, new Set());
  assert.equal(asked.asked.length, new Set(asked.asked).size);
  // A learned word is asked about again, with its capitals and possessive. The rest is remembered.
  const names = [p("action", "Zorp eats zorp's zorps.")];
  spellingFindings(names, spell, new Set());
  const before = asked.asked.length;
  spell.forget("Zorp");
  spellingFindings([...paragraphs, ...names], spell, new Set());
  assert.deepEqual(asked.asked.slice(before).sort(), ["Zorp", "zorp's"]);
});

test("a slow macOS answer ends the spelling batch, even inside a paragraph", (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const words = Array.from({ length: 40 }, (_, i) => `zorp${String.fromCharCode(97 + i % 26)}${i < 26 ? "x" : "y"}`);
  const spell = new SpellCache({ isMisspelled: () => { clock += 6; return true; }, suggestions: () => { clock += 6; return ["zap"]; } });
  const paragraphs = [p("action", words.join(" ")), p("action", "zorpax again.")];
  const batches = [];
  let started = clock, longest = 0;
  for (const batch of spell.batches(paragraphs, new Set(), new Set())) {
    longest = Math.max(longest, clock - started);
    batches.push(batch);
    started = clock;
  }
  assert.ok(longest <= 12, `${longest} ms`);
  assert.ok(batches.length >= 40);
  assert.deepEqual(batches.flat(), spellingFindings(paragraphs, spell, new Set(), new Set()));
});

test("spelling batches follow vocabulary changes, interrupted passes and the system dictionary", (t) => {
  t.mock.method(performance, "now", () => 0);
  const paragraphs = Array.from({ length: 4096 }, () => p("action", "zorp and quark."));
  let learned = false;
  const spell = new SpellCache({ isMisspelled: word => !learned && word !== "and", suggestions: () => [] });
  const run = (name: string) => spell.batches(paragraphs, new Set(), new Set([name]));
  const partial = run("quark");
  const first = partial.next();
  assert.equal(first.done, false);
  assert.equal(first.value.length, 2048);
  const next = [...run("zorp")].flat();
  assert.equal(next.length, 4096);
  assert.ok(next.every(f => f.message.includes("quark")));
  // Finishing work that was already in progress must not replace the current cache.
  assert.equal([...partial].flat().length, 2048);
  assert.deepEqual([...run("zorp")].flat(), next);
  learned = true;
  spell.forget("quark");
  assert.deepEqual([...run("zorp")].flat(), []);
});

test("computeFindings merges engine and spelling findings in script order and honours the kinds", () => {
  const spell = new SpellCache(checker());
  const paragraphs = [p("sceneHeading", "INT. ROOM - DAY"), p("action", "She went  home teh door."), p("dialogue", "Hello.")];
  const found = computeFindings(paragraphs, { kinds: ALL, spell, learned: new Set() });
  assert.deepEqual(found.map((f) => f.kind), ["spacing", "spelling", "structure"]);
  assert.deepEqual(computeFindings(paragraphs, { kinds: new Set(["spelling"]), spell, learned: new Set() }).map((f) => f.kind), ["spelling"]);
  assert.deepEqual(computeFindings(paragraphs, { kinds: new Set(), spell, learned: new Set() }), []);
  assert.deepEqual(computeFindings(paragraphs, { kinds: ALL, spell, learned: new Set() }).map((f) => f.id), found.map((f) => f.id));
});

const SCRIPT = [
  p("sceneHeading", "INT. ROOM - DAY"), p("action", "MAYA walks in."), p("character", "MAYA"), p("dialogue", "Morning, Ray."),
  p("sceneHeading", "EXT. YARD - DAY"), p("action", "A dog barks."),
  p("sceneHeading", "INT. HALL - NIGHT"), p("note", "to fix"), p("action", "Quiet."),
];

test("chunks end at scene boundaries and skip non-printing paragraphs", () => {
  const whole = chunkParagraphs(SCRIPT, 100_000);
  assert.equal(whole.length, 1);
  assert.ok(!whole[0]!.text.includes("to fix"));
  assert.match(whole[0]!.text, /^P1 \[sceneHeading\] INT\. ROOM - DAY\nP2 \[action\] MAYA walks in\./);
  const split = chunkParagraphs(SCRIPT, 200);
  assert.ok(split.length >= 2);
  for (const chunk of split) assert.equal(chunk.lines[0]!.paragraph.type, "sceneHeading");
  assert.equal(split.flatMap((c) => c.lines).length, 8);
  assert.equal(chunkParagraphs([], 1000).length, 0);
});

test("a scene too long for one chunk is split between paragraphs", () => {
  const long = [p("sceneHeading", "INT. A - DAY"), ...Array.from({ length: 10 }, (_, i) => p("action", `Line number ${i} of a very long scene.`))];
  const chunks = chunkParagraphs(long, 150);
  assert.ok(chunks.length > 2);
  assert.equal(chunks.flatMap((c) => c.lines).length, 11);
});

test("the scene around a paragraph", () => {
  assert.deepEqual(sceneParagraphs(SCRIPT, SCRIPT[3]!.id).map((x) => x.id), SCRIPT.slice(0, 4).map((x) => x.id));
  assert.deepEqual(sceneParagraphs(SCRIPT, SCRIPT[5]!.id).map((x) => x.id), SCRIPT.slice(4, 6).map((x) => x.id));
  assert.equal(sceneParagraphs(SCRIPT, null)[0]!.id, SCRIPT[0]!.id);
  assert.deepEqual(characterNames(SCRIPT), ["MAYA"]);
  assert.match(checkPrompt(chunkParagraphs(SCRIPT, 1e6)[0]!, ["MAYA"]), /Character names used in this script: MAYA\./);
  assert.match(AI_CHECK_SYSTEM, /Do not comment on story/);
});

test("AI findings keep only quotes found verbatim, anchored to the right paragraph", () => {
  const [chunk] = chunkParagraphs(SCRIPT, 1e6);
  const answer = JSON.stringify({ findings: [
    { paragraph: 4, quote: "Morning, Ray.", kind: "typo", message: "Ray is spelled Rae elsewhere.", replacement: "Morning, Rae." },
    { paragraph: 2, quote: "MAYA walks in.", kind: "continuity", message: "Maya was already inside.", replacement: "ignored for continuity" },
    { paragraph: 2, quote: "Maya walks in", kind: "typo", message: "wrong case, not verbatim" },
    { paragraph: 1, quote: "A dog barks.", kind: "typo", message: "Wrong paragraph number but the quote exists." },
    { quote: "invented words", message: "not in the script" },
    { paragraph: 2, quote: "", message: "empty quote" },
    { paragraph: 2, quote: "MAYA", message: "" },
  ] });
  const found = parseAiFindings(answer, chunk!);
  assert.equal(found.length, 3);
  const [typo, continuity, moved] = found;
  assert.equal(typo!.kind, "ai");
  assert.equal(typo!.rule, "ai.typo");
  assert.equal(typo!.replacement, "Morning, Rae.");
  assert.equal(typo!.paragraphId, SCRIPT[3]!.id);
  assert.deepEqual([typo!.from, typo!.to], [0, 13]);
  assert.equal(continuity!.rule, "ai.continuity");
  assert.equal(continuity!.replacement, undefined);
  assert.equal(moved!.paragraphId, SCRIPT[5]!.id);
});

test("a local model's check keeps only typos with a fix beyond capital letters", () => {
  const [chunk] = chunkParagraphs(SCRIPT, 1e6);
  const answer = JSON.stringify({ findings: [
    { paragraph: 4, quote: "Morning, Ray.", kind: "typo", message: "Ray is spelled Rae elsewhere.", replacement: "Morning, Rae." },
    { paragraph: 2, quote: "MAYA walks in.", kind: "continuity", message: "Maya was already inside." },
    { paragraph: 2, quote: "MAYA", kind: "typo", message: "Name in capitals.", replacement: "Maya" },
    { paragraph: 6, quote: "A dog barks.", kind: "typo", message: "No fix given." },
  ] });
  assert.equal(parseAiFindings(answer, chunk!).length, 4);
  const local = parseAiFindings(answer, chunk!, { typosOnly: true });
  assert.deepEqual(local.map((finding) => finding.replacement), ["Morning, Rae."]);
  assert.match(AI_TYPO_SYSTEM, /typing mistakes only/);
  assert.doesNotMatch(AI_TYPO_SYSTEM, /continuity slips/);
});

test("a typo fix narrows to the word it corrects and never replaces a line with something unlike it", () => {
  const paragraphs = [p("action", "Dana kneels at the enigne, then reads glasses on a cord.")];
  const [chunk] = chunkParagraphs(paragraphs, 1e6);
  const answer = JSON.stringify({ findings: [
    { paragraph: 1, quote: "Dana kneels at the enigne, then reads glasses on a cord.", kind: "typo", message: "enigne is misspelled", replacement: "engine" },
    { paragraph: 1, quote: "glasses on a cord", kind: "typo", message: "Glasses aren't worn on a cord.", replacement: "glasses on his nose" },
    { paragraph: 1, quote: "Dana", kind: "typo", message: "Space.", replacement: "Dana " },
  ] });
  const [engine, glasses, space] = parseAiFindings(answer, chunk!);
  assert.deepEqual([engine!.from, engine!.to, engine!.replacement], [19, 25, "engine"]);
  assert.equal(glasses!.replacement, undefined);
  assert.equal(space!.replacement, "Dana ");
  assert.deepEqual(parseAiFindings(answer, chunk!, { typosOnly: true }).map((finding) => finding.replacement), ["engine"]);
});

test("a narrowed typo fix lands on the one word it fits, or offers no fix", () => {
  const one = (text: string, quote: string, replacement: string, kind = "typo", typosOnly = false) => {
    const [chunk] = chunkParagraphs([p("action", text)], 1e6);
    return parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind, message: "Check spelling", replacement }] }), chunk!, { typosOnly });
  };
  // The intended word, not an earlier word that starts with it.
  const [late] = one("The enigneXYZ rattles beside the enigne.", "The enigneXYZ rattles beside the enigne.", "engine");
  assert.deepEqual([late!.from, late!.to, late!.replacement], [33, 39, "engine"]);
  // Two words fit (a correct "engines" and the typo): no fix rather than the wrong one.
  assert.equal(one("The engines rattle beside the enigne.", "The engines rattle beside the enigne.", "engine")[0]!.replacement, undefined);
  // A short phrase doesn't collapse into one word.
  const [wan] = one("I wan.", "I wan", "want");
  assert.deepEqual([wan!.from, wan!.to, wan!.replacement], [2, 5, "want"]);
  // A repeated word keeps its fix; a fix with stray spaces still narrows, and a fix already in the quote gives none.
  const [twice] = one("She grabs the the keys.", "the the", "the");
  assert.deepEqual([twice!.from, twice!.to, twice!.replacement], [10, 17, "the"]);
  assert.equal(one("I go now.", "I go", "go ")[0]!.replacement, undefined);
  assert.equal(one("No. No.", "No. No.", "No")[0]!.replacement, undefined);
  const [coffee] = one("She wants cofee.", "wants cofee.", "coffee.");
  assert.deepEqual([coffee!.from, coffee!.to, coffee!.replacement], [10, 15, "coffee"]);
  const [inside] = one("She waits in side.", "in side", "inside");
  assert.deepEqual([inside!.from, inside!.to, inside!.replacement], [10, 17, "inside"]);
  assert.equal(one("Go go now.", "Go go", "Go ")[0]!.replacement, "Go");
  const [sar] = one("The sar passed the car.", "The sar passed the car.", "car");
  assert.deepEqual([sar!.from, sar!.to, sar!.replacement], [4, 7, "car"]);
  const [teh] = one("Hand me teh wrench.", "Hand me teh", " the ");
  assert.deepEqual([teh!.from, teh!.to, teh!.replacement], [8, 11, "the"]);
  // The local check keeps typos only.
  assert.equal(one("The enigne.", "enigne", "engine", "style", true).length, 0);
  assert.equal(one("The enigne.", "enigne", "engine", "typo", true).length, 1);
  // Two quotes narrowed to the same word stay two findings, each in its own sentence.
  const [chunk] = chunkParagraphs([p("action", "The enigne rattles. The enigne stalls.")], 1e6);
  const both = parseAiFindings(JSON.stringify({ findings: [
    { paragraph: 1, quote: "The enigne rattles.", kind: "typo", message: "Check spelling", replacement: "engine" },
    { paragraph: 1, quote: "The enigne stalls.", kind: "typo", message: "Check spelling", replacement: "engine" },
  ] }), chunk!);
  assert.deepEqual(both.map((finding) => finding.from), [4, 24]);
});

test("AI answers wrapped in prose or code fences still parse; junk gives nothing; IDs are stable", () => {
  const [chunk] = chunkParagraphs(SCRIPT, 1e6);
  const body = { findings: [{ paragraph: 6, quote: "A dog barks.", kind: "typo", message: "Check." }] };
  assert.equal(parseAiFindings("```json\n" + JSON.stringify(body) + "\n```", chunk!).length, 1);
  assert.equal(parseAiFindings("Here you go: " + JSON.stringify(body) + " Done.", chunk!).length, 1);
  assert.equal(parseAiFindings(JSON.stringify(body.findings), chunk!).length, 1);
  assert.deepEqual(parseAiFindings("I found nothing wrong.", chunk!), []);
  assert.deepEqual(parseAiFindings('{"findings":[]}', chunk!), []);
  assert.equal(parseAiFindings(JSON.stringify(body), chunk!)[0]!.id, parseAiFindings(JSON.stringify(body), chunk!)[0]!.id);
});

test("a known typing slip is flagged even when the system checker accepts it, and Learn silences it", () => {
  const lenient = new SpellCache({ isMisspelled: () => false, suggestions: () => ["tech", ""] });
  const paragraphs = [p("action", "Teh dog went home, alot.")];
  const found = spellingFindings(paragraphs, lenient, new Set());
  assert.deepEqual(found.map((f) => f.replacement), ["The", "a lot"]);
  assert.deepEqual(found[0]!.alternatives, ["The", "Tech"]);
  assert.deepEqual(spellingFindings(paragraphs, lenient, new Set(["teh", "alot"])), []);
});

test("an answer with no JSON is unreadable, an empty list is not", () => {
  assert.equal(isReadable("I found nothing wrong."), false);
  assert.equal(isReadable('{"findings":[{"paragraph":1,"quote":"x"'), false);
  assert.equal(isReadable('{"findings":[]}'), true);
  assert.equal(isReadable("```json\n[]\n```"), true);
});
