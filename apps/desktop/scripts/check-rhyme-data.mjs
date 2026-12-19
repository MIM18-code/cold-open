// Checks a built rhyming dictionary (rhymes.bin) the way the app reads it: unpack it, index it with the Rhymes
// panel's own parser, and look up a few words. package.mjs and scripts/verify-release.mjs run it, so a damaged or
// truncated file never ships.
import { gunzipSync } from "node:zlib";

import { buildRhymeIndex, findRhymes } from "../src/renderer/features/rhymes/rhymes.ts";

/** Fewer words than this means the file was cut short; CMUdict has about 126,000. */
export const MIN_RHYME_WORDS = 100_000;

/** Words and a perfect rhyme each must have. */
export const PERFECT_SAMPLES = [["night", "light"], ["love", "above"], ["time", "rhyme"]];
/** Words and a last-syllable rhyme each must have. */
export const LAST_SYLLABLE_SAMPLES = [["day", "yesterday"], ["snow", "rainbow"]];
/** The share of rows that may fail to parse; a row naming a phone the table lacks always fails the check. */
export const MAX_MALFORMED = 0.001;

/** Throws unless the gzipped data indexes into a full dictionary that finds the sample rhymes. Returns its word count. */
export function checkRhymeData(gzipped) {
  let text;
  try { text = gunzipSync(gzipped).toString("utf8"); } catch (error) { throw new Error(`rhymes.bin isn't valid gzip: ${error.message}`); }
  const index = buildRhymeIndex(text);
  const unknown = index.skipped.unknownPhone;
  if (unknown) throw new Error(`rhymes.bin has ${unknown} ${unknown === 1 ? "row" : "rows"} with unknown phones.`);
  if (index.skipped.malformed > index.rows * MAX_MALFORMED) throw new Error(`rhymes.bin has ${index.skipped.malformed} of ${index.rows} rows that don't parse.`);
  if (index.words.length < MIN_RHYME_WORDS) throw new Error(`rhymes.bin has ${index.words.length} words; expected over ${MIN_RHYME_WORDS}.`);
  if (!/CMUdict/.test(text.slice(0, text.indexOf("\n")))) throw new Error("rhymes.bin lacks its notice line.");
  const found = (word) => {
    const result = findRhymes(index, word, { includeRare: true });
    return result.kind === "found" ? result.pronunciations : [];
  };
  for (const [word, rhyme] of PERFECT_SAMPLES) {
    if (!found(word).some((p) => p.perfect.some((group) => group.words.some((w) => w.word === rhyme)))) throw new Error(`rhymes.bin doesn't rhyme "${word}" with "${rhyme}".`);
  }
  for (const [word, rhyme] of LAST_SYLLABLE_SAMPLES) {
    if (!found(word).some((p) => p.lastSyllable?.some((w) => w.word === rhyme))) throw new Error(`rhymes.bin doesn't list "${rhyme}" as a last-syllable rhyme for "${word}".`);
  }
  return index.words.length;
}
