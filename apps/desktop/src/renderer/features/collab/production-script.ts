import {
  captureScriptNotes, changedSpan, increasing, LEGACY_CAST_KEY, pageLocks, readStoredCast, sameFormatting, ScreenplayDoc, type Paragraph, type Run,
} from "@screenplay/engine";

function replaceRuns(from: number, to: number, before: Run[], runs: Run[]) {
  // A single action paragraph can span pages. Keep unchanged text in place
  // when both versions have the same formatting throughout.
  if (before.length === 1 && runs.length === 1 && sameFormatting(before[0]!, runs[0]!)) {
    const span = changedSpan(before[0]!.text, runs[0]!.text);
    return { from: from + span.from, to: from + span.to, fragment: { runs: [{ ...runs[0]!, text: span.text }], paragraphs: [] } };
  }
  return { from, to, fragment: { runs, paragraphs: [] } };
}

// Two writers can change distant scenes between publications. Sending the whole
// stretch between them can use up Backlot's connection limit in a few minutes.
function publishEdits(doc: ScreenplayDoc, old: string[], next: string[], paragraphs: Paragraph[]): boolean {
  let start = 0, end = old.length, until = next.length;
  while (start < end && start < until && old[start] === next[start]) start++;
  if (start === end && start === until) return false;
  while (end > start && until > start && old[end - 1] === next[until - 1]) { end--; until--; }

  // Leave matching paragraphs in place, including when a split or scene move
  // shifted their indices. Each key includes the paragraph's ID and formatting.
  const current = doc.paragraphs();
  const matches: [number, number][] = [];
  for (let j = start; j < until; j++) {
    const id = paragraphs[j]!.id;
    let i = j;
    if (current[j]?.id !== id) {
      if (!doc.has(id)) continue;
      i = doc.indexOf(id);
    }
    if (i >= start && i < end && old[i] === next[j]) matches.push([i, j]);
  }
  const keep = increasing(matches.map(([i]) => i)).map(k => matches[k]!);
  keep.push([end, until]);
  const offset = (i: number) => i === current.length ? doc.body.length : doc.range(current[i]!.id).start - 1;
  const parts = [];
  let oldStart = start, newStart = start;
  for (const [oldEnd, newEnd] of keep) {
    if (oldStart !== oldEnd || newStart !== newEnd) {
      const from = offset(oldStart), to = offset(oldEnd);
      // Keep the original break for a wording or formatting change. Replacing
      // its ID would make the engine check every paragraph for duplicates.
      if (oldEnd === oldStart + 1 && newEnd === newStart + 1 &&
          JSON.stringify({ ...current[oldStart], runs: paragraphs[newStart]!.runs }) === next[newStart]) {
        parts.push(replaceRuns(from + 1, to, current[oldStart]!.runs, paragraphs[newStart]!.runs));
      } else {
        parts.push({ from, to, fragment: { runs: [], paragraphs: paragraphs.slice(newStart, newEnd) } });
      }
    }
    oldStart = oldEnd + 1;
    newStart = newEnd + 1;
  }
  doc.replaceFragments(parts);
  return true;
}

/**
 * The production room has its own document. Only the screenplay, page locks and cast names
 * cross over. A regular reader or co-writer still gets the full draft, including the workbench.
 */
export class ProductionScript {
  readonly doc = new ScreenplayDoc();
  private previous?: string[];

  update(source: ScreenplayDoc) {
    const script = source.toScript(), target = this.doc;
    const cast = readStoredCast(source, () => false).characters.map(({ id, name, aliases, cueIds }) => ({ id, name, aliases, cueIds }));
    const locked = pageLocks(source);
    const meta = (name: string, value: unknown) => {
      if (value === undefined) target.meta.delete(name);
      else if (JSON.stringify(target.meta.get(name)) !== JSON.stringify(value)) target.meta.set(name, value);
    };
    const next = script.paragraphs.map(p => JSON.stringify(p));
    target.ydoc.transact(() => {
      if (!this.previous) target.load(script);
      else {
        const fdxChanged = JSON.stringify(target.meta.get("fdx")) !== JSON.stringify(script.fdx);
        meta("titlePage", script.titlePage);
        meta("template", script.template);
        meta("fdx", script.fdx);
        const edited = publishEdits(target, this.previous, next, script.paragraphs);
        if (fdxChanged || (edited && target.scriptNoteAnchors.size)) captureScriptNotes(target);
      }
      // Anchors in the source point at that room's Yjs identities. Use their resolved positions.
      meta("pageLocks", locked ? { pages: locked } : source.meta.get("pageLocks") === null ? null : undefined);
      meta(LEGACY_CAST_KEY, cast.length ? { cast } : undefined);
    });
    this.previous = next;
  }
}
