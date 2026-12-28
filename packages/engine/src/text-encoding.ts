// The text of a script file, whatever it was saved in. Cold Open writes UTF-8; older Windows and Mac apps did not.
import { decodeRtfBytes } from "./paste.ts";

export interface ScriptFileText {
  text: string;
  /** What a writer should know about a file that isn't plain UTF-8. */
  warning?: string;
}

const LEGACY = "Check accents and quotes. Saving changes the file to UTF-8.";

/**
 * A byte order mark, or the empty high byte of plain letters, means UTF-16. Anything else is UTF-8 when all of it is
 * valid. The rest is Windows-1252 or Mac Roman, whichever puts fewer accents, quotes and symbols in unlikely places.
 */
export function decodeScriptFile(data: Uint8Array): ScriptFileText {
  const [first, second] = data;
  const little = first === 0xff && second === 0xfe || !!first && second === 0, big = first === 0xfe && second === 0xff || first === 0 && !!second;
  if (little || big) {
    return { text: new TextDecoder(little ? "utf-16le" : "utf-16be").decode(data), warning: "Opened as UTF-16 text. Saving changes the file to UTF-8." };
  }
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(data) }; } catch { /* Not UTF-8, or damaged. */ }
  // A file with more good UTF-8 characters than bad bytes is a damaged one, not an older encoding.
  const text = new TextDecoder().decode(data);
  const bad = text.match(/\ufffd/g)?.length ?? 0, good = text.match(/[\u0080-\ufffc]/g)?.length ?? 0;
  if (good > bad) return { text, warning: "Some characters are damaged and show as \ufffd." };
  const windows = decodeRtfBytes(data, "ansi", 1252), mac = decodeRtfBytes(data, "mac", 0);
  // Windows-1252 leaves a few bytes undefined. When both readings are as likely it is Windows text.
  if (/[\u0080-\u009f]/.test(windows) || oddities(mac) < oddities(windows)) return { text: mac, warning: `Opened as Mac Roman text. ${LEGACY}` };
  return { text: windows, warning: `Opened as Windows text. ${LEGACY}` };
}

// Characters that sit where writing doesn't put them, which is what the wrong reading of an accent or a quote gives.
const ODD = new RegExp(`(?=[^\\x00-\\x7f])(?:${[
  // Accents on their own, private characters and math letters.
  "[\\p{Lm}\\p{Sk}\\p{Co}\u00a4\u0131\u0192\u03a9\u03c0]",
  // A capital after a small letter ("It\u00d5s"), or before a capitalized word ("\u00d2Go"). A small letter before a capital.
  "(?<=\\p{Ll})\\p{Lu}", "\\p{Lu}(?=\\p{Lu}\\p{Ll})", "\\p{Ll}(?=\\p{Lu})",
  // A letter right after the end of a sentence, or on its own where only a few make a word.
  "(?<=[.!?,;:\u2026)])\\p{L}", "(?<!\\S)(?![\u00c0\u00c8\u00c9\u00d2\u00d3\u00d4\u00e0\u00e8\u00e9\u00f2\u00f3\u00f4])\\p{L}(?!\\p{L})",
  // Marks and quotes that face the wrong way, and an apostrophe inside a word that is no contraction.
  "(?<=[\\p{L}\\p{N}.,!?])[\u201c\u2018]", "[\u201c\u2018\u00a1\u00bf\u00a5](?!\\S)", "(?<!\\S)\u201d", "\u201d(?=[\\p{L}\\p{N}])",
  "(?<=\\p{L}\\p{L})\u2019(?!(?:s|t|d|m|re|ve|ll|S|T|D|M|RE|VE|LL)(?!\\p{L}))(?=\\p{L})",
  // A symbol touching a word.
  "[\u2020\u2021\u2030\u00a7\u00b6\\p{Sm}\\p{Sc}\u00a6](?=\\p{L})", "(?<=\\p{L})[\u2020\u2021\u2030\u00a7\u00b6\\p{Sm}\\p{Sc}\u00a6\u00b7\u201a\u201e\u2039]", "(?<=\\p{L}\\p{L})\u00aa", "(?<=\\p{L})[\u00a1\u00bf]",
].join("|")})`, "gu");
const oddities = (text: string) => text.match(ODD)?.length ?? 0;
