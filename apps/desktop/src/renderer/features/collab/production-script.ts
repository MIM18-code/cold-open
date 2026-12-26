import { captureScriptNotes, LEGACY_CAST_KEY, pageLocks, readStoredCast, ScreenplayDoc } from "@screenplay/engine";

/**
 * The production room has its own document. Only the screenplay, page locks and cast names
 * cross over. A regular reader or co-writer still gets the full draft, including the workbench.
 */
export class ProductionScript {
  readonly doc = new ScreenplayDoc();
  private previous: string[] = [];

  update(source: ScreenplayDoc) {
    const script = source.toScript(), target = this.doc;
    const cast = readStoredCast(source, () => false).characters.map(({ id, name, aliases, cueIds }) => ({ id, name, aliases, cueIds }));
    const locked = pageLocks(source);
    const meta = (name: string, value: unknown) => {
      if (value === undefined) target.meta.delete(name);
      else if (JSON.stringify(target.meta.get(name)) !== JSON.stringify(value)) target.meta.set(name, value);
    };
    const next = script.paragraphs.map(p => JSON.stringify(p));
    const old = this.previous;
    // Replace only the changed paragraphs. Reloading a feature for every keystroke
    // would consume Backlot's entire connection budget in a few pages of typing.
    let start = 0, end = old.length, until = next.length;
    while (start < end && start < until && old[start] === next[start]) start++;
    while (end > start && until > start && old[end - 1] === next[until - 1]) { end--; until--; }
    target.ydoc.transact(() => {
      if (!old.length) target.load(script);
      else {
        const fdxChanged = JSON.stringify(target.meta.get("fdx")) !== JSON.stringify(script.fdx);
        meta("titlePage", script.titlePage);
        meta("template", script.template);
        meta("fdx", script.fdx);
        if (end !== start || until !== start) {
          const paragraphs = target.paragraphs();
          const offset = (i: number) => i === paragraphs.length ? target.body.length : target.range(paragraphs[i]!.id).start - 1;
          target.replaceFragment(offset(start), offset(end), { runs: [], paragraphs: script.paragraphs.slice(start, until) });
        }
        if (fdxChanged || (target.scriptNoteAnchors.size && (end !== start || until !== start))) captureScriptNotes(target);
      }
      // Anchors in the source point at that room's Yjs identities. Use their resolved positions.
      meta("pageLocks", locked ? { pages: locked } : source.meta.get("pageLocks") === null ? null : undefined);
      meta(LEGACY_CAST_KEY, cast.length ? { cast } : undefined);
    });
    this.previous = next;
  }
}
