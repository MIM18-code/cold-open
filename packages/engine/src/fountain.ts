// Fountain (fountain.io, spec 1.1) import and export.
//
// Fountain cannot hold everything FDX can: shots, general text and act markers export as action, and
// only bold, italic and underline survive. The writer's output always reads back to the same script,
// so a Fountain file can be opened, saved and reopened without drift.
//
// An omitted scene (Production > Omit Scene) is its OMITTED heading followed by the scene's text in a boneyard
// block that starts with the line "OMITTED SCENE". Fountain apps print neither the boneyard nor its text, and
// reading the file back puts the text inside the OMITTED heading again, so Restore Omitted Scene still works.
import { newId } from "./ids.ts";
import { emphasisIn, escapeNote, fountainRuns, readInline, unescapeNote, unusedChar, writeInline } from "./inline.ts";
import { type ElementType, type Paragraph, type Run, type Script, type TitleField, NON_PRINTING, plainText } from "./model.ts";
import { isFountainTitlePage, isTransitionText } from "./paste.ts";
import { isOmitted, omittedHeading, omittedParagraphs } from "./revisions.ts";

const HEADING = /^(?:INT\.?\/EXT|INT|EXT|EST|I\/E)[. ]/i;
// One scene-number grammar for reading and writing. It takes the underscore that replaceSceneNumber accepts.
const SCENE_NUMBER_TEXT = "[A-Za-z0-9][A-Za-z0-9._\\-]*";
// No leading \s+: unanchored, it rescans a long run of spaces from every position. The space before is checked apart.
const SCENE_NUMBER = new RegExp(`#(${SCENE_NUMBER_TEXT})#$`);
const IS_SCENE_NUMBER = new RegExp(`^${SCENE_NUMBER_TEXT}$`);
/** Whether Fountain can write this scene number. One it can't is left off the heading. */
export const fountainSceneNumber = (number: string): boolean => IS_SCENE_NUMBER.test(number);
const TITLE_KEY = /^([A-Za-z][^:\n]*):(.*)$/;
const TITLE_VALUE = /^(?: {3,}|\t)/;
const PAGE_BREAK = /^={3,}$/;
const FORCE_CHARS = /^[!@~=#>.]|^\[\[|^\/\*/;

/** A line that is only spaces (two or more) is an intentional blank inside an element. */
const isHeldBlank = (line: string) => /^ {2,}$/.test(line);
const isBlank = (line: string | undefined) => line === undefined || (line.trim() === "" && !isHeldBlank(line));

/**
 * The text without a final dual-dialogue caret and the whitespace before it, or null when it does not end in one.
 * Same result as replace(/\s*\^$/, ""), which rescanned a long run of spaces from every position.
 */
function stripCaret(text: string): string | null {
  return text.endsWith("^") ? text.slice(0, -1).trimEnd() : null;
}

function isCharacterCue(text: string): boolean {
  const name = (stripCaret(text) ?? text).replace(/\(.*$/, "").trim();
  return name.length > 0 && /\p{L}/u.test(name) && name === name.toUpperCase() && !FORCE_CHARS.test(text);
}

function isTransition(text: string): boolean {
  return text === text.toUpperCase() && /TO:$/.test(text) && /\p{L}/u.test(text);
}

interface Pending {
  paragraphs: Paragraph[];
  newPage: boolean;
}

function push(state: Pending, type: ElementType, runs: Run[], extra: Partial<Paragraph> = {}): Paragraph {
  const paragraph: Paragraph = { id: newId(), type, runs, ...extra };
  if (type === "sceneHeading") paragraph.sceneId = paragraph.id;
  // A page break waits for something that prints.
  if (!NON_PRINTING.has(type)) {
    if (state.newPage) paragraph.startsNewPage = true;
    state.newPage = false;
  }
  state.paragraphs.push(paragraph);
  return paragraph;
}

function parseTitlePage(lines: string[]): { fields: TitleField[]; rest: number } {
  if (!TITLE_KEY.test(lines[0] ?? "") || HEADING.test(lines[0]!)) return { fields: [], rest: 0 };
  // FADE IN: on the first line opens the script, unless indented values below make it a title page field.
  if (isTransitionText(lines[0]!) && !TITLE_VALUE.test(lines[1] ?? "")) return { fields: [], rest: 0 };
  const fields: TitleField[] = [];
  let i = 0;
  for (; i < lines.length && !isBlank(lines[i]); i++) {
    const line = lines[i]!;
    const match = TITLE_VALUE.test(line) ? null : TITLE_KEY.exec(line);
    if (match) {
      const value = match[2]!.trim();
      fields.push({ key: match[1]!.trim(), values: value ? [value] : [] });
    } else if (fields.length) {
      fields.at(-1)!.values.push(line.trim());
    } else {
      return { fields: [], rest: 0 };
    }
  }
  if (!fields.some((field) => field.values.some(Boolean)) && !isFountainTitlePage(fields)) return { fields: [], rest: 0 };
  return { fields, rest: i };
}

/**
 * Takes the comments out of the source, wherever they start and end. Each leaves a token, its index between two marks,
 * and one over several lines leaves it on a line of its own. A comment ends at the first star-slash. An opening inside
 * a [[note]], or with no end, is text. So is one at the end of a word, or where the star starts italics or bold: older
 * versions of Cold Open wrote a slash before italic text as and/*or*, without a backslash. A line that is all comment is one.
 */
function takeComments(source: string): { text: string; comments: string[]; mark: string } {
  const comments: string[] = [], mark = unusedChar(source);
  // Nothing after the last end opens a comment, so an unclosed one is never followed to the end of the text.
  const last = source.lastIndexOf("*/");
  const text: string[] = [];
  let from = 0, noteEnd = -1, paragraphEnd = -1, emphasisFrom = 0, emphasisEnd = -1, lineStart = 0, lineEnd = -1, end = 0, plain = false;
  let emphasis = new Map<number, number>();
  const opening = /\\[\s\S]|\[\[|\/\*/g;
  for (let match = opening.exec(source); match && match.index < last; match = opening.exec(source)) {
    const at = match.index;
    if (match[0] === "[[") {
      if (noteEnd < at + 2) noteEnd = source.indexOf("]]", at + 2);
      if (noteEnd < 0) noteEnd = source.length;
      if (paragraphEnd < at) paragraphEnd = endOfParagraph(source, at);
      if (noteEnd < paragraphEnd) opening.lastIndex = noteEnd + 2;
      continue;
    }
    if (match[0] !== "/*") continue;
    let word = at - 1;
    while (source[word] === "*" || source[word] === "_") word--;
    if (/[\p{L}\p{N}]$/u.test(source.slice(Math.max(0, word - 1), word + 1))) continue;
    if (end < at + 2) end = source.indexOf("*/", at + 2);
    if (end < 0) break;
    if (emphasisEnd < at) {
      emphasisFrom = startOfParagraph(source, at);
      emphasisEnd = endOfParagraph(source, at);
      emphasis = emphasisIn(source.slice(emphasisFrom, emphasisEnd));
    }
    // Sections and synopses are one line each, and older versions wrote their slashes and stars as typed.
    if (lineEnd < at) {
      lineStart = source.lastIndexOf("\n", at) + 1;
      lineEnd = source.indexOf("\n", at);
      if (lineEnd < 0) lineEnd = source.length;
      plain = /^\s*(?:#|=(?!==))/.test(source.slice(lineStart, at));
    }
    const wholeLine = end < lineEnd && !source.slice(lineStart, at).trim() && !source.slice(end + 2, lineEnd).trim();
    // Emphasis that ends at the star-slash is a comment after a space: /*like this*/.
    const closed = emphasis.get(at + 1 - emphasisFrom);
    if (closed !== undefined && !wholeLine && (closed + emphasisFrom !== end + 1 || (at > from && /\S/.test(source[at - 1] ?? " ")))) continue;
    if (plain && lineEnd < end) continue;
    const comment = source.slice(at + 2, end), alone = comment.includes("\n");
    const before = source.slice(from, at), sameLine = before.lastIndexOf("\n") + 1;
    const follows = before.slice(sameLine).trim() || (!sameLine && text.at(-1)?.endsWith(mark));
    text.push(alone && follows ? `${before.trimEnd()}\n` : before, mark + comments.length + mark);
    comments.push(openBoneyard(comment.replace(/^\n/, "").replace(/\n$/, "")));
    from = end + 2;
    while (source[from] === " " || source[from] === "\t") from++;
    if (from < source.length && source[from] !== "\n") {
      if (alone) text.push("\n");
      else from = end + 2;
    }
    opening.lastIndex = from;
  }
  return { text: text.join("") + source.slice(from), comments, mark };
}

/** Where the paragraph that holds a position starts. */
function startOfParagraph(source: string, at: number): number {
  let start = source.lastIndexOf("\n", at) + 1;
  while (start > 0) {
    const before = start < 2 ? 0 : source.lastIndexOf("\n", start - 2) + 1;
    if (isBlank(source.slice(before, start - 1))) break;
    start = before;
  }
  return start;
}

/** Where the line break before the next blank line is, from inside a paragraph. */
function endOfParagraph(source: string, from: number): number {
  for (let at = source.indexOf("\n", from); at >= 0; ) {
    const next = source.indexOf("\n", at + 1);
    if (isBlank(source.slice(at + 1, next < 0 ? undefined : next))) return at;
    at = next;
  }
  return source.length;
}

export function parseFountain(source: string): Script {
  const all = source.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const { fields, rest } = parseTitlePage(all);
  const { text: script, comments, mark } = takeComments(all.slice(rest).join("\n"));
  const lines = script.split("\n");
  const state: Pending = { paragraphs: [], newPage: false };
  const token = new RegExp(` ?${mark}(\\d+)${mark}`, "g"), opensLine = new RegExp(`^\\s*${mark}\\d+${mark}\\s*`);
  /** A line without its comments, which is what decides the element it is. */
  const bare = (text: string) => text.replace(token, "").trim();
  const inline = (text: string) => readInline(text.replace(token, (found, n) => `${found[0] === " " ? " " : ""}[[${escapeNote(comments[n]!.trim())}]]`));
  const pushComments = (text: string) => {
    for (const [, n] of text.matchAll(token)) push(state, "note", [{ text: comments[Number(n)]! }].filter((run) => run.text), { boneyard: true });
  };
  const onlyComments = (line: string) => line.includes(mark) && !bare(line);
  let i = 0, afterComment = 0;
  const blankBefore = () => i === afterComment || isBlank(lines[i - 1]);
  const blankAfter = () => {
    let next = i + 1;
    while (next < lines.length && onlyComments(lines[next]!)) next++;
    return isBlank(lines[next]);
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line) || (isHeldBlank(line) && blankBefore())) { i++; continue; }
    // A comment that starts a line is a block of its own. The text after it reads as if a blank line came between.
    const lead = opensLine.exec(line)?.[0];
    if (lead) {
      pushComments(lead);
      lines[i] = line.slice(lead.length);
      if (!lines[i]) i++;
      afterComment = i;
      continue;
    }
    const trimmed = bare(line);
    const forcedAction = trimmed.startsWith("!");

    if (!forcedAction && trimmed.startsWith("[[") && blankBefore()) {
      const body: string[] = [];
      let j = i;
      for (; j < lines.length && !isBlank(lines[j]); j++) body.push(isHeldBlank(lines[j]!) ? "" : lines[j]!);
      const joined = body.join("\n").trim();
      if (joined.endsWith("]]") && joined.indexOf("]]") === joined.length - 2 && !joined.includes(mark)) {
        push(state, "note", [{ text: unescapeNote(joined.slice(2, -2)) }].filter((run) => run.text));
        i = j;
        continue;
      }
    }
    if (PAGE_BREAK.test(trimmed)) { state.newPage = true; pushComments(line); i++; continue; }
    if (/^#/.test(trimmed)) {
      const [, hashes, text] = /^(#+)\s*(.*)$/.exec(trimmed)!;
      push(state, "section", text ? [{ text: openComment(text) }] : [], { depth: hashes!.length });
      pushComments(line);
      i++;
      continue;
    }
    if (/^=(?!==)/.test(trimmed)) {
      const text = trimmed.slice(1).trim();
      push(state, "synopsis", text ? [{ text: openComment(text) }] : []);
      pushComments(line);
      i++;
      continue;
    }
    if (trimmed.startsWith("~")) {
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("~")) body.push(lines[i++]!.trim().slice(1).trim());
      push(state, "lyrics", inline(body.join("\n")));
      continue;
    }
    if (blankBefore() && ((/^\.(?!\.)/.test(trimmed)) || HEADING.test(trimmed))) {
      let text = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed;
      const found = SCENE_NUMBER.exec(text);
      const number = found && /\s/.test(text[found.index - 1] ?? "") ? found : null;
      if (number) text = text.slice(0, number.index);
      push(state, "sceneHeading", readInline(text.trim()), number ? { sceneNumber: number[1]! } : {});
      pushComments(line);
      i++;
      continue;
    }
    if (trimmed.startsWith(">") && trimmed.endsWith("<") && trimmed.length > 1) {
      const body: string[] = [], from = i;
      while (i < lines.length && /^>.*<$/.test(bare(lines[i]!))) body.push(bare(lines[i++]!).slice(1, -1).trim());
      push(state, "action", readInline(body.join("\n")), { alignment: "Center" });
      pushComments(lines.slice(from, i).join(""));
      continue;
    }
    if (trimmed.startsWith(">")) {
      push(state, "transition", readInline(trimmed.slice(1).trim()));
      pushComments(line);
      i++;
      continue;
    }
    if (!forcedAction && blankBefore() && isTransition(trimmed) && blankAfter()) {
      push(state, "transition", readInline(trimmed));
      pushComments(line);
      i++;
      continue;
    }
    const forcedCharacter = trimmed.startsWith("@");
    if (!forcedAction && blankBefore() && (forcedCharacter || (isCharacterCue(trimmed) && !blankAfter()))) {
      const dual = trimmed.endsWith("^");
      let cue = line.trim();
      if (dual) cue = cue.slice(0, cue.lastIndexOf("^")).trimEnd() + cue.slice(cue.lastIndexOf("^") + 1);
      const group: Paragraph[] = [push(state, "character", inline(forcedCharacter ? cue.slice(1).trim() : cue))];
      i++;
      let body: string[] = [], type: ElementType = "dialogue", held = "";
      const flush = () => {
        if (body.length) group.push(push(state, type, inline(body.join("\n"))));
        body = [];
      };
      while (i < lines.length && !isBlank(lines[i])) {
        const raw = isHeldBlank(lines[i]!) ? "" : lines[i]!.trim();
        i++;
        // A comment on a line of its own joins the next line of the speech, or follows the speech when it was the last.
        if (onlyComments(raw)) { held += raw; continue; }
        const text = held + raw, plain = bare(text);
        held = "";
        if (/^\(.*\)$/.test(plain)) {
          flush();
          group.push(push(state, "parenthetical", inline(text)));
          continue;
        }
        const lyric = plain.startsWith("~");
        if (lyric !== (type === "lyrics")) { flush(); type = lyric ? "lyrics" : "dialogue"; }
        body.push(lyric ? text.replace(/~\s*/, "") : text);
      }
      flush();
      if (dual) markDual(state.paragraphs, group);
      pushComments(held);
      continue;
    }

    // Action: every line up to the next blank line or a comment on a line of its own, indentation kept.
    const body: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && !onlyComments(lines[i]!)) {
      const raw = lines[i]!;
      body.push(isHeldBlank(raw) ? "" : raw);
      i++;
    }
    if (forcedAction) body[0] = body[0]!.replace(/^(\s*)!/, "$1");
    if (body.length === 1 && !body[0]!.trim()) body[0] = "";
    push(state, "action", inline(body.join("\n")));
  }
  return { titlePage: fields, paragraphs: readOmitted(state.paragraphs) };
}

/** The first line of the boneyard block that holds an omitted scene's text. */
const OMITTED_BLOCK = "OMITTED SCENE";

/** Text for inside a boneyard block: a backslash is doubled and a closing star-slash written as *\/. */
const escapeBoneyard = (text: string) => text.replace(/\\/g, "\\\\").replace(/\*\//g, "*\\/");
const unescapeBoneyard = (text: string) => text.replace(/\\([\\/])/g, "$1");
// A plain boneyard is written as typed apart from "*/", which would end it: one backslash goes in before the slash,
// after any already there, and one comes out on reading, so a literal "*\/" also survives. An omitted scene's block
// keeps its own escaping and is read by readOmitted.
const closeBoneyard = (text: string) => text.replace(/\*(\\*)\//g, "*$1\\/");
const openBoneyard = (text: string) =>
  text === OMITTED_BLOCK || text.startsWith(`${OMITTED_BLOCK}\n`) ? text : text.replace(/\*(\\*)\\\//g, "*$1/");

// A section or synopsis is plain text, so a slash-star in one is written with a backslash after the slash, as escaped
// text elsewhere has it.
const closeComment = (text: string) => text.replace(/\/(\\*)\*/g, "/$1\\*");
const openComment = (text: string) => text.replace(/\/(\\*)\\\*/g, "/$1*");

/** A scene heading followed by an OMITTED SCENE boneyard block becomes an OMITTED heading that keeps the text. */
function readOmitted(paragraphs: Paragraph[]): Paragraph[] {
  const out: Paragraph[] = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i]!;
    const next = paragraphs[i + 1];
    const text = next?.type === "note" && next.boneyard ? plainText(next.runs) : "";
    if (paragraph.type !== "sceneHeading" || (text !== OMITTED_BLOCK && !text.startsWith(`${OMITTED_BLOCK}\n`))) {
      out.push(paragraph);
      continue;
    }
    const kept = parseFountain(unescapeBoneyard(text.slice(OMITTED_BLOCK.length + 1))).paragraphs;
    const { fdx } = omittedHeading(paragraph.sceneNumber ?? "", paragraph.sceneId ?? paragraph.id, kept);
    out.push({ ...paragraph, fdx });
    i++;
  }
  return out;
}

/** An omitted scene's text, as a boneyard block for after its OMITTED heading. Empty when it keeps none. */
function omittedBlock(heading: Paragraph): string[] {
  const kept = omittedParagraphs(heading);
  if (!kept.length) return [];
  const text = writeFountain({ titlePage: [], paragraphs: kept }).replace(/\n$/, "");
  return ["/*", OMITTED_BLOCK, ...escapeBoneyard(text).split("\n"), "*/"];
}

/** The right-hand speech (marked ^) pairs with the speech just before it. */
function markDual(paragraphs: Paragraph[], right: Paragraph[]): void {
  const start = paragraphs.length - right.length;
  let left = start - 1;
  while (left >= 0 && inSpeech(paragraphs[left]!)) left--;
  if (left < 0 || paragraphs[left]!.type !== "character" || paragraphs[left]!.dual) return;
  const block = newId();
  for (let k = left; k < start; k++) paragraphs[k]!.dual = { block, side: 1 };
  for (let k = start; k < paragraphs.length; k++) paragraphs[k]!.dual = { block, side: 2 };
}

function trimRuns(runs: readonly Run[], mode: "both" | "end" = "both"): Run[] {
  const out = runs.map((run) => ({ ...run }));
  // trimStart and trimEnd strip the same characters as \s; an unanchored /\s+$/ rescanned long runs of spaces.
  if (mode === "both") while (out[0] && !(out[0].text = out[0].text.trimStart())) out.shift();
  while (out.at(-1) && !(out.at(-1)!.text = out.at(-1)!.text.trimEnd())) out.pop();
  return out;
}

/** Trim each line of a multi-line element, as the reader does for dialogue and lyrics. */
function trimLines(runs: readonly Run[]): Run[] {
  const lines: Run[][] = [[]];
  for (const run of runs) {
    run.text.split("\n").forEach((part, k) => {
      if (k > 0) lines.push([]);
      if (part) lines.at(-1)!.push({ ...run, text: part });
    });
  }
  return lines.flatMap((line, k) => [...(k > 0 ? [{ text: "\n" }] : []), ...trimRuns(line)]);
}

/** Written lines: inline markup applied, empty inner lines held open with two spaces. */
function bodyLines(runs: readonly Run[]): string[] {
  return writeInline(runs).split("\n").map((line) => (line.trim() === "" ? "  " : line));
}

const PRINTS_AS_ACTION: ReadonlySet<ElementType> = new Set(["action", "shot", "general", "castList", "newAct", "endOfAct"]);
const IN_SPEECH: ReadonlySet<ElementType> = new Set(["parenthetical", "dialogue"]);
const inSpeech = ({ type }: Paragraph) => IN_SPEECH.has(type) || type === "lyrics";

/** Whether lines, written on their own, read back as one paragraph of this type. */
function readsAs(lines: readonly string[], type: ElementType): boolean {
  const reads = parseFountain(`\n${lines.join("\n")}\n`).paragraphs;
  return reads.length === 1 && reads[0]!.type === type && reads[0]!.alignment === undefined && !reads[0]!.startsNewPage;
}

function actionBlock(paragraph: Paragraph): string[] {
  if (paragraph.alignment?.toLowerCase() === "center") {
    return writeInline(trimLines(paragraph.runs)).split("\n").map((line) => `>${line.trim()}<`);
  }
  const runs = trimRuns(paragraph.runs, "end");
  if (!runs.length) return ["!"];
  const lines = bodyLines(runs);
  const first = lines[0]!;
  if (!readsAs(lines, "action") || /^\s*!/.test(first) || first.trim() === "") lines[0] = `!${first}`;
  return lines;
}

/**
 * A parenthetical reads back as one only if its line starts with "(" and ends with ")". So emphasis comes off the
 * parentheses ("*(beat)*" is written "(*beat*)") and notes at either end move inside them.
 */
function parentheticalRuns(runs: Run[]): Run[] {
  // Notes and the spaces around them may sit outside either parenthesis ("(beat) [[one]] [[two]]"); they keep their
  // order and move inside.
  const outside = (run: Run) => !!run.note || !run.text.trim();
  let start = 0, end = runs.length;
  while (start < end && outside(runs[start]!)) start++;
  while (end > start && outside(runs[end - 1]!)) end--;
  const body = runs.slice(start, end).map((run) => ({ ...run }));
  const first = body[0], last = body.at(-1);
  const open = first && /^\s*\(/.exec(first.text), close = last && /\)\s*$/.exec(last.text);
  if (!first || !last || !open || !close) return runs;
  last.text = last.text.slice(0, close.index) + last.text.slice(close.index + 1);
  first.text = first.text.slice(0, open[0].length - 1) + first.text.slice(open[0].length);
  return [{ text: "(" }, ...runs.slice(0, start), ...body.filter((run) => run.text), ...runs.slice(end), { text: ")" }];
}

function speechBlock(paragraphs: readonly Paragraph[], start: number): { lines: string[]; next: number } {
  const cue = paragraphs[start]!;
  let end = start + 1;
  while (end < paragraphs.length && inSpeech(paragraphs[end]!) && !paragraphs[end]!.startsNewPage) end++;
  let name = writeInline(trimRuns(cue.runs));
  const right = cue.dual?.side === 2 && paragraphs[start - 1]?.dual?.block === cue.dual.block;
  if (end === start + 1 || !isCharacterCue(name) || HEADING.test(name)) name = `@${name}`;
  const lines = [right ? `${name} ^` : name];
  for (let k = start + 1; k < end; k++) {
    const paragraph = paragraphs[k]!;
    // A parenthetical is one line; a dialogue paragraph may hold several.
    const written = paragraph.type === "parenthetical"
      ? bodyLines(parentheticalRuns(trimRuns(paragraph.runs.map((run) => ({ ...run, text: run.text.replace(/\n/g, " ") })))))
      : paragraph.type === "lyrics" ? block(paragraph)
      : bodyLines(trimLines(paragraph.runs)).map((line) => (line.startsWith("~") ? `\\${line}` : line));
    // Two dialogue or lyrics paragraphs in a row merge in Fountain; that is the format's limit.
    lines.push(...written);
  }
  return { lines, next: end };
}

function block(paragraph: Paragraph): string[] {
  const text = writeInline(trimRuns(paragraph.runs));
  switch (paragraph.type) {
    case "sceneHeading": {
      const number = paragraph.sceneNumber && fountainSceneNumber(paragraph.sceneNumber) ? ` #${paragraph.sceneNumber}#` : "";
      const line = `${text.replace(/\n/g, " ")}${number}`;
      // ".." does not force a heading (it may start "...LATER" in action), so a heading that starts with a dot gets ". ".
      return [HEADING.test(line) && readsAs([line], "sceneHeading") ? line : `${line.startsWith(".") ? ". " : "."}${line}`];
    }
    case "transition": {
      const single = text.replace(/\n/g, " ");
      // ">X <" is centered text, so an empty note after a final "<" keeps it a transition. The note prints nothing.
      return [isTransition(single) && readsAs([single], "transition") ? single : `>${single}${single.endsWith("<") ? "[[]]" : ""}`];
    }
    case "lyrics":
      return writeInline(trimLines(paragraph.runs)).split("\n").map((line) => `~${line}`);
    case "section":
      return [`${"#".repeat(Math.max(1, paragraph.depth ?? 1))} ${closeComment(plainText(paragraph.runs).replace(/\n/g, " ").trim())}`];
    case "synopsis":
      return [`= ${closeComment(plainText(paragraph.runs).replace(/\n/g, " ").trim())}`];
    case "note": {
      const note = plainText(paragraph.runs);
      if (paragraph.boneyard) return ["/*", closeBoneyard(note), "*/"];
      // A blank line would end the note, so an empty inner line is held open with two spaces, as in other elements.
      return `[[${escapeNote(note)}]]`.split("\n").map((line) => (line.trim() === "" ? "  " : line));
    }
    default:
      return actionBlock(paragraph);
  }
}

function writeTitlePage(fields: readonly TitleField[]): string[] {
  return fields.flatMap(({ key, values }) => {
    // A line break in a value would end the title page (a blank line) or start a field or the script, so each of its
    // lines is a continuation line of its own, as multi-line values are written; blank ones cannot be and are left out.
    const lines = values.flatMap((value) => (/[\r\n]/.test(value) ? value.split(/\r\n?|\n/).filter((line) => line.trim()) : [value]));
    return values.length === 1 && lines.length === 1 && lines[0] === values[0] ? [`${key}: ${values[0]}`] : [`${key}:`, ...lines.map((line) => `   ${line}`)];
  });
}

export function writeFountain(script: Script): string {
  const blocks: string[][] = [];
  const title = writeTitlePage(script.titlePage);
  if (title.length) blocks.push(title);
  const paragraphs = script.paragraphs;
  for (let i = 0; i < paragraphs.length; ) {
    const paragraph = paragraphs[i]!;
    if (paragraph.startsNewPage && blocks.length) blocks.push(["==="]);
    if (paragraph.type === "character") {
      const { lines, next } = speechBlock(paragraphs, i);
      blocks.push(lines);
      i = next;
      continue;
    }
    blocks.push(PRINTS_AS_ACTION.has(paragraph.type) || IN_SPEECH.has(paragraph.type) ? actionBlock(paragraph) : block(paragraph));
    if (isOmitted(paragraph)) {
      const kept = omittedBlock(paragraph);
      if (kept.length) blocks.push(kept);
    }
    i++;
  }
  const text = blocks.map((lines) => lines.join("\n")).join("\n\n");
  // Without a title page, a first line that looks like "Key: value" would be read as one.
  const first = text.split("\n")[0]!;
  const guard = !title.length && TITLE_KEY.test(first) && !HEADING.test(first) ? "\n" : "";
  return `${guard}${text}\n`;
}
