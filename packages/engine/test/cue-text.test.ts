// Cue names were read with regexes that are not anchored at the start (/\s*\([^)]*\)/g, /\s+CONT['’]D\.?\s*$/i and
// others), so on a long run of spaces, opening brackets or quotes the regex engine rescanned the run from each of its
// characters, and one crafted cue froze pagination or a report for seconds. src/cue-text.ts reads them in one pass.
// The regexes are kept here as the reference, with the old callers, and must give the same result on every string.
import assert from "node:assert/strict";
import { test } from "node:test";

import { castSuggestions, characterName, paginate, parseHeading, planRename, type Paragraph, type Script } from "../src/index.ts";
import { replaceParentheticals, replaceTrailingContd, searchContd, trimQuotes, withoutContdSuffix } from "../src/cue-text.ts";
import { corpus, TOKENS } from "./adversarial.ts";

// ----- References: the regexes and the callers as they were --------------------------------------------------

const old = {
  replaceParentheticals: (text: string, by: string) => text.replace(/\s*\([^)]*\)/g, by),
  replaceTrailingContd: (text: string, by: string) => text.replace(/\s+CONT['’]D\.?\s*$/i, by),
  searchContd: (text: string) => text.search(/\s+CONT['’]D\b/i),
  withoutContdSuffix: (text: string) => text.replace(/\s*\(\s*CONT['’]?D\s*\)\s*$/i, ""),
  trimQuotes: (text: string) => text.replace(/^["']+|["']+$/g, ""),
};

function oldCharacterName(cue: string): string {
  return cue
    .replace(/\s*\([^)]*\)/g, " ")
    .replace(/\^/g, " ")
    .replace(/\s+CONT['’]D\.?\s*$/i, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .toUpperCase();
}

const SETTING = /^\s*(?:(INT\.?\s*\/\s*EXT\.?|EXT\.?\s*\/\s*INT\.?|INT\/EXT\.?|I\/E\.?)|(INT\.?)|(EXT\.?|EST\.?))(?=[\s.-]|$)\s*[.\s-]*/i;

function oldParseHeading(heading: string) {
  let text = heading.trim().replace(/^#?\d+[A-Z]?[.)]?\s+(?=\S)/, "");
  let setting: "INT" | "EXT" | "INT/EXT" | "" = "";
  const found = text.match(SETTING);
  if (found) {
    setting = found[1] ? "INT/EXT" : found[2] ? "INT" : "EXT";
    text = text.slice(found[0].length);
  }
  text = text.replace(/\s*\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const split = text.match(/^(.*\S)\s+[-–—]{1,2}\s+([^-–—]+)$/);
  const location = (split ? split[1]! : text).replace(/^["']+|["']+$/g, "").trim().toUpperCase();
  const timeOfDay = split ? split[2]!.trim().toUpperCase() : "";
  return { setting, location, timeOfDay };
}

// ----- Equivalence -------------------------------------------------------------------------------------------

const CUE = [
  " ", " ", " ", "\t", "\n", " ", "　", "(", "(", ")", ")", "'", "\"", "’", "‘", ".", "..", "^", "CONT'D", "CONT’D", "cont'd",
  "Cont’d", "CONTD", "CONT", "CONT'", "'D", "’D", "D", "d", "C", "O", "N", "T", "x", "BOB", "MAYA SANTOS", "V.O.", "O.S.", "_", "1",
  "ſ", "K", "ß", "ﬆ", "ı", "漢", "́", "👩‍💻", "\ud83d", "\udc69", "INT. ", "EXT. ", " - ", " -- ", " — ", "DAY", "NIGHT",
];

const STRINGS = [...corpus(31, 30_000, 300), ...corpus(32, 30_000, 300, CUE, 24, 30)];

test("the cue helpers give the regexes' results on every generated string", () => {
  assert.ok(STRINGS.length > 50_000, `strings: ${STRINGS.length}`);
  for (const text of STRINGS) {
    const label = JSON.stringify(text);
    for (const by of [" ", ""] as const) {
      assert.equal(replaceParentheticals(text, by), old.replaceParentheticals(text, by), label);
      assert.equal(replaceTrailingContd(text, by), old.replaceTrailingContd(text, by), label);
    }
    assert.equal(searchContd(text), old.searchContd(text), label);
    assert.equal(withoutContdSuffix(text), old.withoutContdSuffix(text), label);
    assert.equal(trimQuotes(text), old.trimQuotes(text), label);
  }
});

test("characterName and parseHeading give the old results on every generated string, with accents joined", () => {
  for (const text of STRINGS) {
    assert.equal(characterName(text), oldCharacterName(text).normalize("NFC"), JSON.stringify(text));
    assert.deepEqual(parseHeading(text), oldParseHeading(text), JSON.stringify(text));
    assert.deepEqual(parseHeading(`INT. ${text} - DAY`), oldParseHeading(`INT. ${text} - DAY`), JSON.stringify(text));
  }
});

test("the cue helpers give the regexes' results on runs built around CONT'D", () => {
  // Every arrangement of a few pieces around each spelling, so each anchor and boundary is hit exactly.
  const spellings = ["CONT'D", "CONT’D", "cont'd", "CoNt’D", "CONTD", "CONT'", "CONT''D", "ONT'D", "CONT 'D"];
  const around = ["", " ", "  ", "\t", " ", "(", ")", "( ", " )", ".", ". ", "x", "D", "_", "1", "é", "'", "\""];
  let checked = 0;
  for (const spelling of spellings) {
    for (const a of around) for (const b of around) for (const c of around) {
      for (const text of [`${a}${spelling}${b}${c}`, `x${a}${spelling}${b}${c}`, `${a}(${b}${spelling}${c})`, `x${a}(${b}${spelling}${c}) `]) {
        assert.equal(replaceTrailingContd(text, " "), old.replaceTrailingContd(text, " "), JSON.stringify(text));
        assert.equal(searchContd(text), old.searchContd(text), JSON.stringify(text));
        assert.equal(withoutContdSuffix(text), old.withoutContdSuffix(text), JSON.stringify(text));
        assert.equal(replaceParentheticals(text, " "), old.replaceParentheticals(text, " "), JSON.stringify(text));
        checked++;
      }
    }
  }
  assert.ok(checked > 50_000, `checked ${checked}`);
});

// ----- Speed -------------------------------------------------------------------------------------------------

// Wall-clock bounds, because a regex's backtracking cannot be counted. Each input took the old regexes many seconds;
// the new code takes a few milliseconds, so the bounds are wide for a busy machine.
const N = 200_000;
const timed = (label: string, run: () => unknown, bound = 2000) => {
  const started = performance.now();
  run();
  const ms = performance.now() - started;
  assert.ok(ms < bound, `${label} took ${Math.round(ms)} ms`);
};
const speech = (cue: string, dialogue = "Hi."): Script => ({
  titlePage: [],
  paragraphs: [
    { id: "h", type: "sceneHeading", sceneId: "s", runs: [{ text: "INT. A - DAY" }] },
    { id: "c", type: "character", runs: [{ text: cue }] },
    { id: "d", type: "dialogue", runs: [{ text: dialogue }] },
  ] satisfies Paragraph[],
});

test("character names with long runs of spaces, brackets or quotes are read quickly", () => {
  // Before: 20,000 spaces took 0.4 s and 200,000 took about 40 s.
  const spaces = " ".repeat(N);
  timed("spaces", () => characterName(spaces + "x"));
  timed("brackets", () => characterName("(".repeat(N)));
  timed("spaces before a word, not CONT'D", () => characterName("x" + spaces + "CONT'Dx"));
  // Quotes at the start were taken in one match; a run after the first character was rescanned from each quote.
  timed("quotes", () => characterName("x" + "'".repeat(N) + "x"));
  timed("heading quotes", () => parseHeading("INT. x" + "'".repeat(N) + "x"));
  timed("heading brackets", () => parseHeading("INT. " + "(".repeat(N)));
  timed("rename", () => planRename(speech("x" + spaces + "x"), "BOB", "ROB"));
  timed("cast", () => castSuggestions(speech(spaces + "x"), 0));
});

test("cues with long runs of spaces or brackets paginate quickly", () => {
  // Before: a cue of 50,000 spaces took a second, and 50,000 "(" took minutes.
  timed("spaces", () => paginate(speech(" ".repeat(N) + "x")));
  timed("brackets", () => paginate(speech("(".repeat(20_000))));
  // A speech broken over pages prints the cue again with CONT'D, after taking any (CONT'D) off it.
  timed("CONT'D", () => paginate(speech("BOB" + " ".repeat(N) + "x", "Hi there. ".repeat(600))));
});
