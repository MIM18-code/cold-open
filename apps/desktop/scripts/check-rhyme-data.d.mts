// Types for check-rhyme-data.mjs, which the tests import.
export const MIN_RHYME_WORDS: number;
export const PERFECT_SAMPLES: [string, string][];
export const LAST_SYLLABLE_SAMPLES: [string, string][];
export const MAX_MALFORMED: number;
export function checkRhymeData(gzipped: Uint8Array): number;
