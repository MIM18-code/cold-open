// Reading names out of character cues and headings in one pass. The regexes these replace (/\s*\([^)]*\)/g,
// /\s+CONT'D\.?\s*$/i, /["']+$/) are not anchored at the start, so on a long run of spaces, opening brackets or
// quotes the regex engine rescanned the run from each of its characters, and a crafted cue took seconds to read.
// Each function returns exactly what its regex did.

const SPACE = /\s/;
const isSpace = (char: string | undefined) => char !== undefined && SPACE.test(char);

/** text.replace(/\s*\([^)]*\)/g, by): each bracketed part, with the white space before it, becomes `by`. */
export function replaceParentheticals(text: string, by: "" | " "): string {
  let out = "", last = 0;
  for (;;) {
    const open = text.indexOf("(", last);
    if (open < 0) break;
    // With no ")" after this "(", none comes after any later "(" either.
    const close = text.indexOf(")", open + 1);
    if (close < 0) break;
    let start = open;
    while (start > last && isSpace(text[start - 1])) start--;
    out += text.slice(last, start) + by;
    last = close + 1;
  }
  return last ? out + text.slice(last) : text;
}

const CONTD = /^CONT['’]D$/i;

/** text.replace(/\s+CONT['’]D\.?\s*$/i, by): a trailing CONT'D, with the white space around it, becomes `by`. */
export function replaceTrailingContd(text: string, by: "" | " "): string {
  const end = text.trimEnd().length;
  const at = (core: number) => core >= 7 && CONTD.test(text.slice(core - 6, core)) && isSpace(text[core - 7]);
  const core = at(end) ? end : text[end - 1] === "." && at(end - 1) ? end - 1 : -1;
  if (core < 0) return text;
  let start = core - 7;
  while (start > 0 && isSpace(text[start - 1])) start--;
  return text.slice(0, start) + by;
}

/** text.search(/\s+CONT['’]D\b/i): where the white space before the first CONT'D that follows white space starts. */
export function searchContd(text: string): number {
  const pattern = /CONT['’]D\b/gi;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (!isSpace(text[match.index - 1])) continue;
    let start = match.index - 1;
    while (start > 0 && isSpace(text[start - 1])) start--;
    return start;
  }
  return -1;
}

/** text.replace(/\s*\(\s*CONT['’]?D\s*\)\s*$/i, ""): a trailing "(CONT'D)" goes. */
export function withoutContdSuffix(text: string): string {
  let i = text.trimEnd().length - 1;
  if (text[i] !== ")") return text;
  i--;
  while (isSpace(text[i])) i--;
  if (text[i] !== "D" && text[i] !== "d") return text;
  i--;
  if (text[i] === "'" || text[i] === "’") i--;
  if (i < 3 || text.slice(i - 3, i + 1).toUpperCase() !== "CONT") return text;
  i -= 4;
  while (isSpace(text[i])) i--;
  if (text[i] !== "(") return text;
  while (isSpace(text[i - 1])) i--;
  return text.slice(0, i);
}

/** text.replace(/^["']+|["']+$/g, ""): quotes at either end go. */
export function trimQuotes(text: string): string {
  let start = 0, end = text.length;
  while (start < end && (text[start] === '"' || text[start] === "'")) start++;
  while (end > start && (text[end - 1] === '"' || text[end - 1] === "'")) end--;
  return text.slice(start, end);
}
