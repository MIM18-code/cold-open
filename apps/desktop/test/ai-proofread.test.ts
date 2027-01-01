import assert from "node:assert/strict";
import { test } from "node:test";

import { type ElementType, type FindingKind, type Paragraph } from "@screenplay/engine";

import { AI_CHECK_SYSTEM, chunkParagraphs, characterNames, checkPrompt, isReadable, parseAiFindings, sceneParagraphs } from "../src/renderer/features/proofread/aicheck.ts";
import { LOCAL_CHECK_SYSTEM, answeredLines, localBatches, localPrompt, parseLocalCheck } from "../src/renderer/features/proofread/localcheck.ts";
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

const local = (type: Paragraph["type"], text: string, answer: string) => {
  const lines = [{ n: 1, paragraph: p(type, text), text }];
  return parseLocalCheck(`1 [${type}] ${answer}`, lines).map((finding) => [text.slice(finding.from, finding.to), finding.replacement]);
};

test("a local model's rewritten line becomes a fix for each word it corrected", () => {
  for (const [text, answer, ...fixes] of [
    ["Half the lights in the hallway flickers.", "Half the lights in the hallway flicker.", ["flickers", "flicker"]],
    ["Him and Maya has the key.", "He and Maya have the key.", ["Him", "He"], ["has", "have"]],
    ["She has already went home.", "She has already gone home.", ["went", "gone"]],
    ["He seen the truck.", "He saw the truck.", ["seen", "saw"]],
    ["Nora slams on the break.", "Nora slams on the brake.", ["break", "brake"]],
    ["The bartender' jar is full.", "The bartender's jar is full.", ["bartender'", "bartender's"]],
    ["Ruth sets the envelope on table.", "Ruth sets the envelope on the table.", ["on", "on the"]],
    ["He steps into into the street.", "He steps into the street.", ["into into", "into"]],
    ["A letter form home.", "A letter from home.", ["form", "from"]],
    ["He waits in side.", "He waits inside.", ["in side", "inside"]],
    ["Smoke’s thick. They is gone.", "Smoke's thick. They are gone.", ["is", "are"]],
  ] as [string, string, ...string[][]][]) assert.deepEqual(local("action", text, answer), fixes, text);
});

test("a local model's spelling fix counts when the Mac's dictionary agrees", () => {
  const line = (text: string, answer: string) => parseLocalCheck(`1 ${answer}`, [{ n: 1, paragraph: p("dialogue", text), text }], (word) => ["definately", "tellin'", "babcia"].includes(word.toLowerCase())).map(({ rule, replacement }) => [rule, replacement]);
  assert.deepEqual(line("It was definately him.", "It was definitely him."), [["ai.typo", "definitely"]]);
  assert.deepEqual(line("Babcia is tellin' me.", "Babka is telling me."), []);
});

test("a local model's restyling is dropped: capitals, synonyms, contractions, added phrases and whole rewrites", () => {
  for (const [text, answer] of [
    ["A row of HIRED CLAPPERS applauds.", "A row of hired clappers applauds."], ["He pushes his glasses up his snout.", "He pushes his glasses up his nose."],
    ["He takes it on the shoulder.", "He takes it on his shoulder."], ["He is late.", "He's late."], ["Past the gate.", "He runs past the gate."],
    ["The sticker reads I BRAKE FOR NO ONE.", "The sticker reads I BREAK FOR NO ONE."], ["The coat is yours.", "The coat is your's."],
    ["She passes out.", "She passed out."], ["I was tired.", "I am tired."], ["He walks in and sat down.", "He walked in and sat down."], ["They had it.", "They have it."], ["She has already gone.", "She has already went."], ["She has, after all, already gone.", "She has, after all, already went."], ["She had a key and went home.", "She had a key and gone home."],
    ["Rain. A dog barks at nothing.", "It is raining while an old dog is barking at nobody."],
  ] as const) assert.deepEqual(local("action", text, answer), [], text);
});

test("in dialogue a local model only fixes what an audience can't hear", () => {
  for (const [text, answer] of [["We was robbed, man.", "We were robbed, man."], ["He don't get tired.", "He doesn't get tired."], ["I been tellin' you that.", "I've been telling you that."], ["Your English is scared.", "Your English is scary."]] as const)
    assert.deepEqual(local("dialogue", text, answer), [], text);
  assert.deepEqual(local("dialogue", "Their late. Lets go.", "They're late. Let's go."), [["Their", "They're"], ["Lets", "Let's"]]);
});

test("a quote that fits two places in the line is shown with no fix to accept", () => {
  const check = (text: string, quote: string, replacement: string) => parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind: "typo", message: "wrong word", replacement }] }), { lines: [{ n: 1, paragraph: p("action", text), text }], text: "" }).map((finding) => [finding.from, finding.replacement]);
  assert.deepEqual(check("She takes the form form the drawer.", "form", "from"), [[14, undefined]]);
  assert.deepEqual(check("A reform letter form home.", "form", "from"), [[16, "from"]]);
});

test("an AI fix never takes out a line break or an inline note", () => {
  const text = "He waits in\nside.", seen = "He waits in side.";
  assert.deepEqual(parseLocalCheck("1 He waits inside.", [{ n: 1, paragraph: p("action", text), text: seen }]), []);
});

test("a local model gets a few lines at a time, and a line it skips or an answer with none is not a finding", () => {
  const script = [p("sceneHeading", "INT. BAR - DAY"), ...Array.from({ length: 6 }, (_, i) => p("action", `Glass number ${i} break.`)), p("character", "MAYA"), p("dialogue", "No.")];
  const batches = localBatches(chunkParagraphs(script, 1e6), 4);
  assert.deepEqual(batches.map((lines) => lines.length), [4, 2]);
  assert.match(localPrompt(batches[0]!), /^1 \[action\] Glass number 0 break\.\n2 \[action\]/);
  const found = parseLocalCheck("2. Glass number 1 breaks.\n9 Nothing.", batches[0]!);
  assert.deepEqual(found.map(({ paragraphId, replacement, kind, rule }) => [paragraphId, replacement, kind, rule]), [[script[2]!.id, "breaks", "ai", "ai.grammar"]]);
  const covered = (raw: string) => answeredLines(raw, batches[0]!).map((line) => batches[0]!.indexOf(line) + 1);
  assert.deepEqual(covered("I can't help with that."), []);
  assert.deepEqual(covered("1 Glass number 0 break.\n3 Glass number 2 break."), [1, 3]);
  // Cut off in the middle of its second line.
  assert.deepEqual(covered("1 Glass number 0 breaks.\n2 Glass"), [1]);
  const one = (text: string, raw: string) => answeredLines(raw, [{ n: 1, paragraph: p("action", text), text }]).length;
  assert.equal(one("She walk home today.", "1 She"), 0);
  assert.equal(one("She walk home today.", "1 [action]"), 0);
  assert.equal(one("She walk home today", "1 She walk home toda"), 0);
  assert.equal(one("She walk home today.", "1 She walk home toda"), 0);
  assert.equal(one("Him have.", "1 He has."), 1);
  assert.equal(one("She walks home. He run.", "1 She walks home."), 0);
  assert.equal(one("He runs runs.", "1 He runs."), 1);
  assert.equal(one("Him have", "1 He has"), 1);
  assert.deepEqual(covered("1 [action]\n2 She walks home."), [2]);
  assert.equal(one("He he runs.", "1 He runs."), 1);
  assert.doesNotMatch(LOCAL_CHECK_SYSTEM, /continuity/);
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
});

test("a narrowed typo fix lands on the one word it fits, or offers no fix", () => {
  const one = (text: string, quote: string, replacement: string, kind = "typo") => {
    const [chunk] = chunkParagraphs([p("action", text)], 1e6);
    return parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind, message: "Check spelling", replacement }] }), chunk!);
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
  // Two quotes narrowed to the same word stay two findings, each in its own sentence.
  const [chunk] = chunkParagraphs([p("action", "The enigne rattles. The enigne stalls.")], 1e6);
  const both = parseAiFindings(JSON.stringify({ findings: [
    { paragraph: 1, quote: "The enigne rattles.", kind: "typo", message: "Check spelling", replacement: "engine" },
    { paragraph: 1, quote: "The enigne stalls.", kind: "typo", message: "Check spelling", replacement: "engine" },
  ] }), chunk!);
  assert.deepEqual(both.map((finding) => finding.from), [4, 24]);
});

test("a grammar finding keeps its own rule and a fix of a word or two, and never a rewrite", () => {
  const one = (text: string, quote: string, replacement: string, kind = "grammar") => {
    const [chunk] = chunkParagraphs([p("dialogue", text)], 1e6);
    return parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind, message: "Wrong word", replacement }] }), chunk!)[0];
  };
  const their = one("Their going home.", "Their going", "They're going");
  assert.deepEqual([their!.kind, their!.rule, their!.from, their!.to, their!.replacement], ["ai", "ai.grammar", 0, 11, "They're going"]);
  assert.equal(one("I should of called.", "should of", "should have")!.replacement, "should have");
  assert.equal(one("Him and Ray goes in.", "Him and Ray goes", "He and Ray go")!.replacement, "He and Ray go");
  // A rewrite keeps the message and offers nothing to accept.
  assert.equal(one("We was robbed blind.", "We was robbed", "Somebody stole everything we own")!.replacement, undefined);
  // The same size of change is too much for a typo.
  assert.equal(one("I should of called.", "should of", "should have", "typo")!.replacement, undefined);
  // A repeated word goes, however long the quote around it.
  assert.equal(one("Past the the counter.", "the the counter", "the counter", "typo")!.replacement, "the counter");
  assert.match(AI_CHECK_SYSTEM, /their for they're/);
  assert.match(AI_CHECK_SYSTEM, /characters break grammar on purpose/);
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

test("two copies of one slip are two findings, and a correction in two halves is one", () => {
  const local = (text: string, answer: string) => parseLocalCheck(`1 ${answer}`, [{ n: 1, paragraph: p("action", text), text }]);
  const twice = local("She walk home. She walk home.", "She walks home. She walks home.");
  assert.deepEqual(twice.map(({ from, replacement }) => [from, replacement]), [[4, "walks"], [19, "walks"]]);
  assert.equal(new Set(twice.map(({ id }) => id)).size, 2);
  assert.deepEqual(local("Him  have the keys.", "He has the keys.").map(({ from, to, replacement }) => [from, to, replacement]), [[0, 9, "He  has"]]);
  const [chunk] = chunkParagraphs([p("action", "Today she walk home. Tomorrow she walk home.")], 1e6);
  const cloud = parseAiFindings(JSON.stringify({ findings: ["Today she walk home", "Tomorrow she walk home", "Today she walk home"].map((quote) => ({ paragraph: 1, quote, kind: "grammar", message: "x", replacement: "walks" })) }), chunk!);
  assert.deepEqual(cloud.map(({ from }) => from), [10, 34]);
  assert.equal(new Set(cloud.map(({ id }) => id)).size, 2);
  const turned = parseAiFindings(JSON.stringify({ findings: ["Tomorrow she walk home", "Today she walk home"].map((quote) => ({ paragraph: 1, quote, kind: "grammar", message: "x", replacement: "walks" })) }), chunk!);
  assert.deepEqual(turned.map(({ id, from }) => [id, from]).reverse(), cloud.map(({ id, from }) => [id, from]));
  assert.deepEqual(local("Him have the keys.", "He has the keys.").map(({ from, to, replacement }) => [from, to, replacement]), [[0, 8, "He has"]]);
});

test("a fix is for whole words, and never for part of another word", () => {
  const check = (texts: string[], quote: string, replacement: string) => {
    const [chunk] = chunkParagraphs(texts.map((text) => p("action", text)), 1e6);
    return parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind: "typo", message: "wrong word", replacement }] }), chunk!).map((finding) => [chunk!.lines.findIndex((line) => line.paragraph.id === finding.paragraphId), finding.from, finding.replacement]);
  };
  assert.deepEqual(check(["He signs the reform bill."], "form", "from"), []);
  assert.deepEqual(check(["He signs the reform bill.", "A letter form home."], "form", "from"), [[1, 9, "from"]]);
  assert.deepEqual(check(["Rain.", "A letter form home.", "A note form Ray."], "form", "from"), [[1, 9, undefined]]);
  assert.deepEqual(check(["I can't go."], "can", "may"), []);
  assert.deepEqual(check(["I can't go."], "can'", "may"), []);
  assert.deepEqual(check(["A well-known face."], "known", "know"), []);
});

test("a missing word can be accepted, marked beside where it goes", () => {
  const check = (text: string, quote: string, replacement: string) => {
    const [chunk] = chunkParagraphs([p("action", text)], 1e6);
    const [found] = parseAiFindings(JSON.stringify({ findings: [{ paragraph: 1, quote, kind: "typo", message: "Missing word", replacement }] }), chunk!);
    return found?.replacement === undefined ? null : text.slice(0, found.from) + found.replacement + text.slice(found.to);
  };
  assert.equal(check("A kettle whistles in kitchen.", "whistles in kitchen", "whistles in the kitchen"), "A kettle whistles in the kitchen.");
  assert.equal(check("Phone rings on the desk.", "Phone rings", "The phone rings"), "The phone rings on the desk.");
  assert.equal(check("He stops. Door opens.", "He stops. Door opens.", "He stops. The door opens."), "He stops. The door opens.");
  assert.equal(check("He walks, then opens door.", "walks, then opens door", "walks, then opens the door"), "He walks, then opens the door.");
  assert.equal(check("He sits, door open.", "sits, door open", "sits, the door open"), "He sits, the door open.");
  assert.equal(check("She sets cup down.", "cup down", "the cup down"), "She sets the cup down.");
  assert.equal(check("She crosses to window.", "crosses to window", "slowly crosses over to the window"), null);
});

test("an answer that isn't a list of findings can't pass for a clean script", () => {
  assert.equal(isReadable('{"error":"bad request"}'), false);
  assert.equal(isReadable('{"findings":[]}'), true);
  assert.equal(isReadable("[]"), true);
  assert.equal(isReadable('{"findings":[]'), false);
  assert.equal(isReadable('{"findings":[{}]}'), false);
  assert.equal(isReadable('{"findings":[{"quote":"","message":""}]}'), false);
  assert.equal(isReadable('Here it is: {"findings":[]}'), true);
});

test("English slips are left alone in other languages when the dictionary knows the word", () => {
  const spell = () => new SpellCache({ isMisspelled: () => false, suggestions: () => [] });
  const words = (...texts: string[]) => spellingFindings(texts.map((text) => p("action", text)), spell(), new Set()).map(({ replacement }) => replacement);
  assert.deepEqual(words("Les livres dont tu parles sont sur la table.", "Il est dans la cuisine."), []);
  assert.deepEqual(words("Le livre dont tu parles."), []);
  for (const line of ["Ce dont je rêve.", "La femme dont je parle.", "La femme dont tu parles.", "Le film dont Marie parle.", "Voilà ce dont papa parle."]) assert.deepEqual(words(line), [], line);
  assert.deepEqual(words("Do I look tired? I dont sleep."), ["don't"]);
  assert.deepEqual(words("Um, dont. The van, son."), ["don't"]);
  assert.deepEqual(words("I dont know.", "Calm water."), ["don't"]);
});
