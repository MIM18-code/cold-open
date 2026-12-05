// Where sentences end in a paragraph, for pagination's sentence breaks. Kept apart from pagination.ts so tests can
// check it against the regex it replaces without making it part of the engine's exports.

const STOP = /[.!?]/, CLOSER = /["'”’)\]]/, SPACE = /\s/;

/**
 * Offsets just past each sentence end in text[from, to), with where the next sentence starts. A sentence ends with
 * a run of . ! or ?, then any closing quotes and brackets, then white space (which may lie past `to`). One forward
 * pass: the regex this replaces, /[.!?]+["'”’)\]]*(?=\s)/g, rescanned a long run of punctuation from each of its
 * characters, so 50 KB of "." took seconds. The ends come one at a time, in order, so a caller that needs only
 * the first few of a long paragraph does not scan all of it.
 */
export function* sentenceEnds(text: string, from: number, to: number): Generator<{ end: number; next: number }> {
  // A regex's lastIndex is read as a whole number, so a fractional or negative start scans from the whole number.
  // The scan stops at the end of the text even when `to` lies past it, as the regex did.
  const stop = Math.min(to, text.length);
  for (let j = Math.max(0, Math.trunc(from) || 0); j < stop; ) {
    if (!STOP.test(text[j]!)) {
      j++;
      continue;
    }
    // The regex matched greedily and could not backtrack into a match: a shorter run is followed by a stop or a
    // closer, not white space. So a run that fails here fails from every start inside it too.
    let end = j;
    while (end < text.length && STOP.test(text[end]!)) end++;
    while (end < text.length && CLOSER.test(text[end]!)) end++;
    if (end < text.length && SPACE.test(text[end]!)) {
      let next = end;
      while (next < to && SPACE.test(text[next]!)) next++;
      if (end > from && next < to) yield { end, next };
    }
    j = end;
  }
}
