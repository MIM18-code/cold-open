// Line wrapping for pagination. Kept apart from pagination.ts so tests can check it against the loop it replaces
// without making it part of the engine's exports.

/**
 * East Asian wide characters in the Basic Multilingual Plane fill two Courier columns. (Emoji and other astral
 * characters are two UTF-16 units, so index arithmetic already counts them as two.) Lines may break between them.
 */
export const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u3098\u309B-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

/** CJK line-breaking rules (kinsoku): closing punctuation never starts a line, and opening brackets never end one. */
const NO_LINE_START = /[、。，．・：；？！ー々〟」』）］｝〕〉》】〙〗ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ]/;
const NO_LINE_END = /[「『（［｛〔〈《【〘〖〝]/;

let segmenter: Intl.Segmenter | undefined;
/**
 * The grapheme segmenter, made when text with a wide character first needs one, and kept. It is not made when this
 * module loads: the phone's JavaScript engine (Hermes) has no Intl.Segmenter, and text with no wide character has
 * never needed one. Where there is none, wrapping text with a wide character throws here, as it always has.
 */
function graphemes(): Intl.Segmenter {
  return segmenter ??= new Intl.Segmenter("en", { granularity: "grapheme" });
}

/** A grapheme that holds one of these is an emoji, two columns wide: half of an astral character, or U+FE0F, which draws a symbol as one. */
const EMOJI = /[\uD800-\uDBFF\uFE0F]/;

/**
 * Where each character of a text with wide characters sits, in Courier columns, worked out as far as it is asked
 * for. A grapheme is two columns when it holds a wide character or an emoji, else one, and its columns are counted
 * at its first character, so a grapheme starts at i exactly where at[i + 1] is more than at[i].
 *
 * The text is cut into graphemes a stretch at a time. Where a grapheme ends depends on the characters before it in
 * that grapheme and on the one character after it, so every grapheme of a stretch but its last is what the whole
 * text would give; the last may run on, and waits for the next stretch.
 */
export class Columns {
  /** at[i] is the columns before character i, for every i up to `done`. Read it, do not change it. */
  readonly at: number[] = [0];
  /** Characters settled so far: the start of a grapheme, or the end of the text. */
  done = 0;
  readonly text: string;
  private stretch: number;
  private readonly segmenter: Intl.Segmenter;

  constructor(text: string, stretch = 256) {
    this.text = text;
    this.stretch = Math.max(1, stretch);
    // Asked for here, before any column is read, so that where there is no segmenter a wrap of wide text fails
    // when it is made, as it did when the whole text was cut up at once.
    this.segmenter = graphemes();
  }

  /** Settles one more stretch: at least one more grapheme, when any are left. */
  more(): void {
    const { text, at } = this, start = this.done;
    while (this.done === start && start < text.length) {
      let stop = Math.min(text.length, start + this.stretch);
      // Half an astral character is a different character to the segmenter, so a stretch never ends inside one.
      if (stop < text.length && (text.charCodeAt(stop) & 0xFC00) === 0xDC00 && (text.charCodeAt(stop - 1) & 0xFC00) === 0xD800) stop++;
      for (const { index, segment } of this.segmenter.segment(text.slice(start, stop))) {
        const end = start + index + segment.length;
        if (end === stop && stop < text.length) break;
        const before = at[at.length - 1]!, after = before + (WIDE.test(segment) || EMOJI.test(segment) ? 2 : 1);
        for (let k = 0; k < segment.length; k++) at.push(after);
        this.done = end;
      }
      // Longer stretches as the text is read further; and a grapheme longer than the stretch needs a longer one.
      if (this.stretch < 8192 || this.done === start) this.stretch *= 2;
    }
  }

  /** Columns before character i. */
  col(i: number): number {
    while (this.done < i && this.done < this.text.length) this.more();
    return this.at[i]!;
  }

  /** Whether a grapheme starts at i, or the text ends there. */
  whole(i: number): boolean {
    return i === this.text.length || this.col(i + 1) > this.at[i]!;
  }

  /** Whether [from, to) is at most `limit` columns, settling no more of the text than it takes to tell. */
  fits(from: number, to: number, limit: number): boolean {
    const before = this.col(from);
    // Columns only grow, so once the settled text is too wide the rest need not be read.
    while (this.done < to && this.at[this.done]! - before <= limit) this.more();
    return this.done >= to && this.at[to]! - before <= limit;
  }
}

/**
 * The least columns a wrap of the first `end` characters of a text has to print, for an `end` that only moves
 * forward: the columns of the graphemes that lie whole in those characters and do not start with a space or a
 * return. A grapheme of one character that is not wide counts one column, though alone it may be an emoji's two.
 * The count stops once it passes `most`.
 *
 * Why the wrap prints at least that many: only spaces and returns fall between its lines, so each of those
 * graphemes starts on a line. If the first `end` characters hold a wide character the wrap counts their columns,
 * which are at least these, for graphemes that lie whole in a first part of a text are graphemes of the part. If
 * they hold none it counts characters, and a grapheme with no wide character in it has at least as many characters
 * as it is given columns here. A line then holds at most `lineRoom` of them.
 */
export function solidColumns(text: string, stretch?: number): (end: number, most: number) => number {
  const columns = new Columns(text, stretch);
  // `next` is the start of the first grapheme not yet counted.
  let next = 0, solid = 0;
  return (end, most) => {
    const until = Math.min(end, text.length);
    while (next < until && solid <= most) {
      // The grapheme that starts at `next` ends where the next one starts.
      let after = next + 1;
      while (after < text.length && !columns.whole(after)) after++;
      if (after > until) break;
      const code = text.charCodeAt(next);
      if (code !== 32 && code !== 10) {
        // Half an astral character, or U+FE0F, standing alone is two columns in one character that is not wide.
        const lone = after - next === 1 && !(code >= 0x1100 && WIDE.test(text[next]!));
        solid += lone ? 1 : columns.col(after) - columns.col(next);
      }
      next = after;
    }
    return solid;
  };
}

/**
 * The most columns the wrapper puts on a line of `limit` columns, by the count solidColumns keeps. Text with no
 * wide character: `limit` characters and a hyphen hanging past the margin. Text with one: a line always takes its
 * first grapheme, which may be two columns where `limit` is one, and then a hyphen may hang.
 */
export function lineRoom(limit: number, wide: boolean): number {
  return Math.max(limit, wide ? 2 : 1) + 1;
}

/** A wrap that finds its lines as they are asked for, so the first lines of a long paragraph do not cost all of it. */
export interface Wrapping {
  /** The lines found so far, in order, as [from, to) ranges. Read it, do not change it. */
  readonly lines: readonly [number, number][];
  /** Wraps on until there are `count` lines or the text ends. Says whether there are that many. */
  more(count: number): boolean;
}

/**
 * Wraps text at spaces and after hyphens; a word longer than the line is broken. The first line may have its own
 * width (a hanging or indented first line). `offset` is added to every range, for text cut from a longer one.
 * `wide` says whether the text holds a wide character, for a caller that knows; left out, the text is searched.
 */
export function wrapping(text: string, firstWidth: number, width: number, offset = 0, wide = WIDE.test(text)): Wrapping {
  const lines: [number, number][] = [];
  // Column offsets and grapheme boundaries, only for text with wide characters; everything else keeps plain
  // index arithmetic. A grapheme is two columns when wide or an emoji, else one, and a line never ends inside one.
  // They are worked out as the wrap reaches them, so the first lines of a long paragraph do not cost all of it.
  const cols = wide ? new Columns(text) : undefined;
  const fits = (from: number, to: number, limit: number) => cols ? cols.fits(from, to, limit) : to - from <= limit;
  const whole = (i: number) => !cols || cols.whole(i);
  const reach = (from: number, limit: number) => {
    if (!cols) return from + limit;
    let i = from;
    while (i < text.length && cols.col(i + 1) - cols.col(from) <= limit) i++;
    while (i > from + 1 && !whole(i)) i--;
    while (i < text.length && (i <= from || !whole(i))) i++;
    return i;
  };
  // The next hard return is looked up once per return, not once per line: searching from every line start of a
  // long paragraph with no return made wrapping take time growing with the square of its length. -1: no more.
  let start = 0, nextHard = -2, done = false;
  const more = (count: number) => {
    while (!done && lines.length < count) {
      if (!(start < text.length)) {
        if (!lines.length) lines.push([offset, offset]);
        done = true;
        break;
      }
      const limit = Math.max(1, lines.length ? width : firstWidth);
      if (nextHard !== -1 && nextHard < start) nextHard = text.indexOf("\n", start);
      const hard = nextHard;
      const end = hard >= 0 ? hard : text.length;
      if (fits(start, end, limit)) {
        lines.push([start + offset, end + offset]);
        if (hard < 0) {
          done = true;
          break;
        }
        start = hard + 1;
        if (start === text.length) lines.push([start + offset, start + offset]);
        continue;
      }
      let cut = -1, next = -1;
      // A hyphen just past the margin hangs there, ending the line (measured: Final Draft prints 62-character
      // action lines that end in a hyphen).
      const hang = reach(start, limit);
      if (text[hang] === "-" && text[hang - 1] !== " " && text[hang + 1] !== "-" && whole(hang + 1)) {
        cut = next = hang + 1;
      }
      for (let i = hang; i > start && cut < 0; i--) {
        if (cols && whole(i) && (WIDE.test(text[i - 1]!) || WIDE.test(text[i] ?? "")) && !NO_LINE_START.test(text[i] ?? "") && !NO_LINE_END.test(text[i - 1]!)) {
          cut = next = i;
          break;
        }
        if (text[i] === " " && whole(i + 1)) {
          cut = i;
          next = i;
          break;
        }
        // Final Draft also breaks after a hyphen inside a word (not after an em dash; measured).
        if (text[i - 1] === "-" && i - 1 > start && text[i - 2] !== " " && i < end && text[i] !== "-" && whole(i)) {
          cut = next = i;
          break;
        }
      }
      if (cut < 0) cut = next = hang;
      lines.push([start + offset, cut + offset]);
      start = next;
      while (text[start] === " ") start++;
      // A hanging hyphen or trailing spaces before a soft return already ended the line, so consume that break.
      if (text[start] === "\n") {
        start++;
        if (start === text.length) lines.push([start + offset, start + offset]);
      }
    }
    return lines.length >= count;
  };
  return { lines, more };
}

/** Every line of a wrap, as [from, to) ranges. */
export function wrapLines(text: string, firstWidth: number, width: number): [number, number][] {
  const wrap = wrapping(text, firstWidth, width);
  wrap.more(Infinity);
  return wrap.lines as [number, number][];
}
