// The rhyming dictionary's data, built at build time from the files in data/rhymes (see data/rhymes/README.md).
//
// encodeRhymeData() turns cmudict.dict and common-words.txt into one compact text file, and rhymeDataFile() gzips
// it for the renderer, which loads it the first time the Rhymes panel opens (features/rhymes/load.ts). The format:
//
//   line 1   a notice naming the sources and their copyrights
//   line 2   the phone table: every ARPAbet phone with stress (AA0 AA1 ...), space separated; phone i is written as
//            the character with code 33 + i
//   then     one line per word, sorted: a character whose code is 48 + the length of the prefix shared with the
//            previous word, the rest of the word, ":" for a common word or ";" for a rare one, then each
//            pronunciation as phone characters, separated by spaces
//
// Run as a script to rebuild common-words.txt from a downloaded ESDB/SCOWL scowl-pre.txt:
//   node apps/desktop/scripts/rhyme-data.mjs --common-words path/to/scowl-pre.txt
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
export const RHYME_DATA_DIR = join(here, "../data/rhymes");
/** Where the built file is served from, relative to the page. */
export const RHYME_DATA_PATH = "rhymes/rhymes.bin";

const NOTICE = "Cold Open rhyming dictionary. Pronunciations: CMUdict, Copyright (C) 1993-2015 Carnegie Mellon University, BSD-2-Clause. "
  + "Common-word list from ESDB/SCOWL, Copyright 2000-2026 by Kevin Atkinson. Full notices are in THIRD_PARTY_NOTICES.md and licenses/.";

const VOWELS = ["AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"];
const CONSONANTS = ["B", "CH", "D", "DH", "F", "G", "HH", "JH", "K", "L", "M", "N", "NG", "P", "R", "S", "SH", "T", "TH", "V", "W", "Y", "Z", "ZH"];
const PHONES = [...VOWELS.flatMap((v) => [`${v}0`, `${v}1`, `${v}2`]), ...CONSONANTS];
const WORD = /^[a-z'][a-z'.-]*$/;
/** Longest shared prefix written; the prefix character is read by position, so any code is safe. */
const MAX_PREFIX = 60;

/** Pronunciations by word from cmudict.dict text. Comments ("# place, danish") and odd entries are dropped. */
export function parseCmudict(text) {
  const words = new Map();
  for (const line of text.split("\n")) {
    const body = line.split("#")[0].trim();
    if (!body) continue;
    const [head, ...phones] = body.split(/\s+/);
    const word = head.replace(/\(\d+\)$/, "");
    if (!WORD.test(word) || !phones.length) continue;
    if (phones.some((phone) => !PHONES.includes(phone))) throw new Error(`Unknown phone in cmudict line: ${line}`);
    const list = words.get(word) ?? [];
    const pron = phones.join(" ");
    if (!list.includes(pron)) list.push(pron);
    words.set(word, list);
  }
  return words;
}

/** The words in common-words.txt ("#" lines are its notice). */
export function parseCommonWords(text) {
  return new Set(text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")));
}

/** The compact text described above, from a cmudict.dict text and a set of common words. */
export function encodeRhymeData(cmudict, common) {
  const words = parseCmudict(cmudict);
  const code = new Map(PHONES.map((phone, index) => [phone, String.fromCharCode(33 + index)]));
  const lines = [NOTICE, PHONES.join(" ")];
  let previous = "";
  for (const word of [...words.keys()].sort()) {
    let shared = 0;
    while (shared < MAX_PREFIX && shared < word.length && shared < previous.length && word[shared] === previous[shared]) shared++;
    const prons = words.get(word).map((pron) => pron.split(" ").map((phone) => code.get(phone)).join(""));
    lines.push(`${String.fromCharCode(48 + shared)}${word.slice(shared)}${common.has(word) ? ":" : ";"}${prons.join(" ")}`);
    previous = word;
  }
  return lines.join("\n") + "\n";
}

/** The gzipped file the app ships, built from data/rhymes. */
export function rhymeDataFile(dir = RHYME_DATA_DIR) {
  const text = encodeRhymeData(readFileSync(join(dir, "cmudict.dict"), "utf8"), parseCommonWords(readFileSync(join(dir, "common-words.txt"), "utf8")));
  return gzipSync(Buffer.from(text, "utf8"), { level: 9 });
}

/** The files rhymeDataFile() reads. */
export const RHYME_SOURCE_FILES = ["cmudict.dict", "common-words.txt"];

/**
 * rhymeDataFile(), rebuilt only when a source file changes (by modification time and size), so the dev server
 * serves fresh data after data/rhymes is edited without rebuilding on every request.
 */
export function rhymeDataCache(dir = RHYME_DATA_DIR) {
  let key = "", file = null;
  return () => {
    const now = RHYME_SOURCE_FILES.map((name) => { const stat = statSync(join(dir, name)); return `${stat.mtimeMs}:${stat.size}`; }).join("|");
    if (now !== key || !file) { file = rhymeDataFile(dir); key = now; }
    return file;
  };
}

// ESDB/SCOWL's scowl-pre.txt (https://github.com/en-wl/wordlist, data/scowl-pre.txt): one line per word group,
// "SIZE [REGION] [tags] ...: [VARIANT-INFO:] LEMMA <pos> (usage): derived, forms". Sizes run from 35 (most common)
// to 95; 60 is SCOWL's default spell-checking size. Only American or region-free sizes and American spellings
// count, so nothing from the Australian list (which carries its own notice) or sizes above 80 (UKACD) is used.
const VARIANT = /^[ABZCD_][.=?v~V\-@x]?( [ABZCD_][.=?v~V\-@x]?)*$/;
const american = (info) => {
  const match = /^([ABZCD_]?)([.=?v~V\-@x]?)$/.exec(info);
  return !!match && (match[1] === "" || match[1] === "A" || match[1] === "_") && /^[.=?v]?$/.test(match[2]);
};

/** The smallest SCOWL size of every word that is not a name, lowercased, and the words SCOWL marks offensive. */
export function scowlSizes(text) {
  const sizes = new Map(), offensive = new Set();
  for (let line of text.split("\n")) {
    if (!line || line.startsWith("#") || /^\s/.test(line)) continue;
    const comment = line.indexOf(" #");
    if (comment >= 0) line = line.slice(0, comment);
    const segments = line.split(": ");
    if (segments.length < 2) continue;
    const tokens = segments[0].split(" ");
    let size = Infinity;
    // A size counts when no region or category follows it ("60 US [town]" counts; "50 AU", "50 hacker" don't).
    for (let i = 0; i < tokens.length; i++) {
      if (/^\d+\+?$/.test(tokens[i]) && /^(US|\[.*)?$/.test(tokens[i + 1] ?? "")) size = Math.min(size, parseInt(tokens[i], 10));
    }
    if (size === Infinity) continue;
    let at = 1;
    if (segments.length >= 3 && VARIANT.test(segments[1])) {
      if (!segments[1].split(" ").some(american)) continue;
      at = 2;
    }
    const lemma = segments[at].split(" ")[0];
    // Abbreviations, acronyms and symbols (a.m., BBC, Cd, ftp, PowerPC) are not words to rhyme with; leaving them
    // out makes them rare.
    const bare = lemma === "-" ? "" : lemma.replace(/^[-@!]/, "").replace(/[*\-@~!†]+$/, "");
    if (/<abbr/.test(segments[at]) || /.[A-Z]/.test(bare) || (bare && !/[aeiouy]/i.test(bare))) continue;
    const words = bare ? [bare] : [];
    for (const part of segments.slice(at + 1).join(": ").replace(/[()]/g, "").split(/ \| |, /)) {
      const variant = /^([^ :]*): (.*)$/.exec(part.trim());
      if (variant && !american(variant[1])) continue;
      const word = (variant ? variant[2] : part.trim());
      if (word && word !== "-") words.push(word);
    }
    for (const raw of words) {
      // SCOWL capitalizes names and places (Dwight, Lyme); they count as rare too. "I", "I'm" and the like don't.
      if (/^[A-Z]/.test(raw) && !/^I('|$)/.test(raw)) continue;
      const word = raw.replace(/[*\-@~!†]+$/, "").toLowerCase();
      if (!word) continue;
      if (size < (sizes.get(word) ?? Infinity)) sizes.set(word, size);
      if (/\(offensive/.test(segments[at])) offensive.add(word);
    }
  }
  return { sizes, offensive };
}

/** The data sources and their notices (data/rhymes/sources.json), as prepare-licenses.mjs lists them. */
export function rhymeSources() {
  return JSON.parse(readFileSync(join(RHYME_DATA_DIR, "sources.json"), "utf8")).sources;
}

/**
 * Copy each data source's notice into a licenses folder as <name>@<version>/LICENSE and return its
 * components.json entry. Every build that ships the dictionary carries these (apps/desktop/scripts/package.mjs).
 */
export function writeRhymeNotices(folder) {
  const repo = join(here, "../../..");
  return rhymeSources().map((source) => {
    const id = `${source.name}@${source.version}`;
    const text = readFileSync(join(repo, source.notice));
    if (!text.toString("utf8").trim()) throw new Error(`The notice for ${source.name} (${source.notice}) is empty.`);
    mkdirSync(join(folder, id), { recursive: true });
    writeFileSync(join(folder, id, "LICENSE"), text);
    return { kind: "data", name: source.name, version: source.version, license: source.license, repository: source.repository, files: [`${id}/LICENSE`] };
  });
}

/** SCOWL size up to which a word counts as common. */
export const COMMON_SIZE = 60;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--common-words");
  if (at < 0 || !process.argv[at + 1]) {
    console.error("Usage: node apps/desktop/scripts/rhyme-data.mjs --common-words path/to/scowl-pre.txt");
    process.exit(1);
  }
  const { sizes, offensive } = scowlSizes(readFileSync(process.argv[at + 1], "utf8"));
  const cmudict = parseCmudict(readFileSync(join(RHYME_DATA_DIR, "cmudict.dict"), "utf8"));
  const common = [...cmudict.keys()].filter((word) => (sizes.get(word) ?? Infinity) <= COMMON_SIZE && !offensive.has(word)).sort();
  const notice = readFileSync(join(here, "../../../licenses/scowl-Copyright"), "utf8").split("\n===")[0].trim();
  const header = [
    `CMUdict words at ESDB/SCOWL size ${COMMON_SIZE} or smaller (American or no region), excluding names, places,`,
    "abbreviations, acronyms and words SCOWL marks offensive.",
    "Generated by apps/desktop/scripts/rhyme-data.mjs --common-words from scowl-pre.txt; see README.md here.",
    "", ...notice.split("\n"),
  ].map((line) => `# ${line}`.trimEnd());
  writeFileSync(join(RHYME_DATA_DIR, "common-words.txt"), [...header, ...common].join("\n") + "\n");
  console.log(`Wrote ${common.length} common words.`);
}
