// Fountain emphasis: *italic*, **bold**, ***both***, _underline_, with backslash escapes.
//
// A run of asterisks toggles a set of marks: one star is italic, two bold, three both. Because the
// costs 1, 2 and 3 are distinct, a run always means exactly one set of marks to switch, whichever of
// them are already open. A run may only close marks if it follows a non-space character, and only
// open marks if a non-space character follows it. Marks still open at the end of a line were never
// emphasis, so their delimiters are put back as literal text. Emphasis never spans a line break.
// Inline [[notes]] are kept as runs marked note, which never print.
import type { Run } from "./model.ts";

type Mark = "bold" | "italic" | "underline";
const STARS: Record<number, Mark[]> = { 1: ["italic"], 2: ["bold"], 3: ["bold", "italic"] };
const COST: Record<Mark, number> = { italic: 1, bold: 2, underline: 1 };

interface TextToken { text: string; marks: Set<Mark> }
interface DelimToken { char: "*" | "_"; literal: number }

const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);

function readLine(line: string): Run[] {
  const tokens: (TextToken | DelimToken)[] = [];
  const open = new Map<Mark, number>();
  let buffer = "";
  const flush = () => {
    if (buffer) tokens.push({ text: buffer, marks: new Set(open.keys()) });
    buffer = "";
  };
  for (let i = 0; i < line.length; ) {
    const char = line[i]!;
    if (char === "\\" && /[*_\\[]/.test(line[i + 1] ?? "")) {
      buffer += line[i + 1];
      i += 2;
      continue;
    }
    if (char !== "*" && char !== "_") {
      buffer += char;
      i++;
      continue;
    }
    flush();
    let end = i;
    while (line[end] === char) end++;
    const token: DelimToken = { char, literal: end - i };
    const toggle = char === "*" ? STARS[end - i] : end - i === 1 ? ["underline" as Mark] : undefined;
    if (toggle) {
      const closing = toggle.filter((mark) => open.has(mark));
      const opening = toggle.filter((mark) => !open.has(mark));
      if ((!closing.length || !isSpace(line[i - 1])) && (!opening.length || !isSpace(line[end]))) {
        for (const mark of closing) open.delete(mark);
        for (const mark of opening) open.set(mark, tokens.length);
        token.literal = 0;
      }
    }
    tokens.push(token);
    i = end;
  }
  flush();

  // Unclosed marks: their opening delimiters become text again.
  for (const [mark, at] of open) {
    (tokens[at] as DelimToken).literal += COST[mark];
    for (let t = at + 1; t < tokens.length; t++) (tokens[t] as TextToken).marks?.delete(mark);
  }
  return tokens.map((token): Run => {
    if ("char" in token) return { text: token.char.repeat(token.literal) };
    const run: Run = { text: token.text };
    for (const mark of token.marks) run[mark] = true;
    return run;
  });
}

function mergeRuns(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = out.at(-1);
    if (last && last.bold === run.bold && last.italic === run.italic && last.underline === run.underline) last.text += run.text;
    else out.push({ ...run });
  }
  return out;
}

function readMarked(text: string): Run[] {
  const runs: Run[] = [];
  text.split("\n").forEach((line, i) => {
    if (i > 0) runs.push({ text: "\n" });
    // One at a time: spreading a long line's runs as arguments overflowed the stack past about 125,000 of them.
    for (const run of readLine(line)) runs.push(run);
  });
  return mergeRuns(runs);
}

const MARKS: Mark[] = ["bold", "italic", "underline"];

/** Per-character marks, with marks moved off whitespace at the edges of each marked stretch. */
function charMarks(runs: readonly Run[]): { char: string; marks: Set<Mark> }[] {
  const chars: { char: string; marks: Set<Mark> }[] = [];
  for (const run of runs) {
    for (const char of run.text) chars.push({ char, marks: new Set(char === "\n" ? [] : MARKS.filter((mark) => run[mark])) });
  }
  for (const mark of MARKS) {
    for (let i = 0; i < chars.length; ) {
      if (!chars[i]!.marks.has(mark)) { i++; continue; }
      let j = i;
      while (j < chars.length && chars[j]!.marks.has(mark)) j++;
      let a = i, b = j;
      while (a < b && isSpace(chars[a]!.char)) chars[a++]!.marks.delete(mark);
      while (b > a && isSpace(chars[b - 1]!.char)) chars[--b]!.marks.delete(mark);
      i = j;
    }
  }
  return chars;
}

function markedRuns(runs: readonly Run[]): Run[] {
  return mergeRuns(charMarks(runs).map(({ char, marks }) => {
    const run: Run = { text: char };
    for (const mark of marks) run[mark] = true;
    return run;
  }));
}

function writeMarked(runs: readonly Run[], beforeNote = false): string {
  let out = "";
  let open = new Set<Mark>();
  const switchTo = (next: Set<Mark>) => {
    const changed = MARKS.filter((mark) => open.has(mark) !== next.has(mark));
    const stars = changed.filter((mark) => mark !== "underline").reduce((sum, mark) => sum + COST[mark], 0);
    out += "*".repeat(stars) + (changed.includes("underline") ? "_" : "");
    open = next;
  };
  const chars = charMarks(runs);
  chars.forEach(({ char, marks }, i) => {
    switchTo(marks);
    // "[[" in script text, or a trailing "[" right before a note's "[[", would read back as a note, so escape it.
    out += /[*_\\]/.test(char) || (char === "[" && (chars[i + 1]?.char === "[" || (beforeNote && i === chars.length - 1))) ? `\\${char}` : char;
  });
  switchTo(new Set());
  return out;
}

// A bracket after an odd number of backslashes is escaped. After an even number ("a\\[[note]]") the backslashes
// are escaped backslashes and the note is real. The lookbehind sits after the brackets so it runs only where a
// note could start; placed first, it would rescan a long run of backslashes from every position.
const NOTE = /\[\[(?<=(?:^|[^\\])(?:\\\\)*\[\[)([\s\S]*?)\]\]/g;

/**
 * Note text for between [[ and ]]. A "]" that another "]" follows, possibly after backslashes, gets a backslash
 * after it, so "]]" inside a note, or a note ending in "]", does not close the note early. Other notes are unchanged.
 */
export const escapeNote = (text: string) => `${text}]`.replace(/\](?=\\*\])/g, "]\\").slice(0, -1);
export const unescapeNote = (text: string) => `${text}]`.replace(/\]\\(?=\\*\])/g, "]").slice(0, -1);

export function readInline(text: string): Run[] {
  const notes: string[] = [];
  // Stands in for a note while emphasis is read, so a note inside bold text does not break the bold. It is a
  // private-use character the text does not already hold, so a literal one in the text is not taken for a note.
  let code = 0xe000;
  while (text.includes(String.fromCharCode(code))) code++;
  const NOTE_MARK = String.fromCharCode(code);
  // No note can start or end after the last "]]". Matching only up to it keeps an unclosed "[[" from scanning to
  // the end of the text, which made a long paragraph of them take time growing with the square of its length.
  const last = text.lastIndexOf("]]"), end = last < 0 ? 0 : last + 2;
  const marked = readMarked(text.slice(0, end).replace(NOTE, (_, body: string) => (notes.push(unescapeNote(body)), NOTE_MARK)) + text.slice(end));
  const runs: Run[] = [];
  for (const run of marked) {
    run.text.split(NOTE_MARK).forEach((part, k) => {
      if (k > 0) {
        const note = notes.shift()!;
        if (note) runs.push({ text: note, note: true });
      }
      if (part) runs.push({ ...run, text: part });
    });
  }
  return runs;
}

/** Split runs into stretches of notes and of script text, in order. */
function segments(runs: readonly Run[]): { note: boolean; runs: Run[] }[] {
  const out: { note: boolean; runs: Run[] }[] = [];
  for (const run of runs) {
    const note = Boolean(run.note);
    if (out.at(-1)?.note === note && !note) out.at(-1)!.runs.push(run);
    else out.push({ note, runs: [run] });
  }
  return out;
}

/** What survives a Fountain round trip: notes, and bold, italic and underline never on edge whitespace. */
export function fountainRuns(runs: readonly Run[]): Run[] {
  return segments(runs).flatMap((part) => part.note ? part.runs.map((run) => ({ text: run.text, note: true as const })) : markedRuns(part.runs));
}

export function writeInline(runs: readonly Run[]): string {
  const parts = segments(runs);
  return parts.map((part, i) => part.note ? `[[${escapeNote(part.runs[0]!.text)}]]` : writeMarked(part.runs, parts[i + 1]?.note)).join("");
}
