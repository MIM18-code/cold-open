// Reports over a script: characters, scenes, locations, statistics, the cast list, sides, character rename
// planning and CSV output. Everything here is pure and works on the plain Script. Pass one Pagination to
// several reports so a long script is laid out once.
import type { ScreenplayDoc } from "./doc.ts";
import { applyEditDelta } from "./bulk-text.ts";
import {
  type Pagination, formatEighths, paginate, sceneEighths,
} from "./pagination.ts";
import {
  type ElementType, NON_PRINTING, type Paragraph, type Scene, type Script, scenesOf,
} from "./model.ts";
import { replaceParentheticals, replaceTrailingContd, searchContd, trimQuotes } from "./cue-text.ts";
import { isOmitted } from "./revisions.ts";

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

export function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0;
}

/** A paragraph's text without inline [[notes]], which never print. */
export function visibleText(paragraph: Paragraph): string {
  return paragraph.runs.filter((run) => !run.note).map((run) => run.text).join("");
}

/** "ROBERT (V.O.)", "Robert (CONT'D)" and "ROBERT ^" all name ROBERT. An accent typed as its own character makes no other name. */
export function characterName(cue: string): string {
  const name = replaceTrailingContd(replaceParentheticals(cue, " ").replace(/\^/g, " "), " ").replace(/\s+/g, " ").trim();
  return trimQuotes(name).toUpperCase().normalize("NFC");
}

/** The character a cue names, as every report counts it: characterName of the cue without its inline notes. */
export function cueCharacter(cue: Paragraph): string {
  return characterName(visibleText(cue));
}

/** Where the cue's name ends, so (V.O.) and (CONT'D) stay put when the name is replaced. */
function cueNameRange(cue: string): [number, number] {
  const open = cue.indexOf("(");
  const contd = searchContd(cue);
  const stops = [open, contd, cue.indexOf("^")].filter((i) => i >= 0);
  const end = stops.length ? Math.min(...stops) : cue.length;
  const head = cue.slice(0, end);
  return [head.length - head.trimStart().length, head.trimEnd().length];
}

export interface HeadingParts {
  setting: "INT" | "EXT" | "INT/EXT" | "";
  location: string;
  timeOfDay: string;
}

const SETTING = /^\s*(?:(INT\.?\s*\/\s*EXT\.?|EXT\.?\s*\/\s*INT\.?|INT\/EXT\.?|I\/E\.?)|(INT\.?)|(EXT\.?|EST\.?))(?=[\s.-]|$)\s*[.\s-]*/i;

/** Split "INT. KITCHEN - NIGHT" into setting, location and time of day. Headings without INT/EXT keep the whole text as location. */
export function parseHeading(heading: string): HeadingParts {
  let text = heading.trim().replace(/^#?\d+[A-Z]?[.)]?\s+(?=\S)/, "");
  let setting: HeadingParts["setting"] = "";
  const found = text.match(SETTING);
  if (found) {
    setting = found[1] ? "INT/EXT" : found[2] ? "INT" : "EXT";
    text = text.slice(found[0].length);
  }
  text = replaceParentheticals(text, " ").replace(/\s+/g, " ").trim();
  const split = text.match(/^(.*\S)\s+[-–—]{1,2}\s+([^-–—]+)$/);
  const location = trimQuotes(split ? split[1]! : text).trim().toUpperCase();
  const timeOfDay = split ? split[2]!.trim().toUpperCase() : "";
  return { setting, location, timeOfDay };
}

function sceneLabel(number: string | undefined, index: number): string {
  return number?.trim() ? number.trim() : String(index + 1);
}

function pageNumber(pagination: Pagination | null, paragraphId: string): string {
  const at = pagination?.positions.get(paragraphId);
  return pagination && at ? pagination.pages[at.page]?.number ?? "" : "";
}

// ---------- characters ----------

/** Another name for a character → the name they go by (DANA REYES → DANA), as characterName gives them. The app keeps these. */
export type OtherNames = ReadonlyMap<string, string>;

const NO_OTHER_NAMES: OtherNames = new Map();

/** The name a character goes by. */
export const goesBy = (names: OtherNames, name: string): string => names.get(name.normalize("NFC")) ?? name.normalize("NFC");

/** Characters said to be in a scene without a line, given its heading and who speaks there. */
export function silentIn(heading: Paragraph | undefined, speaking: readonly string[], names: OtherNames = NO_OTHER_NAMES): string[] {
  const found = Object.entries(heading?.silentCast ?? {}).flatMap(([name, there]) => there ? [goesBy(names, name)] : []);
  return [...new Set(found)].filter((name) => !speaking.includes(name)).sort();
}

/** Characters said not to be in a scene its action names them in, given its heading and who speaks there. */
export function absentIn(heading: Paragraph | undefined, speaking: readonly string[], names: OtherNames = NO_OTHER_NAMES): string[] {
  const there = new Set([...speaking, ...silentIn(heading, speaking, names)]);
  const found = Object.entries(heading?.silentCast ?? {}).flatMap(([name, said]) => said ? [] : [goesBy(names, name)]);
  return [...new Set(found)].filter((name) => !there.has(name)).sort();
}

export interface CharacterRow {
  /** Normalized name: no extensions, upper case. */
  name: string;
  /** False for a character who is named in action but never has a cue. */
  speaking: boolean;
  /** Scenes the character is in: a cue, or the name in action. */
  scenes: number;
  /** Scenes where the character speaks. */
  dialogueScenes: number;
  speeches: number;
  /** Words of dialogue and lyrics, not parentheticals. */
  words: number;
  /** Scene numbers as printed (or counted when unnumbered). Empty when the character never appears inside a scene. */
  firstScene: string;
  lastScene: string;
  firstPage: string;
  lastPage: string;
  /** Distinct pages the character speaks or is named on. */
  pages: number;
  /** The paragraph to reveal for this row: the first cue, or where the name first appears. */
  firstParagraphId: string;
  lastParagraphId: string;
}

interface Sighting {
  /** Index into the scene list, or -1 before the first scene heading. */
  scene: number;
  paragraphId: string;
}

/** Words that open or close an ALL CAPS stretch in action without belonging to a name. */
const NAME_FILLER = new Set(["A", "AN", "THE", "AND", "OR", "BUT", "AS", "AT", "IN", "ON", "OF", "TO", "FROM", "WITH", "BY", "THEN", "WHEN"]);
const AGE = /^\s*(?:\(\s*(?:\d|early|mid|late|teens|twenties|thirties|forties|fifties|sixties)|,\s*\d{1,3}s?\b)/i;

/** An ALL CAPS name of up to three words, which may open with a title ("DR. PARK") so the title is not cut off. */
const INTRODUCED = /(?:(?:DR|MR|MRS|MS|ST|SGT|LT|CPT|CAPT|COL|GEN|PROF|FR|REV)\. )?[A-Z][A-Z'’-]+(?: [A-Z][A-Z'’-]+){0,2}/g;

/** ALL CAPS names with an age or age range after them ("NELL (40s)"): the convention for introducing a character. */
function introducedNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(INTRODUCED)) {
    if (!AGE.test(text.slice(match.index + match[0].length))) continue;
    const words = match[0].split(" ");
    while (words.length && NAME_FILLER.has(words[0]!)) words.shift();
    while (words.length && NAME_FILLER.has(words.at(-1)!)) words.pop();
    const name = words.join(" ");
    if (name.replace(/[^A-Z]/g, "").length >= 2) names.push(name);
  }
  return names;
}

export interface Mention {
  from: number;
  to: number;
  /** "caps" for ROBERT, "proper" for Robert or a name in letters without capitals. Lower case matches are not mentions of a character. */
  style: "caps" | "proper";
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Kept apart from the name in findMentions: a pattern with these letter classes in it is slow to compile for each name.
// An accent after the last letter makes it another letter, so JOSE is not in JOSÉ however the É is stored.
const WORD_BEFORE = /[\p{L}\p{M}\p{N}_-]$/iu, WORD_AFTER = /^[\p{L}\p{M}\p{N}_-]/iu;

// Chinese, Japanese, Thai and other writing without spaces between words. The word list built into the browser finds where they end.
const UNSPACED = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}]/u;
let segmenter: Intl.Segmenter | undefined;
/** Whether a word starts at a place in a text, next to a letter of such writing. */
function wordStarts(text: string, at: number, letter: string): boolean {
  if (!UNSPACED.test(letter) || typeof Intl.Segmenter !== "function") return false;
  segmenter ??= new Intl.Segmenter("und", { granularity: "word" });
  return segmenter.segment(text).containing(at)?.index === at;
}

/** Text with each accented letter as one character, and where each of its code units, and its end, was in the text. */
function composed(text: string): { text: string; at: (index: number) => number } {
  if (text.normalize("NFC") === text) return { text, at: (index) => index };
  const starts: number[] = [];
  let out = "";
  // A letter with its accents, or the parts of a Korean syllable.
  for (const { 0: part, index } of text.matchAll(/[^\p{M}\u1160-\u11ff][\p{M}\u1160-\u11ff]*|[^]/gu)) {
    const whole = part.normalize("NFC");
    for (let k = 0; k < whole.length; k++) starts.push(index + (whole === part ? k : 0));
    out += whole;
  }
  return { text: out, at: (index) => starts[index] ?? text.length };
}

/**
 * Whole-word, case-aware mentions of a name in text. A name of one character that runs into other letters is skipped
 * in writing without spaces: 李 is also the start of 李明.
 */
export function findMentions(source: string, name: string): Mention[] {
  name = name.normalize("NFC");
  const { text, at } = composed(source);
  if (!name.trim() || !text.toLowerCase().includes(name.toLowerCase())) return [];
  const pattern = new RegExp(escapeRegExp(name).replace(/\s+/g, "\\s+"), "giu");
  const found: Mention[] = [];
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const word = match[0], end = match.index + word.length;
    // Two code units either side hold the whole character there.
    const before = WORD_BEFORE.exec(text.slice(Math.max(0, match.index - 2), match.index))?.[0], after = WORD_AFTER.exec(text.slice(end, end + 2))?.[0];
    const single = [...word].length === 1;
    if (before && (single || !wordStarts(text, match.index, before)) || after && (single || !wordStarts(text, end, after))) {
      // On by a whole character: from the middle of one the search would step back to its start and never end.
      pattern.lastIndex = match.index + (text.codePointAt(match.index)! > 0xffff ? 2 : 1);
      continue;
    }
    const caps = word === word.toUpperCase() && word !== word.toLowerCase();
    const first = word[0]!, from = at(match.index), to = at(end);
    if (caps) found.push({ from, to, style: "caps" });
    // Hebrew, Arabic, Chinese and other letters without capitals are written one way everywhere.
    else if (first !== first.toLowerCase() || (word === word.toUpperCase() && /\p{L}/u.test(word))) found.push({ from, to, style: "proper" });
  }
  return found;
}

/** Lower case inside a sentence, and still part of a name: "the Man" is The Man. */
const ARTICLES = /(?<![\p{L}\p{N}_-])(?:a|an|the)(?![\p{L}\p{N}_-])/giu;
/** MAYA & DEREK: two people on one cue. */
const TOGETHER = /[&+/,]|\band\b/i;

/** "Will Sam be there?" and "May Sam come in?" ask about Sam. "Will Reyes, is that you?" and "Will Reyes is here?" name Will. */
const ASKING = /(?:^|[.!?…:;"“”'‘’(—–\u0001-]\s*)(?:will|may)$/i, ASKED = /^\s+(?!(?:is|was|has|had|does|did)\b)[^\s,.!?…][^.!?…]*\?/i;

/**
 * Longer names with this one in them that have cues of their own and are someone else: COP #2 when COP is renamed.
 * DANA'S MOTHER is someone else too, but her name is about DANA and follows it.
 */
export function longerNames(paragraphs: readonly Paragraph[], name: string, names: OtherNames = NO_OTHER_NAMES): string[] {
  const cues = new Set(paragraphs.flatMap((p) => p.type === "character" ? [cueCharacter(p)] : []));
  return [...cues].filter((cue) => cue !== name && goesBy(names, cue) !== goesBy(names, name) && !TOGETHER.test(cue)
    && findMentions(cue, name).some(({ to }) => !/^['’]S\b/i.test(cue.slice(to))));
}

/**
 * What renaming `from` to `to` changes in a text. Words of the new name that stand beside the old one already go with it:
 * when DANA becomes Rose Reyes, a Dana Reyes is Rose Reyes, not Rose Reyes Reyes, and The Man becomes The Stranger. A
 * mention stays where the whole new name is there already, around it or next to it: a Dana Reyes when DANA becomes Dana
 * Reyes, or just Reyes. One inside a name in `others` stays too, because it is about someone else.
 */
export function renamedMentions(text: string, from: string, to: string, others: readonly string[] = []): Mention[] {
  const holds = (names: readonly Mention[], mention: Mention) => names.some((name) => name.from <= mention.from && name.to >= mention.to);
  let found = findMentions(text, from);
  if (found.length && others.length) {
    const theirs = others.flatMap((name) => findMentions(text, name));
    found = found.filter((mention) => !holds(theirs, mention));
  }
  if (!found.length) return found;
  const words = to.toUpperCase().split(" "), old = from.toUpperCase().split(" ");
  // The words the new name brings in front and behind: only THE and OLD when MAN becomes The Old Man.
  const at = words.findIndex((_, i) => old.every((word, k) => words[i + k] === word));
  const runs = (side: string[]) => side.flatMap((_, i) => [side.slice(0, i + 1).join(" "), side.slice(i).join(" ")]);
  // IN THE is no part of a name on its own, so THE MAN IN THE DOORWAY keeps it when he becomes the Man in Hat.
  const named = (run: string) => run.split(" ").some((word) => !NAME_FILLER.has(word));
  const front = runs(at < 0 ? words.slice(0, -1) : words.slice(0, at)).filter((run) => named(run) || /^(?:A|AN|THE)$/.test(run));
  const back = runs(at < 0 ? words.slice(1) : words.slice(at + old.length)).filter(named);
  // Where such words end, or start, in this text, with their other end.
  const ends = new Map<number, number>(), starts = new Map<number, number>();
  for (const run of front) for (const { from: start, to: end } of findMentions(text, run)) ends.set(end, Math.min(start, ends.get(end) ?? start));
  for (const run of back) for (const { from: start, to: end } of findMentions(text, run)) starts.set(start, Math.max(end, starts.get(start) ?? end));
  for (const { 0: word, index } of text.matchAll(ARTICLES)) if (front.includes(word.toUpperCase()) && !ends.has(index + word.length)) ends.set(index + word.length, index);
  const whole = findMentions(text, to), wholeEnds = new Set(whole.map((name) => name.to)), wholeStarts = new Set(whole.map((name) => name.from));
  const changed: Mention[] = [];
  for (const mention of found) {
    let left = mention.from, right = mention.to;
    while (/\s/.test(text[left - 1] ?? "")) left--;
    while (/\s/.test(text[right] ?? "")) right++;
    const isLeft = left < mention.from && !(ASKING.test(text.slice(0, left)) && ASKED.test(text.slice(mention.to))), isRight = right > mention.to;
    if (holds(whole, mention) || isLeft && wholeEnds.has(left) || isRight && wholeStarts.has(right)) continue;
    const start = (isLeft ? ends.get(left) : undefined) ?? mention.from;
    // A word between two mentions goes with the first.
    changed.push({ ...mention, from: start < (changed.at(-1)?.to ?? 0) ? mention.from : start, to: isRight ? starts.get(right) ?? mention.to : mention.to });
  }
  return changed;
}

/**
 * The word a name starts with, bounded as findMentions bounds it, or "" when it is not plain letters and digits. A text
 * can only mention the name if one of its own words is this one, so most names need no search.
 */
function firstWord(name: string): string {
  return /^[\w-]+(?![\p{L}\p{N}_-])/u.exec(name)?.[0].toLowerCase() ?? "";
}

/** Titles stripped when checking whether an introduced full name in action matches a speaking cue. */
const NAME_TITLES: Readonly<Record<string, string>> = {
  CAPTAIN: "CPT", SERGEANT: "SGT", LIEUTENANT: "LT", COLONEL: "COL", GENERAL: "GEN", FATHER: "FR", REVEREND: "REV",
  MR: "MR", MRS: "MRS", MS: "MS", MISS: "MISS", DR: "DR", DOCTOR: "DR",
  PROF: "PROF", PROFESSOR: "PROF", REV: "REV", FR: "FR",
  SGT: "SGT", LT: "LT", CPT: "CPT", CAPT: "CPT", COL: "COL", GEN: "GEN", ST: "ST",
};

function splitTitle(name: string): { title: string | null; words: string[] } {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0]?.replace(/\.$/, "");
  const title = words.length > 1 && first ? NAME_TITLES[first] ?? null : null;
  return { title, words: title ? words.slice(1) : words };
}

/** Whether a speaking cue fits an action-line introduced name (same bare name, or leading/trailing word match). */
function cueFitsIntroduced(cue: string, introduced: string): boolean {
  const a = splitTitle(cue), b = splitTitle(introduced);
  if (a.title && b.title && a.title !== b.title) return false;
  if (!a.words.length || !b.words.length || a.words.join("").length < 2) return false;
  if (a.words.length > b.words.length) return false;
  if (a.words.length === b.words.length) return a.words.every((word, i) => word === b.words[i]);
  const starts = a.words.every((word, i) => word === b.words[i]);
  const ends = a.words.every((word, i) => word === b.words[b.words.length - a.words.length + i]);
  return starts || ends;
}
/** Paragraph types where a character can be named without speaking. */
const MENTION_TYPES: ReadonlySet<ElementType> = new Set(["action", "general", "shot"]);

interface CastSightings {
  scenes: Scene[];
  /** Every cue, by speaking character. */
  speakers: Map<string, { sightings: Sighting[]; speeches: number; words: number }>;
  /** Every character, speaking, introduced in action or in a scene without a line, with the action lines that name them. */
  named: Map<string, Sighting[]>;
  /** Scenes a character is said to be in who does not speak there, at the scene's heading. */
  confirmed: Map<string, Sighting[]>;
  /** Paragraph indexes by ID. */
  position: Map<string, number>;
}

/** Every ALL CAPS name with an age in action, once, where it first appears. */
function introductions(script: Script): { name: string; paragraphId: string }[] {
  const found = new Map<string, string>();
  for (const paragraph of script.paragraphs) {
    if (paragraph.type !== "action") continue;
    for (const name of introducedNames(visibleText(paragraph))) if (!found.has(name)) found.set(name, paragraph.id);
  }
  return [...found].map(([name, paragraphId]) => ({ name, paragraphId }));
}

/**
 * Introductions that may be a speaking character under a longer name: DANA REYES (30s) and the cue DANA. Only a
 * question to ask the writer. Relatives share a surname, so a match is never taken as the answer.
 */
export function introductionMatches(script: Script, names: OtherNames = NO_OTHER_NAMES): { name: string; character: string }[] {
  const cues = new Set(script.paragraphs.flatMap((p) => p.type === "character" ? [cueCharacter(p)] : []).filter(Boolean));
  return introductions(script).filter(({ name }) => !cues.has(name) && !names.has(name)).flatMap(({ name }) =>
    [...new Set([...cues].filter((cue) => cueFitsIntroduced(cue, name)).map((cue) => goesBy(names, cue)))].map((character) => ({ name, character })));
}

/** Where every character speaks or is named: what the character report and the presence chart both read. */
function castSightings(script: Script, otherNames: OtherNames, also: readonly string[] = []): CastSightings {
  const scenes = scenesOf(script.paragraphs);
  const sceneOfParagraph = new Map<string, number>();
  scenes.forEach((scene, index) => scene.paragraphIds.forEach((id) => sceneOfParagraph.set(id, index)));

  const speakers = new Map<string, { sightings: Sighting[]; speeches: number; words: number }>();
  const speaker = (name: string) => {
    let entry = speakers.get(name);
    if (!entry) speakers.set(name, (entry = { sightings: [], speeches: 0, words: 0 }));
    return entry;
  };
  const { paragraphs } = script;
  for (let i = 0; i < paragraphs.length; i++) {
    const cue = paragraphs[i]!;
    if (cue.type !== "character") continue;
    const name = goesBy(otherNames, cueCharacter(cue));
    if (!name) continue;
    const entry = speaker(name);
    entry.speeches++;
    entry.sightings.push({ scene: sceneOfParagraph.get(cue.id) ?? -1, paragraphId: cue.id });
    for (let j = i + 1; j < paragraphs.length; j++) {
      const line = paragraphs[j]!;
      if (line.type === "dialogue" || line.type === "lyrics") entry.words += countWords(visibleText(line));
      else if (line.type !== "parenthetical" && !NON_PRINTING.has(line.type)) break;
    }
  }

  // Names that appear in action: the speakers, plus anyone introduced in ALL CAPS with an age. Two names are one
  // person only when the writer said so (see introductionMatches).
  const position = new Map(paragraphs.map((p, index) => [p.id, index]));
  const introduced = new Map<string, number>();
  for (const { name, paragraphId } of introductions(script)) {
    const known = goesBy(otherNames, name);
    if (!speakers.has(known) && !introduced.has(known)) introduced.set(known, position.get(paragraphId)!);
  }
  const headings = scenes.map((scene) => paragraphs[scene.start]!);
  const silent = headings.map((heading) => silentIn(heading, [], otherNames));
  const named = new Map<string, Sighting[]>();
  for (const name of [...speakers.keys(), ...introduced.keys(), ...silent.flat(), ...also]) if (!named.has(name)) named.set(name, []);
  const others = new Map<string, string[]>();
  for (const [other, name] of otherNames) if (named.has(name)) others.set(name, [...others.get(name) ?? [], other]);
  const absent = headings.map(({ silentCast }) => silentCast && new Set(Object.entries(silentCast).flatMap(([name, there]) => there ? [] : [goesBy(otherNames, name)])));
  const byWord = new Map<string, Set<string>>();
  for (const name of named.keys()) for (const spelling of [name, ...others.get(name) ?? []]) {
    const word = firstWord(spelling);
    byWord.set(word, (byWord.get(word) ?? new Set()).add(name));
  }
  for (const paragraph of paragraphs) {
    if (!MENTION_TYPES.has(paragraph.type)) continue;
    const text = visibleText(paragraph);
    const lower = text.normalize("NFC").toLowerCase();
    // The long s and the Kelvin sign are the two letters that match a plain one (s, k) without being it.
    const possible = /[\u017F\u212A]/.test(text) ? named.keys()
      : new Set(["", ...lower.match(/[\p{L}\p{N}_-]+/gu) ?? []].flatMap((word) => [...byWord.get(word) ?? []]));
    const says = (name: string) => lower.includes(name.toLowerCase()) && findMentions(text, name).length > 0;
    const scene = sceneOfParagraph.get(paragraph.id) ?? -1;
    for (const name of possible) {
      // An introduced character exists from the line that introduces them.
      if (position.get(paragraph.id)! < (introduced.get(name) ?? 0)) continue;
      if (!says(name) && !others.get(name)?.some(says)) continue;
      if (absent[scene]?.has(name)) continue;
      named.get(name)!.push({ scene, paragraphId: paragraph.id });
    }
  }
  const confirmed = new Map<string, Sighting[]>();
  scenes.forEach(({ headingId }, scene) => {
    for (const name of silent[scene]!) {
      if (speakers.get(name)?.sightings.some((sighting) => sighting.scene === scene)) continue;
      confirmed.set(name, [...confirmed.get(name) ?? [], { scene, paragraphId: headingId }]);
    }
  });
  return { scenes, speakers, named, confirmed, position };
}

/**
 * One row per character, in order of first appearance: every speaker, then anyone introduced in ALL CAPS
 * in action who never speaks. Pages come from the pagination, which is computed when not given. Pass null to
 * leave the page fields empty and skip that work.
 */
export function characterReport(script: Script, pagination: Pagination | null = paginate(script), names: OtherNames = NO_OTHER_NAMES): CharacterRow[] {
  const { scenes, speakers, named, confirmed, position } = castSightings(script, names);
  const rows: CharacterRow[] = [];
  for (const [name, sightings] of named) {
    const spoken = speakers.get(name);
    const all = [...(spoken?.sightings ?? []), ...sightings, ...(confirmed.get(name) ?? [])].sort((a, b) => position.get(a.paragraphId)! - position.get(b.paragraphId)!);
    if (!all.length) continue;
    const first = all[0]!, last = all.at(-1)!;
    const pages = new Set(all.map((s) => pageNumber(pagination, s.paragraphId)).filter(Boolean));
    rows.push({
      name,
      speaking: !!spoken,
      scenes: new Set(all.filter((s) => s.scene >= 0).map((s) => s.scene)).size,
      dialogueScenes: new Set((spoken?.sightings ?? []).filter((s) => s.scene >= 0).map((s) => s.scene)).size,
      speeches: spoken?.speeches ?? 0,
      words: spoken?.words ?? 0,
      firstScene: first.scene >= 0 ? sceneLabel(scenes[first.scene]!.number, first.scene) : "",
      lastScene: last.scene >= 0 ? sceneLabel(scenes[last.scene]!.number, last.scene) : "",
      firstPage: pageNumber(pagination, first.paragraphId),
      lastPage: pageNumber(pagination, last.paragraphId),
      pages: pages.size,
      firstParagraphId: first.paragraphId,
      lastParagraphId: last.paragraphId,
    });
  }
  return rows.sort((a, b) => position.get(a.firstParagraphId)! - position.get(b.firstParagraphId)!);
}

export interface ScenePresence {
  sceneId: string;
  /** Speeches the character has in the scene: 0 when they are there without a line. */
  speeches: number;
  /** Why they count as being there: they speak, they are said to be there, or its action names them. */
  how: "speaks" | "confirmed" | "named";
}

export interface CharacterPresence {
  name: string;
  speeches: number;
  /** The scenes the character is in, in script order. */
  scenes: ScenePresence[];
}

/**
 * Which scenes each character is in, and how much they say there. Most speeches first, then most scenes, then
 * first appearance. Uses the character report's rules for who counts as present. `also` looks for names the script
 * gives no other sign are characters.
 */
export function characterPresence(script: Script, names: OtherNames = NO_OTHER_NAMES, also: readonly string[] = []): CharacterPresence[] {
  const { scenes, speakers, named, confirmed, position } = castSightings(script, names, also);
  const rows: { row: CharacterPresence; first: number }[] = [];
  for (const [name, mentions] of named) {
    const spoken = speakers.get(name);
    const found = new Map<number, number>();
    let first = Infinity;
    const note = (sighting: Sighting, speeches: number) => {
      if (sighting.scene < 0) return;
      found.set(sighting.scene, (found.get(sighting.scene) ?? 0) + speeches);
      first = Math.min(first, position.get(sighting.paragraphId)!);
    };
    for (const sighting of spoken?.sightings ?? []) note(sighting, 1);
    for (const sighting of mentions) note(sighting, 0);
    const put = new Set<number>();
    for (const sighting of confirmed.get(name) ?? []) (note(sighting, 0), put.add(sighting.scene));
    if (!found.size) continue;
    rows.push({ first, row: {
      name, speeches: spoken?.speeches ?? 0,
      scenes: [...found].sort(([a], [b]) => a - b).map(([scene, speeches]) => ({
        sceneId: scenes[scene]!.sceneId, speeches, how: speeches ? "speaks" as const : put.has(scene) ? "confirmed" as const : "named" as const,
      })),
    } });
  }
  return rows.sort((a, b) => b.row.speeches - a.row.speeches || b.row.scenes.length - a.row.scenes.length || a.first - b.first)
    .map(({ row }) => row);
}

export interface CastMember {
  name: string;
  speeches: number;
  /** Scene number where the character first speaks. */
  firstScene: string;
}

/** Speaking characters in order of first speech, as a cast page lists them. */
export function castList(script: Script, names: OtherNames = NO_OTHER_NAMES): CastMember[] {
  const members = new Map<string, CastMember>();
  const scenes = scenesOf(script.paragraphs);
  let scene = -1;
  for (const paragraph of script.paragraphs) {
    if (paragraph.type === "sceneHeading") scene++;
    if (paragraph.type !== "character") continue;
    const name = goesBy(names, cueCharacter(paragraph));
    if (!name) continue;
    const member = members.get(name);
    if (member) member.speeches++;
    else members.set(name, { name, speeches: 1, firstScene: scene >= 0 ? sceneLabel(scenes[scene]!.number, scene) : "" });
  }
  return [...members.values()];
}

// ---------- scenes ----------

export interface SceneRow {
  sceneId: string;
  headingId: string;
  index: number;
  /** Printed scene number, or the scene's position when the script is unnumbered. */
  number: string;
  heading: string;
  setting: HeadingParts["setting"];
  location: string;
  timeOfDay: string;
  /** Printed page number where the scene starts. */
  page: string;
  /** Length in eighths of a page. */
  eighths: number;
  /** "1 3/8" style. */
  length: string;
  /** Speaking characters in order of first cue. */
  characters: string[];
  /** Characters said to be in the scene without a line. */
  silent: string[];
  /** Words in the scene, not counting the heading. */
  words: number;
  omitted?: true;
}

export function sceneReport(script: Script, pagination: Pagination = paginate(script), names: OtherNames = NO_OTHER_NAMES): SceneRow[] {
  const eighths = sceneEighths(script, pagination);
  const byId = new Map(script.paragraphs.map((p) => [p.id, p]));
  return scenesOf(script.paragraphs).map((scene, index) => {
    const characters: string[] = [];
    let words = 0;
    for (const id of scene.paragraphIds.slice(1)) {
      const paragraph = byId.get(id)!;
      if (NON_PRINTING.has(paragraph.type)) continue;
      words += countWords(visibleText(paragraph));
      if (paragraph.type === "character") {
        const name = goesBy(names, cueCharacter(paragraph));
        if (name && !characters.includes(name)) characters.push(name);
      }
    }
    const length = eighths.get(scene.sceneId) ?? 0;
    return {
      sceneId: scene.sceneId,
      headingId: scene.headingId,
      index,
      number: sceneLabel(scene.number, index),
      heading: scene.heading,
      ...parseHeading(scene.heading),
      page: pageNumber(pagination, scene.headingId),
      eighths: length,
      length: formatEighths(length),
      characters,
      silent: silentIn(byId.get(scene.headingId), characters, names),
      words,
      ...(isOmitted(byId.get(scene.headingId)!) ? { omitted: true as const } : {}),
    };
  });
}

// ---------- locations ----------

export interface LocationRow {
  location: string;
  setting: HeadingParts["setting"];
  scenes: number;
  eighths: number;
  length: string;
  /** Scene numbers, in script order. */
  sceneNumbers: string[];
  /** The first scene heading here, for jumping to it. */
  firstHeadingId: string;
}

/** Scenes grouped by location and INT/EXT, in order of first scene, without omitted ones. Pass the scene report when you have it. */
export function locationReport(script: Script, pagination?: Pagination, scenes: readonly SceneRow[] = sceneReport(script, pagination)): LocationRow[] {
  const rows = new Map<string, LocationRow>();
  for (const scene of scenes) {
    if (scene.omitted) continue;
    const key = `${scene.setting}|${scene.location}`;
    let row = rows.get(key);
    if (!row) rows.set(key, (row = { location: scene.location, setting: scene.setting, scenes: 0, eighths: 0, length: "", sceneNumbers: [], firstHeadingId: scene.headingId }));
    row.scenes++;
    row.eighths += scene.eighths;
    row.sceneNumbers.push(scene.number);
  }
  for (const row of rows.values()) row.length = formatEighths(row.eighths);
  return [...rows.values()];
}

// ---------- statistics ----------

export interface ScriptStatistics {
  /** Printed pages. */
  pages: number;
  scenes: number;
  /** Words in every printing element. */
  words: number;
  dialogueWords: number;
  actionWords: number;
  /** Shares of dialogue and action words together, 0 to 1. */
  dialogueShare: number;
  actionShare: number;
  speakingCharacters: number;
  locations: number;
  /** Total scene length in eighths of a page. */
  eighths: number;
  averageSceneEighths: number;
  longestScene: { number: string; heading: string; eighths: number } | null;
  elements: Partial<Record<ElementType, number>>;
}

/** Counts for the whole script. Omitted scenes are not scenes here. Pass the scene report when you have it, so it is not worked out again. */
export function scriptStatistics(script: Script, pagination: Pagination = paginate(script), scenes: readonly SceneRow[] = sceneReport(script, pagination), names: OtherNames = NO_OTHER_NAMES): ScriptStatistics {
  const elements: Partial<Record<ElementType, number>> = {};
  let words = 0, dialogueWords = 0, actionWords = 0;
  for (const paragraph of script.paragraphs) {
    if (NON_PRINTING.has(paragraph.type)) continue;
    elements[paragraph.type] = (elements[paragraph.type] ?? 0) + 1;
    const count = countWords(visibleText(paragraph));
    words += count;
    if (paragraph.type === "dialogue" || paragraph.type === "lyrics") dialogueWords += count;
    else if (paragraph.type === "action") actionWords += count;
  }
  scenes = scenes.filter((scene) => !scene.omitted);
  const eighths = scenes.reduce((sum, scene) => sum + scene.eighths, 0);
  const longest = scenes.reduce<SceneRow | null>((best, scene) => (!best || scene.eighths > best.eighths ? scene : best), null);
  const spoken = dialogueWords + actionWords;
  return {
    pages: pagination.pages.length,
    scenes: scenes.length,
    words,
    dialogueWords,
    actionWords,
    dialogueShare: spoken ? dialogueWords / spoken : 0,
    actionShare: spoken ? actionWords / spoken : 0,
    speakingCharacters: castList(script, names).length,
    locations: new Set(scenes.map((scene) => scene.location)).size,
    eighths,
    averageSceneEighths: scenes.length ? eighths / scenes.length : 0,
    longestScene: longest ? { number: longest.number, heading: longest.heading, eighths: longest.eighths } : null,
    elements,
  };
}

// ---------- sides ----------

export interface SidesOptions {
  /** Give unnumbered scenes their number in the full script, so sides match the script. Default true. */
  keepNumbers?: boolean;
}

/** A script with only these scenes, in script order, and the original title page. */
export function sidesScript(script: Script, sceneIds: Iterable<string>, options: SidesOptions = {}): Script {
  const wanted = new Set(sceneIds);
  const keepNumbers = options.keepNumbers ?? true;
  const byId = new Map(script.paragraphs.map((p) => [p.id, p]));
  const paragraphs: Paragraph[] = [];
  scenesOf(script.paragraphs).forEach((scene, index) => {
    if (!wanted.has(scene.sceneId)) return;
    for (const id of scene.paragraphIds) paragraphs.push(structuredClone(byId.get(id)!));
    const heading = paragraphs.at(-scene.paragraphIds.length)!;
    if (keepNumbers && heading.sceneNumber === undefined) heading.sceneNumber = String(index + 1);
  });
  return { titlePage: structuredClone(script.titlePage), paragraphs, ...(script.template ? { template: script.template } : {}), ...(script.fdx ? { fdx: structuredClone(script.fdx) } : {}) };
}

// ---------- rename ----------

export interface TextEdit {
  paragraphId: string;
  /** Character range in the paragraph's plain text. */
  from: number;
  to: number;
  text: string;
  kind: "cue" | "mention";
}

export interface RenamePlan {
  /** In script order; within a paragraph, last edit first, so applying them in order keeps offsets valid. */
  edits: TextEdit[];
  cues: number;
  mentions: number;
  paragraphs: number;
  /** The new name as it goes into cues and caps text, and into normal text. */
  upper: string;
  proper: string;
}

function titleCase(text: string): string {
  return text.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_all, lead: string, letter: string) => lead + letter.toUpperCase());
}

/** Types whose text can mention a character. Scene headings and transitions are left alone. */
export const RENAME_TYPES: ReadonlySet<ElementType> = new Set(["action", "dialogue", "parenthetical", "general", "shot", "lyrics", "castList"]);

/**
 * What renaming a character would change: every cue (extensions like (V.O.) stay), and whole-word mentions in
 * action and dialogue, ROBERT as caps and Robert as normal text. Lower case words, names that are the new one already,
 * and longer names of someone else who speaks (see longerNames) are left alone. `names` says who is the same person, and
 * `apart` which names the writer has said are someone else.
 */
export function planRename(script: Script, from: string, to: string, names: OtherNames = NO_OTHER_NAMES, apart: readonly string[] = []): RenamePlan {
  const oldKey = characterName(from);
  const name = to.trim().replace(/\s+/g, " ");
  const upper = name.toUpperCase();
  const proper = name === upper || name === name.toLowerCase() ? titleCase(name) : name;
  const plan: RenamePlan = { edits: [], cues: 0, mentions: 0, paragraphs: 0, upper, proper };
  if (!oldKey || !name || upper === oldKey) return plan;
  const others = [...longerNames(script.paragraphs, oldKey, names), ...apart];
  for (const paragraph of script.paragraphs) {
    // Inline notes are blanked out at the same length, so names in them stay as written and offsets still fit.
    const text = paragraph.runs.map((run) => (run.note ? "\u0001".repeat(run.text.length) : run.text)).join("");
    const edits: TextEdit[] = [];
    if (paragraph.type === "character") {
      const cue = text.replace(/\u0001/g, " ");
      const [start, end] = cueNameRange(cue);
      // A note inside the name itself is left alone rather than replaced with it.
      if (characterName(cue) === oldKey && !text.slice(start, end).includes("\u0001")) {
        edits.push({ paragraphId: paragraph.id, from: start, to: end, text: upper, kind: "cue" });
      }
    } else if (RENAME_TYPES.has(paragraph.type)) {
      for (const mention of renamedMentions(text, oldKey, name, others)) {
        edits.push({ paragraphId: paragraph.id, from: mention.from, to: mention.to, text: mention.style === "caps" ? upper : proper, kind: "mention" });
      }
    }
    if (!edits.length) continue;
    plan.paragraphs++;
    for (const edit of edits) plan[edit.kind === "cue" ? "cues" : "mentions"]++;
    plan.edits.push(...edits.sort((a, b) => b.from - a.from));
  }
  return plan;
}

type DeltaOp = { insert?: unknown; attributes?: Record<string, unknown> };

/**
 * Apply a rename plan to the document as one Y.Text delta, so the cost is one pass over the script instead of one
 * per edit. The new text takes the formatting of the old range's last character, as typing there would. Call inside
 * session.edit() so it is one undo step.
 */
export function applyTextEdits(doc: ScreenplayDoc, edits: readonly TextEdit[]): void {
  if (!edits.length) return;
  for (const edit of edits) if (!doc.has(edit.paragraphId)) throw new RangeError(`No paragraph with ID ${edit.paragraphId}.`);
  doc.mend();
  const ops = doc.body.toDelta() as DeltaOp[];
  const starts = new Map<string, number>();
  let offset = 0, lead = -1, leadId: unknown;
  for (const op of ops) {
    if (typeof op.insert !== "string") {
      offset += 1;
      continue;
    }
    // Only true counts, as in readEntries (doc.ts).
    if (op.attributes?.soft === true) {
      offset += op.insert.length;
      continue;
    }
    op.insert.split("\n").forEach((part, k) => {
      if (k > 0) {
        if (lead < 0) { lead = offset; leadId = op.attributes?.id; }
        if (typeof op.attributes?.id === "string") starts.set(op.attributes.id, offset + 1);
        offset += 1;
      }
      offset += part.length;
    });
  }
  const placed = edits.flatMap((edit) => {
    const start = starts.get(edit.paragraphId);
    if (start === undefined) throw new RangeError(`No paragraph with ID ${edit.paragraphId}.`);
    // Text before the first line break (lead() in doc.ts) is counted as the start of the first paragraph.
    const shift = edit.paragraphId === leadId ? lead : 0;
    if (edit.from >= shift) return [{ from: start + edit.from - shift, to: start + edit.to - shift, text: edit.text }];
    if (edit.to <= shift) return [{ from: edit.from, to: edit.to, text: edit.text }];
    // A name across that line break: the new text goes in the lead, and the line break and its ID stay.
    return [{ from: edit.from, to: shift, text: edit.text }, { from: start, to: start + edit.to - shift, text: "" }];
  }).sort((a, b) => a.from - b.from);

  const delta: { retain?: number; insert?: string; delete?: number; attributes?: Record<string, unknown> }[] = [];
  let opIndex = 0, opStart = 0, cursor = 0;
  for (const edit of placed) {
    if (edit.from < cursor) continue; // overlapping edits cannot come from one plan
    // The run formatting of the character just before the end of the old range.
    const last = edit.to - 1;
    while (opIndex < ops.length - 1 && opStart + (typeof ops[opIndex]!.insert === "string" ? (ops[opIndex]!.insert as string).length : 1) <= last) {
      opStart += typeof ops[opIndex]!.insert === "string" ? (ops[opIndex]!.insert as string).length : 1;
      opIndex++;
    }
    if (edit.from > cursor) delta.push({ retain: edit.from - cursor });
    const length = edit.to - edit.from;
    // Delete before inserting so a co-writer's concurrent mend() break stays ahead of the name.
    // Cutting after one code unit splits a leading surrogate pair on Undo and forces an extra
    // Yjs split for every occurrence of a name in a long script.
    if (length > 0) delta.push({ delete: length });
    if (edit.text) delta.push({ insert: edit.text, attributes: { ...ops[opIndex]?.attributes } });
    cursor = edit.to;
  }
  if (delta.length) applyEditDelta(doc.body, delta);
}

// ---------- CSV ----------

function csvCell(value: string | number): string {
  // A script's text can start with = + - or @, which spreadsheets run as formulas. A leading quote keeps it text.
  const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Comma-separated values with a byte order mark, so Excel and Numbers read accented names correctly. */
export function toCsv(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  return "﻿" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
