// Page breaks must not move when pagination is made faster. This paginates generated scripts with this checkout and
// with another checkout of the engine (main, from before the change under test) and requires the same output, line
// for line. The scripts lean on what the faster code treats differently: paragraphs of many pages of every element
// type, alone and inside speeches and dual dialogue, cut into many runs, with soft returns, words longer than a
// line, hanging hyphens, tall and wide glyphs, every line width from 1 to 61, locked pages, and every option that
// changes where pages break. About one script in seven has a layout of extreme or fractional numbers (line spacing,
// page height, lines and characters per inch, indents), sized so that a page ends where rounding decides it, and
// some have one wide character in a paragraph that is otherwise plain. A second test walks layouts built to sit
// exactly on the edges of rounding.
//
// Every second script (the odd seeds) is written with East Asian wide characters, which wrap by columns and
// graphemes: English with wide words, text that is mostly wide with few spaces, wide text with emoji, joined and
// half characters and runs of marks, and English that ends in one wide word.
//
// It needs the other checkout, so it is skipped unless PAGINATION_ORACLE names its folder:
//   PAGINATION_ORACLE=/path/to/main node --test test/pagination-differential.test.ts
// PAGINATION_SEEDS=first:count picks the scripts (default 0:3000). A failure prints the seed to rerun.
// PAGINATION_SLOW=ms also prints each pagination that took either checkout that long.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  ELEMENT_LAYOUT, PAGE, PAGE_A4, locksFromPagination, paginate,
  type ElementLayout, type ElementType, type PageLock, type Pagination, type PaginationOptions, type Paragraph, type Run, type Script,
} from "../src/index.ts";
import { WIDE } from "../src/line-wrap.ts";
import { random } from "./adversarial.ts";

const oracleRoot = process.env.PAGINATION_ORACLE;
const [firstSeed = 0, seedCount = 3000] = (process.env.PAGINATION_SEEDS ?? "").split(":").filter(Boolean).map(Number);
const slow = Number(process.env.PAGINATION_SLOW ?? Infinity);

const WORDS = ["the", "door", "opens", "slowly", "and", "Nell", "steps", "into", "a", "cold", "kitchen", "where", "nothing", "moves",
  "I", "coat", "window", "light", "Mr", "O'Hara", "never", "quite", "whispers", "back", "toward", "hall", "it", "is", "so"];
const ODD_WORDS = ["rain-soaked", "well-to-do", "mother-in-law", "--", "-", "—", "antidisestablishmentarianism", "x".repeat(70), "-".repeat(9),
  "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch-on-sea", "€5", "Acme™", "ไทย", "🎬", "👩‍💻", "é", "(beat)", "\"Yes.\"", "(CONT'D)", "[[x]]"];
const WIDE_WORDS = ["日本語", "漢字、かな。", "「はい」", "한국어", "（笑）"];
// Wide text that cuts into graphemes in odd places: jamo and a tone mark that join, emoji joined or flagged or half
// there, marks alone and in long runs, a character that joins what follows it, hyphens beside wide characters.
const WIDE_ODD = ["\u1100\u1161\u11A8", "\u1100\uAC00", "\uAC00\u11A8", "\u1100", "一\u302A", "\u304B\u3099", "\uFF76\uFF9E", "\u3297\u200D\u3299", "\u3030\uFE0F",
  "\u{1F469}\u200D\u{1F4BB}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u{1F1EF}\u{1F1F5}", "\u{1F1EF}", "\u{1F44D}\u{1F3FD}", "\u263A\uFE0F", "\uFE0F", "\u200D", "\ud83d", "\udc69",
  "e\u0301", "\u0301", "漢" + "\u0300".repeat(12), "a" + "\u0301".repeat(300), "\u0600漢", "\u06001", "\u3000", "ＡＢＣ", "１２", "日-本", "本-", "-語", "a-日", "漢".repeat(70), "、", "。", "ー", "っ",
  "\u0915\u094D\u0937", "\u0E01\u0E33", "\r\n", "\t"];
const WIDE_STOPS = ["。", "！", "？", "。」", "…"];
const STOPS = [".", ".", ".", ".", "?", "!", "...", ".\"", ".)", "?!"];
/** One wide character or a few, for a paragraph that is otherwise plain. */
const LONE_WIDE = ["日", "。", "「", "語、", "한국어"];
// Line spacings no dialog offers: huge, tiny, and fractions whose sums round.
const SPACINGS = [1e24, 1e16, 2 ** 53, 1e300, 1e-3, 1e-9, 0.1, 0.3, 1 / 3, 0.7, 1.1, 1.2, 4 / 3, 2.5, Math.PI, 7, 53 / 54, 0.9999999999999999, 1.0000000000000002];
const PRINTING: ElementType[] = ["sceneHeading", "action", "character", "parenthetical", "dialogue", "transition", "shot", "general", "lyrics", "castList", "newAct", "endOfAct"];

interface Made { script: Script; options: PaginationOptions; relock: boolean; edit: boolean }

/** The double next above or below a positive one. */
function beside(value: number, step: 1 | -1): number {
  const bits = new BigInt64Array(1), float = new Float64Array(bits.buffer);
  float[0] = value;
  bits[0] = bits[0]! + BigInt(step);
  return float[0]!;
}

/** The height of `lines` lines of one spacing, added up one at a time as the engine adds them. */
function summed(spacing: number, lines: number): number {
  let height = 0;
  for (let k = 0; k < lines; k++) height += spacing;
  return height;
}

function make(seed: number): Made {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(list: readonly T[]) => list[int(0, list.length - 1)]!;
  // What was added later draws from a stream of its own, so the scripts the first numbers made stay as they were.
  const twist = random(seed ^ 0x7157ed);
  const twistChance = (p: number) => twist() < p;
  const twistInt = (min: number, max: number) => min + Math.floor(twist() * (max - min + 1));
  const twistPick = <T>(list: readonly T[]) => list[twistInt(0, list.length - 1)]!;
  const extreme = twistChance(0.15);

  // ----- Options -----
  const options: PaginationOptions = {};
  if (chance(0.35)) options.breakAtSentences = false;
  if (chance(0.3)) options.sceneContinueds = true;
  if (chance(0.15)) options.dialogueBreaks = false;
  if (chance(0.15)) options.autoContinueds = false;
  if (chance(0.1)) Object.assign(options, { more: pick(["(more)", "(MORE...)", "MORE"]), contd: pick(["(cont'd)", "(CONTINUING)"]) });
  if (chance(0.1)) options.breakBefore = pick([["newAct"], ["sceneHeading"], ["action", "transition"], []] as ElementType[][]);
  if (chance(0.08)) options.paginateAs = pick([{ general: "dialogue" }, { action: "sceneHeading" }, { lyrics: "action" }, { shot: "transition" }] as Partial<Record<ElementType, ElementType>>[]);
  // A page of a few lines makes many page breaks out of little text, which keeps the other engine fast.
  let pageLines = chance(0.5) ? pick([3, 5, 8, 12, 20, 30]) : 54;
  if (pageLines !== 54) options.page = { ...PAGE, height: PAGE.top + PAGE.bottom + (pageLines + 0.5) / PAGE.linesPerInch };
  else if (chance(0.1)) options.page = PAGE_A4;
  // Rarely, a page no file can describe.
  if (chance(0.01)) options.page = { ...(options.page ?? PAGE), ...pick([{ linesPerInch: -6 }, { linesPerInch: 0 }, { linesPerInch: Number.NaN }, { charsPerInch: 0 }, { charsPerInch: Number.NaN }, { height: 1 }]) };
  const elements: Partial<Record<ElementType, Partial<ElementLayout>>> = {};
  const narrowAll = chance(0.25);
  for (const type of PRINTING) {
    const element: Partial<ElementLayout> = {};
    if (narrowAll || chance(0.1)) {
      // Any width from 1 to 61 characters.
      const left = pick([1, 1.5, 2.5, 3.5]);
      Object.assign(element, { left, right: left + (int(1, 61) + 0.5) / PAGE.charsPerInch });
    }
    if (chance(0.08)) element.spacing = pick([1.5, 2, 0.5, 3, 1.1]);
    if (chance(0.08)) element.spaceBefore = pick([0, 1, 2, 3, 0.5]);
    if (chance(0.05)) element.firstIndent = pick([-0.1, 0.5, -0.5, 1]);
    if (chance(0.05)) element.align = pick(["left", "center", "right"] as const);
    if (chance(0.05)) element.caps = chance(0.5);
    // Rarely, values no layout dialog allows. Heights then do not only add up, and the short cuts must stand down.
    if (chance(0.01)) element.spacing = pick([0, -1, Number.NaN]);
    if (chance(0.01)) element.spaceBefore = pick([-1, -3, Number.NaN]);
    if (Object.keys(element).length) elements[type] = element;
  }
  if (extreme) {
    // A layout of extreme or fractional numbers. The page holds about `fit` lines of the main spacing, to within
    // the rounding of their sum, so the breaks fall where one line more or less is a matter of the last bit.
    const spacing = twistPick(SPACINGS), fit = twistInt(1, 30);
    const sum = summed(spacing, fit);
    let capacity: number, linesPerInch = 1;
    if (sum >= 2 ** 40) {
      capacity = twistPick([sum, beside(sum, -1), beside(sum, 1), fit * spacing, beside(fit * spacing, -1), sum + 1e24, sum / 2]);
    } else {
      capacity = Math.max(0, Math.round(sum) + twistPick([-1, 0, 0, 0, 1, 1, 2, 3]));
      linesPerInch = twistPick([1, 1, 6, 5.9, 7.3, 0.1, 1 / 3, 1e-3, 1e6, 6.000000000000001]);
    }
    const charsPerInch = twistPick([PAGE.charsPerInch, PAGE.charsPerInch, 1, 10, 12.5, 9.99, 0.3, 1e3, 1e-9]);
    options.page = { ...PAGE, top: 0, bottom: 0, height: capacity / linesPerInch + twistPick([0, 0, 0.4 / linesPerInch, 1e-7]), linesPerInch, charsPerInch };
    pageLines = Math.min(30, Math.max(2, sum < 2 ** 40 && capacity / spacing > 60 ? 54 : fit));
    const other = twistPick([spacing, spacing, 1, twistPick(SPACINGS)]);
    for (const type of PRINTING) {
      const element: Partial<ElementLayout> = { ...elements[type] };
      const main = type === "action" || type === "dialogue";
      if (main || twistChance(0.5)) element.spacing = main ? spacing : other;
      if (twistChance(0.3)) element.spaceBefore = twistPick([0, 0.5, 1 / 3, 1e-7, 1, 2.5, spacing, 1e24]);
      if (main ? twistChance(0.6) : twistChance(0.2)) {
        // Any width from 1 to 61 characters, the indents anywhere and the width a fraction over or under.
        const left = twistPick([0, 0.123456789, 1.5, 1e-9, -3, 1e9, 2.5]);
        const right = left + (twistInt(1, 61) + twistPick([0, 0.5, 0.999999, 1e-7, -1e-7])) / charsPerInch;
        if (right > left) Object.assign(element, { left, right });
      }
      if (twistChance(0.2)) element.firstIndent = twistPick([0, 0.1, -0.1, 0.5, -0.5, 1 / 3, 1e9, -1e9, 60 / charsPerInch, 1 / charsPerInch]);
      // Still a layout whose heights only add up: the short cuts are in play.
      if (!(element.spacing === undefined || element.spacing > 0)) delete element.spacing;
      if (!(element.spaceBefore === undefined || element.spaceBefore >= 0)) delete element.spaceBefore;
      if (Object.keys(element).length) elements[type] = element;
    }
  }
  if (Object.keys(elements).length) options.elements = elements;
  const cpi = (options.page ?? PAGE).charsPerInch;
  const widthOf = (type: ElementType) => {
    const element = { ...ELEMENT_LAYOUT[type], ...elements[type] };
    // No wider than a standard action line, for sizing text: a line of a million characters is one line.
    return Math.min(61, Math.max(1, Math.floor((element.right - element.left) * cpi + 1e-6) || 1));
  };

  // ----- Text -----
  const softReturns = pick([0, 0, 0.02, 0.1, 0.35]);
  const picked = pick(["prose", "prose", "prose", "odd", "noStops", "dense", "spaces", "wide"] as const);
  // The odd seeds are the scripts with wide characters. The even seeds are what they were before these were added.
  const flavor = seed % 2 ? (["mixed", "cjk", "wideOdd", "wideTail"] as const)[(seed >> 1) % 4]! : picked;
  const word = () => {
    if (flavor === "mixed") return chance(0.25) ? pick(WIDE_WORDS) : chance(0.03) ? pick(ODD_WORDS) : pick(WORDS);
    if (flavor === "cjk") return chance(0.85) ? pick(WIDE_WORDS) : chance(0.3) ? pick(WIDE_ODD) : pick(WORDS);
    if (flavor === "wideOdd") return chance(0.35) ? pick(WIDE_ODD) : chance(0.4) ? pick(WIDE_WORDS) : chance(0.2) ? pick(ODD_WORDS) : pick(WORDS);
    if (flavor === "wide" && chance(0.3)) return pick(WIDE_WORDS);
    if (flavor === "wide" && chance(0.02)) return pick(WIDE_WORDS);
    if (chance(flavor === "odd" ? 0.25 : 0.03)) return pick(ODD_WORDS);
    return pick(WORDS);
  };
  /** About `chars` characters of sentences. */
  const text = (chars: number): string => {
    let out = "";
    while (out.length < chars) {
      let sentence = word();
      sentence = sentence[0]!.toUpperCase() + sentence.slice(1);
      for (let k = int(0, flavor === "dense" ? 2 : 13); k > 0; k--) sentence += (flavor === "cjk" && chance(0.7) ? "" : chance(softReturns / 3) ? "\n" : " ") + word();
      if (flavor === "cjk" && chance(0.5)) sentence += pick(WIDE_STOPS);
      else if (flavor !== "noStops") sentence += pick(STOPS);
      const gap = flavor === "cjk" && chance(0.4) ? "" : chance(softReturns) ? pick(["\n", "\n", " \n", "\n\n"]) : flavor === "spaces" && chance(0.3) ? " ".repeat(int(2, 90)) : chance(0.1) ? "  " : " ";
      out += sentence + gap;
    }
    // The one wide character lies past everything that has to be passed over to reach it.
    if (flavor === "wideTail" && chance(0.8)) out = `${out.trimEnd()} ${pick(WIDE_WORDS)}${chance(0.5) ? "." : ""} `;
    return chance(0.7) ? out.trimEnd() : out;
  };
  /** Text cut into runs: one, a few, or one every few words, some marked, with a note here and there. */
  const runs = (content: string): Run[] => {
    const every = pick([Infinity, Infinity, 400, 60, 12]);
    const out: Run[] = [];
    for (let at = 0; at < content.length; ) {
      const size = every === Infinity ? content.length : int(1, every);
      const run: Run = { text: content.slice(at, at + size) };
      if (chance(0.3)) run[pick(["bold", "italic", "underline", "strikeout"] as const)] = true;
      if (chance(0.04)) run.allCaps = true;
      if (chance(0.03)) run.fdx = { Color: "#FF0000" };
      out.push(run);
      if (chance(0.03)) out.push({ text: pick(["a note", " note ", ""]), note: true });
      at += size;
    }
    if (chance(0.03)) out.unshift({ text: "lead", note: true });
    return out.length ? out : [{ text: "" }];
  };

  // ----- Paragraphs -----
  const paragraphs: Paragraph[] = [];
  let n = 0;
  const id = () => `p${n++}`;
  const add = (type: ElementType, content: string, extra: Partial<Paragraph> = {}) => {
    const paragraph: Paragraph = { id: id(), type, runs: runs(content), ...extra };
    if (type === "sceneHeading") paragraph.sceneId = paragraph.id;
    if (chance(0.02)) paragraph.startsNewPage = true;
    if (chance(0.03)) paragraph.alignment = pick(["Center", "Right", "Left"]);
    if (chance(0.03)) paragraph.fdx = { attrs: pick([[["Spacing", "1.5"]], [["SpaceBefore", "24"]], [["LeftIndent", "2.00"], ["RightIndent", "4.00"]], [["FirstIndent", "0.50"]], [["Spacing", "2"], ["SpaceBefore", "0"]]] as [string, string][][]) };
    paragraphs.push(paragraph);
    return paragraph;
  };
  /** Text that wraps to about `lines` lines of an element. */
  // A wide character fills two columns, so text with many of them needs fewer characters for as many lines.
  const fill = flavor === "cjk" ? 0.45 : flavor === "mixed" || flavor === "wideOdd" ? 0.65 : 0.8;
  const sized = (type: ElementType, lines: number) => text(Math.max(1, Math.round(lines * widthOf(type) * fill)));
  // How tall a long paragraph is, in pages. The other engine's time grows with the cube of this.
  const tall = () => Math.round(pageLines * pick([1.2, 2, 3, 3, 5, 8]) * (pageLines < 54 ? 1 : 0.5));
  const short = () => int(1, chance(0.15) ? Math.max(2, pageLines) : 6);
  const cue = () => pick(["NELL", "BOB", "NELL (V.O.)", "MR. O'HARA", "BOB (CONT'D)", "nell"]);
  const speech = (dual?: { block: string; side: 1 | 2 }, long = 0) => {
    const extra = dual ? { dual } : {};
    add("character", cue(), extra);
    const parts = int(1, chance(0.1) ? 9 : 3);
    const longPart = long ? int(0, parts - 1) : -1;
    for (let k = 0; k < parts; k++) {
      if (chance(0.3)) add("parenthetical", chance(0.05) && long ? sized("parenthetical", long) : pick(["(quietly)", "(beat)", "(to Bob, without looking up from the stove)"]), extra);
      add(chance(0.08) ? "lyrics" : "dialogue", sized("dialogue", k === longPart ? long : short()), extra);
    }
  };
  const heading = () => add("sceneHeading", `INT. ROOM ${n} - ${pick(["DAY", "NIGHT"])}`);

  const kind = pick(["giant", "giant", "speech", "speech", "ordinary", "ordinary", "dual", "many"] as const);
  if (kind === "giant") {
    // One paragraph of many pages, of any element, with or without company.
    if (chance(0.7)) heading();
    if (chance(0.3)) add("action", sized("action", short()));
    const type = chance(0.6) ? pick(["action", "dialogue"] as ElementType[]) : pick(PRINTING);
    if (type === "dialogue" && chance(0.8)) add("character", cue());
    add(type, sized(type, tall()));
    if (chance(0.3)) add("transition", "CUT TO:");
    if (chance(0.4)) add("action", sized("action", short()));
    if (chance(0.2)) { heading(); add("action", sized("action", tall())); }
  } else if (kind === "speech") {
    heading();
    if (chance(0.5)) add("action", sized("action", short()));
    speech(undefined, tall());
    if (chance(0.5)) speech(undefined, chance(0.5) ? tall() : 0);
    if (chance(0.3)) add("transition", "CUT TO:");
  } else if (kind === "dual") {
    heading();
    for (let b = int(1, 3); b > 0; b--) {
      const block = id();
      speech({ block, side: 1 }, chance(0.6) ? tall() : 0);
      speech({ block, side: 2 }, chance(0.4) ? tall() : 0);
      if (chance(0.5)) add("action", sized("action", short()));
    }
  } else if (kind === "many") {
    // A speech of many short paragraphs, and a run of transitions and headings that chain together.
    heading();
    add("character", cue());
    for (let k = int(20, 120); k > 0; k--) add(chance(0.2) ? "parenthetical" : "dialogue", sized("dialogue", int(1, 3)));
    for (let k = int(0, 12); k > 0; k--) add(pick(["transition", "sceneHeading", "shot"] as ElementType[]), "CUT TO:");
    add("action", sized("action", tall()));
  } else {
    for (let s = int(2, 8); s > 0; s--) {
      if (chance(0.1)) add("newAct", "ACT ONE");
      if (chance(0.1)) add("section", "Act");
      heading();
      if (chance(0.15)) add("synopsis", "Card text.");
      for (let b = int(1, 7); b > 0; b--) {
        const roll = next();
        if (roll < 0.35) add("action", sized("action", chance(0.12) ? tall() : short()));
        else if (roll < 0.7) speech(undefined, chance(0.12) ? tall() : 0);
        else if (roll < 0.8) { const block = id(); speech({ block, side: 1 }, chance(0.3) ? tall() : 0); speech({ block, side: 2 }); }
        else if (roll < 0.88) add("transition", pick(["CUT TO:", "SMASH CUT TO:", "FADE OUT."]));
        else if (roll < 0.94) add(pick(["shot", "general", "castList", "lyrics", "endOfAct", "note"] as ElementType[]), sized("action", short()));
        else add(pick(PRINTING), sized("action", short()));
      }
    }
  }
  const script: Script = { titlePage: [], paragraphs };
  if (chance(0.06)) script.template = pick(["oneHourDrama", "multiCamera", "stage"] as const);
  const made = { script, options, relock: chance(0.4), edit: chance(0.6) };
  // One wide character in a long paragraph that is otherwise plain: near its start, where the pages after it wrap
  // by index alone, near its end, where every page before it counts columns, or anywhere.
  if (flavor !== "wide" && twistChance(0.15)) {
    const length = (paragraph: Paragraph) => paragraph.runs.reduce((sum, run) => sum + (run.note ? 0 : run.text.length), 0);
    const longest = paragraphs.reduce((best, paragraph) => (length(paragraph) > length(best) ? paragraph : best), paragraphs[0]!);
    for (let k = twistPick([1, 1, 1, 2]); k > 0; k--) {
      const where = twistPick(["start", "end", "anywhere"] as const), size = length(longest), near = twistInt(0, 150);
      let at = where === "start" ? Math.min(size, near) : where === "end" ? Math.max(0, size - near) : twistInt(0, size);
      const wide = twistPick(LONE_WIDE);
      for (const run of longest.runs) {
        if (run.note) continue;
        if (at <= run.text.length) {
          run.text = run.text.slice(0, at) + wide + run.text.slice(at);
          break;
        }
        at -= run.text.length;
      }
    }
  }
  return made;
}

/** Changes a script the way a writer does between locking pages and printing: text added, cut and removed. */
function edit(script: Script, seed: number): void {
  const next = random(seed ^ 0x5eed);
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  for (let k = int(1, 4); k > 0 && script.paragraphs.length > 1; k--) {
    const i = int(0, script.paragraphs.length - 1), paragraph = script.paragraphs[i]!, run = paragraph.runs[int(0, paragraph.runs.length - 1)]!;
    const roll = next();
    if (roll < 0.3) run.text = `New words go in here. ${run.text}`;
    else if (roll < 0.55) run.text = run.text.slice(int(0, Math.min(run.text.length, 40)));
    else if (roll < 0.7) run.text = run.text.slice(0, int(0, run.text.length));
    else if (roll < 0.85) script.paragraphs.splice(i, 1);
    else script.paragraphs.splice(i, 0, { id: `new${k}`, type: "action", runs: [{ text: "A new paragraph. It has two sentences." }] });
  }
}

/** Locks at places no pagination made: any paragraph, any offset, in script order. */
function wildLocks(script: Script, seed: number): PageLock[] {
  const next = random(seed ^ 0x10c5);
  const points: { i: number; offset: number }[] = [];
  for (let k = 1 + Math.floor(next() * 12); k > 0; k--) {
    const i = Math.floor(next() * script.paragraphs.length);
    const length = script.paragraphs[i]!.runs.reduce((sum, run) => sum + run.text.length, 0);
    points.push({ i, offset: next() < 0.3 ? 0 : Math.floor(next() * (length + 2)) });
  }
  points.sort((a, b) => a.i - b.i || a.offset - b.offset);
  const first = script.paragraphs[0]!;
  return [{ number: "1", paragraphId: first.id, offset: 0 }, ...points.map(({ i, offset }, k) => ({ number: String(k + 2), paragraphId: script.paragraphs[i]!.id, offset }))];
}

/** Everything paginate returned, as text. Numbers JSON would blur (NaN, infinities, -0) are spelled out. */
function canon(pagination: Pagination): string {
  return JSON.stringify(pagination, (_key, value) => {
    if (value instanceof Map) return [...value];
    if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) return `number ${Object.is(value, -0) ? "-0" : value}`;
    return value;
  });
}

type Paginate = typeof paginate;
function run(engine: Paginate, script: Script, options: PaginationOptions): { text: string; pagination?: Pagination } {
  try {
    const pagination = engine(script, options);
    return { text: canon(pagination), pagination };
  } catch (error) {
    return { text: `threw ${(error as Error).message}` };
  }
}

/** Where two outputs first part, for a failure message. */
function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at character ${i}:\n  this checkout: ${a.slice(Math.max(0, i - 200), i + 200)}\n  other checkout: ${b.slice(Math.max(0, i - 200), i + 200)}`;
}

test("generated scripts paginate exactly as they do in another checkout of the engine", { skip: oracleRoot ? false : "set PAGINATION_ORACLE to another checkout", timeout: 3 * 60 * 60 * 1000 }, async () => {
  const other = await import(pathToFileURL(resolve(oracleRoot!, "packages/engine/src/index.ts")).href) as { paginate: Paginate };
  assert.notEqual(other.paginate, paginate, "PAGINATION_ORACLE is this checkout");
  let paginations = 0, pages = 0, tallest = 0, locked = 0, ours = 0, theirs = 0, wideScripts = 0, wideLong = 0, widePages = 0;
  const check = (seed: number, what: string, script: Script, options: PaginationOptions) => {
    let started = performance.now();
    const got = run(paginate, script, options);
    const mine = performance.now() - started;
    started = performance.now();
    const want = run(other.paginate, script, options);
    const its = performance.now() - started;
    ours += mine;
    theirs += its;
    if (mine >= slow || its >= slow) console.log(`seed ${seed} (${what}): this checkout ${Math.round(mine)} ms, the other ${Math.round(its)} ms`);
    if (got.text !== want.text) {
      assert.fail(`seed ${seed} (${what}) paginates differently; rerun with PAGINATION_SEEDS=${seed}:1\noptions ${JSON.stringify(options)}\n${firstDifference(got.text, want.text)}`);
    }
    paginations++;
    return want.pagination;
  };
  for (let seed = firstSeed; seed < firstSeed + seedCount; seed++) {
    const { script, options, relock, edit: edited } = make(seed);
    const flow = check(seed, "flow", script, options);
    if (!flow) continue;
    pages += flow.pages.length;
    // A long paragraph with wide characters: one that prints on three pages or more.
    let most = 0;
    for (const paragraph of script.paragraphs) {
      const on = flow.pages.filter((page) => page.lines.some((line) => line.paragraphId === paragraph.id));
      const lines = on.reduce((sum, page) => sum + page.lines.filter((line) => line.paragraphId === paragraph.id).length, 0);
      tallest = Math.max(tallest, lines);
      if (paragraph.runs.some((run) => !run.note && WIDE.test(run.text))) most = Math.max(most, on.length);
    }
    if (most) wideScripts++;
    if (most >= 3) wideLong++;
    widePages = Math.max(widePages, most);
    if (!relock) continue;
    // Pages locked where they fell, then the script changed; and pages locked anywhere at all.
    const locks = locksFromPagination(flow);
    check(seed, "locked, unchanged", script, { ...options, locks });
    if (edited) {
      const changed = structuredClone(script);
      edit(changed, seed);
      check(seed, "locked, then edited", changed, { ...options, locks });
    }
    check(seed, "locked anywhere", script, { ...options, locks: wildLocks(script, seed) });
    locked++;
  }
  console.log(`seeds ${firstSeed} to ${firstSeed + seedCount - 1}: ${paginations} paginations the same (${locked} scripts with locked pages), ${pages} pages, longest paragraph ${tallest} lines; `
    + `${wideScripts} scripts with wide characters, ${wideLong} of them with a paragraph of wide characters on three pages or more (the longest on ${widePages}); `
    + `this checkout ${Math.round(ours)} ms, the other ${Math.round(theirs)} ms`);
});

// Whether lines fit on a page is decided in floating point: the engine adds their heights one at a time and compares
// the sum with the page. A short cut that works the same question out another way (so many lines times the spacing)
// can round differently and move a break. These layouts sit on that edge: a page as tall as the sum of some lines
// of a spacing, or the double beside it, or their product, with paragraphs of a line fewer, as many, and a few more.
test("layouts at the edge of rounding paginate exactly as they do in another checkout of the engine", { skip: oracleRoot ? false : "set PAGINATION_ORACLE to another checkout", timeout: 60 * 60 * 1000 }, async () => {
  const other = await import(pathToFileURL(resolve(oracleRoot!, "packages/engine/src/index.ts")).href) as { paginate: Paginate };
  let cases = 0, split = 0;
  const check = (label: string, script: Script, options: PaginationOptions) => {
    const got = run(paginate, script, options), want = run(other.paginate, script, options);
    if (got.text !== want.text) assert.fail(`${label} paginates differently\noptions ${JSON.stringify(options)}\n${firstDifference(got.text, want.text)}`);
    cases++;
    if ((want.pagination?.pages.length ?? 0) > 1) split++;
  };
  const action = (text: string): Script => ({ titlePage: [], paragraphs: [{ id: "p0", type: "action", runs: [{ text }] }] });
  const speech = (text: string): Script => ({ titlePage: [], paragraphs: [{ id: "c", type: "character", runs: [{ text: "N" }] }, { id: "p0", type: "dialogue", runs: [{ text }] }] });

  // The case a reviewer found: five lines of 1e24 on a page of 4.999999999999999e24 fit when added up, and do not
  // when multiplied.
  check("five lines of 1e24", action("x-".repeat(5)), {
    breakAtSentences: false, elements: { action: { left: 0, right: 1, spacing: 1e24 } },
    page: { ...PAGE, height: 4.999999999999999e24, top: 0, bottom: 0, linesPerInch: 1, charsPerInch: 1 },
  });

  // The same with a wide character on each line, so that columns are counted and not characters: U+A000 is wide
  // but not tall, and with its hanging hyphen a line of one column holds three, the most the count allows.
  check("five lines of 1e24 with a wide character on each", action("\uA000-".repeat(5)), {
    breakAtSentences: false, elements: { action: { left: 0, right: 1, spacing: 1e24 } },
    page: { ...PAGE, height: 4.999999999999999e24, top: 0, bottom: 0, linesPerInch: 1, charsPerInch: 1 },
  });

  for (const spacing of [...SPACINGS, 1, 1.5, 2, 3, 0.5]) {
    for (const fit of [1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 15, 20, 27, 30]) {
      const sum = summed(spacing, fit), product = fit * spacing;
      const heights = sum >= 2 ** 40
        ? [sum, beside(sum, -1), beside(sum, 1), product, beside(product, -1), beside(product, 1)]
        : [-1, 0, 1, 2, 3].map((more) => Math.max(0, Math.floor(sum) + more));
      for (const height of new Set(heights)) {
        const page = { ...PAGE, height, top: 0, bottom: 0, linesPerInch: 1, charsPerInch: 1 };
        for (const lines of new Set([fit - 1, fit, fit + 1, fit + 2, fit + 3, 2 * fit + 1].filter((n) => n >= 1))) {
          // One character and a hanging hyphen to a line, the same with a wide character, a word to a line, a return
          // to a line, and returns alone.
          for (const text of ["x-".repeat(lines), "\uA000-".repeat(lines), "x ".repeat(lines).trimEnd(), "a\n".repeat(lines - 1) + "a", "\n".repeat(lines - 1)]) {
            for (const breakAtSentences of [true, false]) {
              const label = `spacing ${spacing}, page ${height}, ${JSON.stringify(text)}, breakAtSentences ${breakAtSentences}`;
              check(`${label}, action`, action(text), { breakAtSentences, page, elements: { action: { left: 0, right: 1, spacing } } });
              check(`${label}, speech`, speech(text), { breakAtSentences, page, elements: { dialogue: { left: 0, right: 1, spacing } } });
              check(`${label}, speech, scene continueds`, speech(text), { breakAtSentences, sceneContinueds: true, page, elements: { dialogue: { left: 0, right: 1, spacing }, character: { left: 0, right: 3, spacing } } });
            }
          }
        }
      }
    }
  }
  console.log(`${cases} layouts at the edge of rounding the same, ${split} of them over more than one page`);
  assert.ok(cases > 100_000 && split > 20_000, `${cases} cases, ${split} over more than one page`);
});
