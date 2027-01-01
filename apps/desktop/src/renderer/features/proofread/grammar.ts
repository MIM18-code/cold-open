// Grammar findings for the open script. A reading is kept for each paragraph object, which the document replaces only
// when the paragraph changes, so after typing only the edited line goes back to the helper.
import { type Finding, type GrammarReading, type Paragraph, grammarFindings, grammarText, hasGrammar, isEnglish } from "@screenplay/engine";

import { GRAMMAR_BATCH, GRAMMAR_CHARS, type GrammarReply } from "../../../shared/channels/proofread.ts";

export class GrammarCache {
  private readonly ask: (texts: string[]) => Promise<GrammarReply>;
  private readonly readings = new WeakMap<Paragraph, GrammarReading>();
  private shown = new WeakMap<Paragraph, Finding[]>();
  private names = new Set<string>();
  private namesKey = "";
  /** This copy of the app has no helper, or it keeps failing. */
  private missing = false;
  /** The last read gave up before the end. */
  private failed = false;
  /** The helper can tell the language of a long line. A short one goes by the rest of the script. */
  private english = true;

  /** Whether grammar can be checked at all. */
  get available(): boolean {
    return !this.missing && !this.failed;
  }

  constructor(ask: (texts: string[]) => Promise<GrammarReply>) {
    this.ask = ask;
  }

  /** Read the paragraphs not read yet, a few at a time. Resolves to whether there is anything new to show. */
  async read(paragraphs: readonly Paragraph[], wanted: () => boolean, progress: () => void = () => undefined): Promise<boolean> {
    let fresh = this.takeNames(paragraphs);
    const english = isEnglish(paragraphs);
    if (english !== this.english) { this.english = english; this.shown = new WeakMap(); fresh = true; }
    const unread = paragraphs.filter((paragraph) => this.unread(paragraph));
    for (let i = 0; i < unread.length && !this.missing; i += GRAMMAR_BATCH) {
      if (!wanted()) return false;
      const batch = unread.slice(i, i + GRAMMAR_BATCH);
      // The next change asks again for what the helper failed on twice.
      let read = await this.readBatch(batch);
      if (!wanted()) return false;
      if (!read) {
        read = await this.readBatch(batch);
        if (!wanted()) return false;
      }
      this.failed = !read;
      if (!read) break;
      // The first read of a long script takes several seconds. Show the start of it meanwhile.
      if ((i / GRAMMAR_BATCH) % 10 === 0) progress();
    }
    return fresh || unread.length > 0;
  }

  private unread(paragraph: Paragraph): boolean {
    if (!hasGrammar(paragraph) || this.readings.has(paragraph)) return false;
    const text = grammarText(paragraph);
    return text.length <= GRAMMAR_CHARS && /\p{L}/u.test(text);
  }

  private async readBatch(batch: Paragraph[]): Promise<boolean> {
    if (this.missing) return false;
    let reply: GrammarReply;
    try { reply = await this.ask(batch.map(grammarText)); } catch { reply = "retry"; }
    if (reply === null) this.missing = true;
    if (!Array.isArray(reply)) return false;
    batch.forEach((paragraph, n) => { this.readings.set(paragraph, reply[n]!); this.shown.delete(paragraph); });
    return true;
  }

  /** Whether the findings for a paragraph come from its words as they are now, and not from carry(). */
  knows(paragraph: Paragraph): boolean {
    return this.readings.has(paragraph);
  }

  /** Read one paragraph ahead of the rest. */
  async readNow(paragraph: Paragraph): Promise<boolean> {
    return this.knows(paragraph) || this.unread(paragraph) && await this.readBatch([paragraph]);
  }

  findings(paragraphs: readonly Paragraph[]): Finding[] {
    const out: Finding[] = [];
    for (const paragraph of paragraphs) {
      let found = this.shown.get(paragraph);
      if (!found) {
        const reading = this.readings.get(paragraph);
        if (!reading) continue;
        this.shown.set(paragraph, (found = this.english || grammarText(paragraph).length >= 20 ? grammarFindings(paragraph, reading, this.names) : []));
      }
      for (const finding of found) out.push(finding);
    }
    return out;
  }

  /** Keep an edited line's findings on either side of the edit until it is read again, so the marks don't blink. */
  carry(was: Paragraph, now: Paragraph): void {
    const found = this.shown.get(was);
    if (!found?.length || this.missing || this.readings.has(now) || !hasGrammar(now)) return;
    const a = grammarText(was), b = grammarText(now), most = Math.min(a.length, b.length);
    let start = 0, end = 0;
    while (start < most && a[start] === b[start]) start++;
    while (end < most - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const shift = b.length - a.length;
    this.shown.set(now, found.flatMap((finding) => finding.to <= start ? [finding]
      : finding.from >= a.length - end ? [{ ...finding, from: finding.from + shift, to: finding.to + shift }] : []));
  }

  /** The script's character names, which tell "Mikes truck" from "the cars". A new name can change any line. */
  private takeNames(paragraphs: readonly Paragraph[]): boolean {
    const names = new Set<string>();
    for (const paragraph of paragraphs) if (paragraph.type === "character")
      for (const word of grammarText(paragraph).replace(/\(.*/s, "").toLowerCase().split(/[^\p{L}\p{N}'’-]+/u)) if (word.length > 1) names.add(word);
    const key = [...names].sort().join(" ");
    if (key === this.namesKey) return false;
    this.names = names;
    this.namesKey = key;
    this.shown = new WeakMap();
    return true;
  }
}
