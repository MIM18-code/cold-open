import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { encodeRhymeData, parseCmudict, rhymeDataFile, scowlSizes } from "../scripts/rhyme-data.mjs";
import { buildRhymeIndex, findRhymes, insertion, rhymeTarget, wordAt, type PronunciationRhymes, type RhymeResult } from "../src/renderer/features/rhymes/rhymes.ts";

// A small dictionary in cmudict.dict's own format, with the common-word list beside it.
const DICT = `
appetite AE1 P AH0 T AY2 T
bed B EH1 D
bee B IY1
cd S IY1 D IY1
delight D IH0 L AY1 T
dynamite D AY1 N AH0 M AY2 T
haunted HH AO1 N T AH0 D
high HH AY1
knight N AY1 T
lead L EH1 D
lead(2) L IY1 D
life L AY1 F
light L AY1 T
lights L AY1 T S
lime-light L AY1 M L AY2 T
limelight L AY1 M L AY2 T
me M IY1
need N IY1 D
night N AY1 T
read R EH1 D
read(2) R IY1 D
ride R AY1 D
sprite S P R AY1 T
time T AY1 M
wanted W AO1 N T IH0 D
yesterday Y EH1 S T ER0 D EY2
zeitgeist Z AY1 T G AY2 S T
`;
const COMMON = new Set(["lime-light", "limelight", "appetite", "bed", "bee", "cd", "delight", "dynamite", "haunted", "high", "knight", "lead", "life", "light", "lights", "me", "need", "night", "read", "ride", "time", "wanted", "yesterday"]);
const index = buildRhymeIndex(encodeRhymeData(DICT, COMMON));

function found(result: RhymeResult): Extract<RhymeResult, { kind: "found" }> {
  assert.equal(result.kind, "found");
  return result as Extract<RhymeResult, { kind: "found" }>;
}
const perfectWords = (rhymes: PronunciationRhymes) => rhymes.perfect.flatMap((group) => group.words.map((word) => word.word));
const nearWords = (rhymes: PronunciationRhymes) => rhymes.near.map((word) => word.word);

test("perfect rhymes share the sounds from the stressed vowel on; near rhymes share only the vowel", () => {
  const light = found(findRhymes(index, "light")).pronunciations[0]!;
  assert.deepEqual(perfectWords(light), ["knight", "night", "delight", "limelight", "appetite", "dynamite"],
    "a hyphenated spelling is dropped when the closed one is there");
  // Closest consonants first: D is a stop like T, then nothing after the vowel, then other consonants, A to Z.
  assert.deepEqual(nearWords(light), ["ride", "high", "life", "lights", "time"]);
});

test("perfect rhymes are grouped by syllable count, shortest first", () => {
  const light = found(findRhymes(index, "light")).pronunciations[0]!;
  assert.deepEqual(light.perfect.map((group) => [group.syllables, group.words.map((word) => word.word)]),
    [[1, ["knight", "night"]], [2, ["delight", "limelight"]], [3, ["appetite", "dynamite"]]]);
  assert.deepEqual(found(findRhymes(index, "dynamite")).pronunciations[0]!.perfect[0]!.words.map((word) => word.word), ["knight", "light", "night"],
    "a final secondary stress rhymes like the stressed syllable a song would put on it");
});

test("homophones, the word itself and letter-name acronyms are left out", () => {
  const night = found(findRhymes(index, "night")).pronunciations[0]!;
  assert.ok(!perfectWords(night).includes("knight"));
  assert.ok(!perfectWords(night).includes("night"));
  assert.ok(perfectWords(night).includes("light"));
  const bee = found(findRhymes(index, "bee")).pronunciations[0]!;
  assert.deepEqual(perfectWords(bee), ["me"], "cd is said as two stressed letters");
});

test("unstressed vowels CMUdict writes two ways rhyme as one", () => {
  assert.deepEqual(perfectWords(found(findRhymes(index, "wanted")).pronunciations[0]!), ["haunted"]);
});

test("a word with two pronunciations gets rhymes for each, labeled by a rhyme of each", () => {
  const read = found(findRhymes(index, "read"));
  assert.deepEqual(read.pronunciations.map((p) => p.phones), ["R EH1 D", "R IY1 D"]);
  assert.deepEqual(read.pronunciations.map((p) => p.example), ["bed", "lead"]);
  assert.deepEqual(perfectWords(read.pronunciations[0]!), ["bed", "lead"]);
  assert.deepEqual(perfectWords(read.pronunciations[1]!), ["lead", "need"], "a candidate with two pronunciations matches on either");
});

test("rare words are hidden and counted until asked for", () => {
  const hidden = found(findRhymes(index, "light")).pronunciations[0]!;
  assert.ok(!perfectWords(hidden).includes("sprite"));
  assert.equal(hidden.hiddenPerfect, 1);
  assert.equal(hidden.hiddenRare, 2, "sprite, and zeitgeist among the near rhymes");
  const shown = found(findRhymes(index, "light", { includeRare: true })).pronunciations[0]!;
  const sprite = shown.perfect.flatMap((group) => group.words).find((word) => word.word === "sprite");
  assert.deepEqual(sprite, { word: "sprite", syllables: 1, rare: true });
  assert.ok(nearWords(shown).includes("zeitgeist"));
  assert.equal(shown.hiddenRare, 0);
});

test("unknown and empty input", () => {
  assert.deepEqual(findRhymes(index, "zzyzx"), { kind: "unknown", word: "zzyzx" });
  assert.deepEqual(findRhymes(index, "  "), { kind: "empty" });
  assert.deepEqual(findRhymes(index, "?!"), { kind: "empty" });
});

test("a phrase rhymes on its last word, and possessives and hyphenated words fall back sensibly", () => {
  assert.equal(rhymeTarget("All through the NIGHT!"), "night");
  assert.equal(rhymeTarget("“Don’t you dare—”"), "dare");
  assert.equal(rhymeTarget("rock and/or roll"), "roll");
  assert.equal(found(findRhymes(index, "Into the night")).word, "night");
  // "night's" is not in the dictionary; it is "night" plus S and rhymes with "lights".
  assert.deepEqual(perfectWords(found(findRhymes(index, "night's")).pronunciations[0]!), ["lights"]);
  assert.deepEqual(perfectWords(found(findRhymes(index, "half-light")).pronunciations[0]!), ["knight", "night", "delight", "limelight", "appetite", "dynamite"]);
});

test("the word at the caret, and what inserting a rhyme types", () => {
  assert.equal(wordAt("Under the summer night", 22), "night", "caret at the end of a word");
  assert.equal(wordAt("Under the summer night", 12), "summer", "caret inside a word");
  assert.equal(wordAt("It’s mine.", 2), "It’s");
  assert.equal(wordAt("Hello, there", 5), "Hello", "caret before a comma");
  assert.equal(wordAt("   ", 1), "");
  assert.equal(insertion("Under the summer night", 22, "light"), " light");
  assert.equal(insertion("Under the ", 10, "light"), "light");
  assert.equal(insertion("Under the night", 10, "bright"), "bright ");
  assert.equal(insertion("(", 1, "light"), "light");
  assert.equal(insertion("ALL THROUGH THE NIGHT", 21, "light"), " LIGHT", "lyrics typed in capitals stay in capitals");
});

test("the shipped dictionary: real rhymes, its size, and its notices", () => {
  const file = rhymeDataFile();
  assert.ok(file.length < 1_000_000, `rhymes.bin is ${file.length} bytes`);
  const real = buildRhymeIndex(gunzipSync(file).toString("utf8"));
  assert.ok(real.words.length > 120_000);
  const love = found(findRhymes(real, "love")).pronunciations[0]!;
  for (const word of ["above", "dove", "glove", "of", "shove"]) assert.ok(perfectWords(love).includes(word), word);
  assert.ok(nearWords(love).includes("enough"));
  const orange = found(findRhymes(real, "orange")).pronunciations[0]!;
  assert.equal(orange.perfect.length, 0, "nothing common rhymes with orange");
  assert.ok(nearWords(orange).includes("porridge"));
  assert.equal(found(findRhymes(real, "read")).pronunciations.length, 2);
  assert.equal(findRhymes(real, "qwxzv").kind, "unknown");
  assert.match(gunzipSync(file).toString("utf8").split("\n")[0]!, /Carnegie Mellon University.*Kevin Atkinson/);
  const repo = new URL("../../../", import.meta.url);
  assert.match(readFileSync(new URL("licenses/cmudict-LICENSE", repo), "utf8"), /Copyright \(C\) 1993-2015 Carnegie Mellon University/);
  assert.match(readFileSync(new URL("licenses/scowl-Copyright", repo), "utf8"), /Copyright 2000-2026 by Kevin Atkinson/);
  assert.match(readFileSync(new URL("../data/rhymes/common-words.txt", import.meta.url), "utf8"), /^# .*\n(# .*\n|#\n)*# Copyright 2000-2026 by Kevin Atkinson/);
  assert.ok(existsSync(new URL("../data/rhymes/README.md", import.meta.url)));
});

test("the SCOWL reader keeps American sizes and leaves out abbreviations, acronyms, names and other regions", () => {
  const { sizes, offensive } = scowlSizes([
    "35 [12dicts]: light <n>: lights",
    "35 [12dicts]: - <v>: lit, lighted-, lighting",
    "35 [12dicts]: A Cv: color <n>",
    "35 [12dicts]: B C D: colour <n>",
    "50 AU [town]: Adelaide <n/place>",
    "60 [12dicts]: a.m. <abbr>",
    "50 [12dicts]: BBC <n/upper>",
    "50 hacker: ftp <n>",
    "70 [3of6]: slur <n> (offensive-2): slurs",
    "50 [name]: Dwight <n/name>: Dwight's",
    "35 [12dicts]: I <pron>",
    "35 [12dicts]: I'm <pron>",
    "40 [3esl] 50 [12dicts] 70 [moby]: - <n>: (abacuses | ~: abaci)",
  ].join("\n\n"));
  assert.equal(sizes.get("light"), 35);
  assert.equal(sizes.get("lighting"), 35);
  assert.equal(sizes.get("lighted"), 35);
  assert.equal(sizes.get("color"), 35);
  for (const word of ["colour", "adelaide", "a.m.", "bbc", "ftp", "abaci", "dwight", "dwight's"]) assert.equal(sizes.get(word), undefined, word);
  assert.equal(sizes.get("i"), 35);
  assert.equal(sizes.get("i'm"), 35);
  assert.equal(sizes.get("abacuses"), 40);
  assert.ok(offensive.has("slur") && offensive.has("slurs"));
  assert.deepEqual(parseCmudict("read R EH1 D\nread(2) R IY1 D # past tense\n").get("read"), ["R EH1 D", "R IY1 D"]);
});

// Words that end on a long open vowel after an earlier stress. CMUdict tags those endings 0 or 2 inconsistently
// (borrow, sorrow), and tags many unstressed IY and ER endings 2 as well (ability, amateur).
const OPEN = `
ability AH0 B IH1 L AH0 T IY2
amateur AE1 M AH0 T ER2
bee B IY1
birthday B ER1 TH D EY2
borrow B AA1 R OW2
butterfly B AH1 T ER0 F L AY2
day D EY1
her HH ER1
high HH AY1
holiday HH AA1 L AH0 D EY2
holiday(2) HH AA1 L IH0 D EY2
okay OW2 K EY1
rainbow R EY1 N B OW2
rhyme R AY1 M
snow S N OW1
sorrow S AA1 R OW0
time T AY1 M
window W IH1 N D OW0
yesterday Y EH1 S T ER0 D EY2
yesterday(2) Y EH1 S T ER0 D IY0
`;
const openWords = OPEN.trim().split("\n").map((line) => line.split(" ")[0]!.replace(/\(\d\)$/, ""));
const openIndex = buildRhymeIndex(encodeRhymeData(OPEN, new Set(openWords.filter((word) => word !== "sorrow"))));
const lastWords = (rhymes: PronunciationRhymes) => rhymes.lastSyllable?.map((word) => word.word) ?? null;

test("perfect rhymes run from the last primary stress; last-syllable rhymes end on the same open vowel, stress 0 or 2 alike", () => {
  const day = found(findRhymes(openIndex, "day")).pronunciations[0]!;
  assert.deepEqual(perfectWords(day), ["okay"]);
  assert.deepEqual(lastWords(day), ["birthday", "holiday", "yesterday"]);
  const snow = found(findRhymes(openIndex, "snow", { includeRare: true })).pronunciations[0]!;
  assert.deepEqual(perfectWords(snow), []);
  assert.deepEqual(lastWords(snow), ["borrow", "rainbow", "window", "sorrow"], "OW0 and OW2 endings both count; common words, then stressed endings, first");
  assert.deepEqual(lastWords(found(findRhymes(openIndex, "high")).pronunciations[0]!), ["butterfly"]);
  // Rainbow's own last syllable reaches the stressed one-syllable words too.
  assert.deepEqual(lastWords(found(findRhymes(openIndex, "rainbow")).pronunciations[0]!), ["snow", "borrow", "window"]);
});

test("last-syllable rhymes leave out IY and ER endings, follow the rare-word toggle, and are absent for other endings", () => {
  assert.equal(lastWords(found(findRhymes(openIndex, "bee")).pronunciations[0]!), null, "ability ends in IY2");
  assert.deepEqual(perfectWords(found(findRhymes(openIndex, "bee")).pronunciations[0]!), []);
  assert.equal(lastWords(found(findRhymes(openIndex, "her")).pronunciations[0]!), null, "amateur ends in ER2");
  const time = found(findRhymes(openIndex, "time")).pronunciations[0]!;
  assert.deepEqual(perfectWords(time), ["rhyme"]);
  assert.equal(time.lastSyllable, null);
  const snow = found(findRhymes(openIndex, "snow")).pronunciations[0]!;
  assert.deepEqual(lastWords(snow), ["borrow", "rainbow", "window"], "sorrow is rare in this list");
  assert.equal(snow.hiddenLastSyllable, 1);
  assert.equal(snow.hiddenRare, 1);
});

test("lookups keep apostrophes, straighten curly ones and drop accents", () => {
  assert.equal(rhymeTarget("'em"), "'em");
  assert.equal(rhymeTarget("Get ’em!"), "'em");
  assert.equal(rhymeTarget("café"), "cafe");
  assert.equal(rhymeTarget("NAÏVE"), "naive");
  assert.equal(rhymeTarget("smørrebrød"), "smørrebrød", "letters with no accent to drop stay whole");
  assert.equal(rhymeTarget("‘night’"), "'night'");
  assert.equal(wordAt("Go get 'em", 10), "'em");
  assert.equal(wordAt("Rockin' all night", 3), "Rockin'");
  assert.equal(wordAt("A cafe\u0301 at dawn", 7), "cafe\u0301", "a combining accent is part of the word");
  assert.equal(rhymeTarget("cafe\u0301"), "cafe");
  assert.equal(wordAt("Through the 'lens' of time", 13), "lens", "quote marks around a word go");
  assert.equal(wordAt("Through the \u2018lens\u2019 of time", 13), "lens");
  assert.equal(wordAt("Feed the 'dogs' now", 11), "dogs", "a closing quote after s is not a possessive");
  assert.equal(wordAt("The dogs' bowls", 6), "dogs'", "with no opening quote it is");
  const real = buildRhymeIndex(gunzipSync(rhymeDataFile()).toString("utf8"));
  assert.equal(found(findRhymes(real, "'em")).word, "'em");
  assert.ok(perfectWords(found(findRhymes(real, "’em")).pronunciations[0]!).includes("them"));
  assert.equal(found(findRhymes(real, "café")).word, "cafe");
  assert.equal(found(findRhymes(real, "‘night’")).word, "night", "quote marks fall away when the word isn't found with them");
});

test("the shipped dictionary: day, snow and time", () => {
  const real = buildRhymeIndex(gunzipSync(rhymeDataFile()).toString("utf8"));
  const day = found(findRhymes(real, "day")).pronunciations[0]!;
  for (const word of ["away", "okay", "today"]) assert.ok(perfectWords(day).includes(word), word);
  for (const word of ["yesterday", "holiday", "birthday"]) {
    assert.ok(lastWords(day)!.includes(word), word);
    assert.ok(!perfectWords(day).includes(word), `${word} is not a perfect rhyme`);
  }
  const snow = found(findRhymes(real, "snow")).pronunciations[0]!;
  for (const word of ["rainbow", "borrow", "tomorrow", "sorrow", "window"]) assert.ok(lastWords(snow)!.includes(word), word);
  assert.equal(lastWords(snow)!.length, 300, "the group is capped");
  assert.ok(!perfectWords(found(findRhymes(real, "bee")).pronunciations[0]!).includes("ability"));
  assert.equal(found(findRhymes(real, "bee")).pronunciations[0]!.lastSyllable, null);
  const time = found(findRhymes(real, "time")).pronunciations[0]!;
  const oneSyllable = time.perfect[0]!.words.map((word) => word.word);
  for (const word of ["chime", "climb", "crime", "dime", "i'm", "lime", "mime", "rhyme"]) assert.ok(oneSyllable.includes(word), word);
  assert.ok(time.perfect.flatMap((group) => group.words).length < 60, "time keeps a short list of perfect rhymes");
});

test("the dictionary parser skips and counts rows it can't read", () => {
  const encoded = encodeRhymeData(DICT, COMMON).split("\n");
  const sorted = [...new Set(DICT.trim().split("\n").map((line) => line.split(" ")[0]!.replace(/\(\d\)$/, "")))].sort();
  const row = (word: string) => 2 + sorted.indexOf(word);
  const damage = (words: Record<string, (line: string) => string>) => {
    const lines = [...encoded];
    for (const [word, change] of Object.entries(words)) lines[row(word)] = change(lines[row(word)]!);
    return buildRhymeIndex(lines.join("\n"));
  };
  // An unknown phone code (~ is past the phone table), an empty pronunciation, and a row with no common/rare mark.
  const damaged = damage({
    haunted: (line) => line.replace(/([:;])./, "$1~"),
    ride: (line) => line.replace(/([:;])/, "$1 "),
    zeitgeist: (line) => line.replace(/[:;]/, ""),
  });
  assert.equal(damaged.rows, sorted.length);
  assert.deepEqual(damaged.skipped, { malformed: 2, unknownPhone: 1 });
  assert.deepEqual(["haunted", "ride", "zeitgeist"].filter((word) => damaged.byWord.has(word)), []);
  assert.equal(damaged.words.length, sorted.length - 3);
  assert.ok(damaged.byWord.has("night") && damaged.byWord.has("sprite"));
  // A row whose word can't be read takes the rows that share a prefix with it along (light, lights, ...), up to
  // the next row that shares nothing (me).
  const chained = damage({ life: (line) => line.replace(/[:;]/, "") });
  assert.deepEqual(chained.skipped, { malformed: 5, unknownPhone: 0 });
  assert.deepEqual(["life", "light", "lights", "lime-light", "limelight"].filter((word) => chained.byWord.has(word)), []);
  assert.ok(chained.byWord.has("me") && chained.byWord.has("night"));
});

test("the dictionary parser refuses an empty index", () => {
  assert.throws(() => buildRhymeIndex(encodeRhymeData("", new Set())), /empty/);
  assert.throws(() => buildRhymeIndex(""), /damaged/);
});

test("a plural possessive rhymes like its plural, and falls back to the singular plus s", () => {
  const PLURALS = `
bat B AE1 T
bats B AE1 T S
cat K AE1 T
cats K AE1 T S
dog D AA1 G
dogs D AA1 G Z
kitten K IH1 T AH0 N
light L AY1 T
lights L AY1 T S
logs L AA1 G Z
mittens M IH1 T AH0 N Z
night N AY1 T
nights N AY1 T S
`;
  const plurals = buildRhymeIndex(encodeRhymeData(PLURALS, new Set(PLURALS.trim().split("\n").map((line) => line.split(" ")[0]!))));
  const cats = found(findRhymes(plurals, "cats'")).pronunciations[0]!;
  assert.equal(cats.phones, "K AE1 T S");
  assert.deepEqual(perfectWords(cats), ["bats"], "cats' rhymes like cats, not cat, and leaves cats itself out");
  assert.deepEqual(perfectWords(found(findRhymes(plurals, "lights'")).pronunciations[0]!), ["nights"]);
  assert.deepEqual(perfectWords(found(findRhymes(plurals, "dogs'")).pronunciations[0]!), ["logs"]);
  // No "kittens" in this list: the singular plus Z.
  const kittens = found(findRhymes(plurals, "kittens’")).pronunciations[0]!;
  assert.equal(kittens.phones, "K IH1 T AH0 N Z");
  assert.deepEqual(perfectWords(kittens), ["mittens"]);
  assert.deepEqual(perfectWords(found(findRhymes(plurals, "night's")).pronunciations[0]!), ["lights"], "a singular possessive still adds its s");

  const real = buildRhymeIndex(gunzipSync(rhymeDataFile()).toString("utf8"));
  const realCats = found(findRhymes(real, "cats'")).pronunciations[0]!;
  assert.equal(realCats.phones, "K AE1 T S");
  assert.ok(perfectWords(realCats).includes("hats") && !perfectWords(realCats).includes("hat"));
  assert.ok(perfectWords(found(findRhymes(real, "lights'")).pronunciations[0]!).includes("nights"));
  assert.ok(perfectWords(found(findRhymes(real, "dogs'")).pronunciations[0]!).includes("logs"));
});
