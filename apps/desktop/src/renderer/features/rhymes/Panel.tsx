import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { app } from "../../core/app.ts";
import { useApp, useSessionState, useSetting } from "../../core/hooks.ts";
import { insertAtCaret } from "./caret.ts";
import type { RhymeWord } from "./rhymes.ts";
import type { RhymeStore } from "./store.ts";

/**
 * After Return inserts a word, the script has the focus while the key may still be held. Its repeats would add
 * lines, so they are dropped until the key comes up.
 */
function holdReturnUntilReleased(): void {
  const keydown = (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    if (!event.repeat) { stop(); return; }
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const keyup = (event: KeyboardEvent) => { if (event.key === "Enter") stop(); };
  const stop = () => {
    window.removeEventListener("keydown", keydown, true);
    window.removeEventListener("keyup", keyup, true);
  };
  window.addEventListener("keydown", keydown, true);
  window.addEventListener("keyup", keyup, true);
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

export function RhymesPanel({ store }: { store: RhymeStore }) {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const [includeRare, setIncludeRare] = useSetting("rhymes.includeRare", false);
  const { readOnly } = useSessionState();
  const inScript = useApp((a) => !!a.editor && a.ui.view === "script");
  const input = useRef<HTMLInputElement>(null);
  const [choice, setChoice] = useState(0);

  // Opening the panel loads the dictionary and looks up the word at the caret.
  useEffect(() => {
    store.load();
    store.takeFromCaret(app);
  }, [store]);
  useEffect(() => {
    if (store.consumeFocus()) input.current?.focus();
  }, [store, store.focusRequest]);

  const query = store.query;
  // Debounce rapid typing so the worker doesn't queue stale scans, while keeping first open and clears immediate.
  useEffect(() => {
    if (!query.trim() || !store.answer) {
      store.search(query, includeRare);
      return;
    }
    const timer = setTimeout(() => store.search(query, includeRare), 50);
    return () => clearTimeout(timer);
  }, [store, store.ready, query, includeRare]);
  const current = store.ready ? store.answerFor(query, includeRare) : null;
  const result = current ?? (store.ready ? store.answer?.result ?? null : null);
  const stale = !current && !!result;
  useEffect(() => setChoice(0), [query]);

  const found = result?.kind === "found" ? result : null;
  const pronunciation = found ? found.pronunciations[Math.min(choice, found.pronunciations.length - 1)] : undefined;
  const canInsert = inScript && !readOnly;

  const copy = async (word: string) => {
    try {
      await navigator.clipboard.writeText(word);
      app.toast(`Copied “${word}”`, "success");
    } catch {
      app.toast("Couldn't copy to the clipboard.", "error");
    }
  };

  const words = (list: RhymeWord[]) => <ul className="rhymes-words">{list.map((item) => (
    <li key={item.word} className={`rhymes-word${item.rare ? " rare" : ""}`}>
      <button type="button" className="rhymes-copy"
        title={`${item.rare ? "Rare word. " : ""}${canInsert ? "Click to copy. Return inserts at cursor." : "Click or press Return to copy."}`}
        onClick={() => void copy(item.word)}
        onKeyDown={(e) => {
          // Return on a word inserts it, as the ↵ beside it does; a click still copies. A held key inserts once.
          if (e.key !== "Enter") return;
          if (e.repeat) { e.preventDefault(); return; }
          if (!canInsert) return;
          e.preventDefault();
          insertAtCaret(app, item.word);
          holdReturnUntilReleased();
        }}>{item.word}</button>
      {/* Return on the word does the same, so keyboard users skip this button. */}
      {canInsert && <button type="button" className="rhymes-insert" tabIndex={-1} aria-label={`Insert “${item.word}” at cursor`} title="Insert at cursor"
        onMouseDown={(e) => e.preventDefault()} onClick={() => insertAtCaret(app, item.word)}>↵</button>}
    </li>
  ))}</ul>;

  return <div className="rhymes-panel">
    <div className="rhymes-controls">
      <input ref={input} className="input" type="search" aria-label="Word to rhyme" placeholder="Word or phrase" spellCheck={false}
        value={store.query} onChange={(e) => store.setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape" && app.editor) { e.preventDefault(); app.editor.focus(); } }} />
      <label className="rhymes-toggle">
        <input type="checkbox" checked={includeRare} onChange={(e) => setIncludeRare(e.target.checked)} /> Include rare words
      </label>
      {!includeRare && pronunciation?.hiddenRare ? <p className="rhymes-note">{plural(pronunciation.hiddenRare, "rare word")} hidden</p> : null}
      {found && readOnly ? <p className="rhymes-note">This script is read-only. Click a word to copy.</p> : null}
    </div>
    <div className={`rhymes-results${stale ? " stale" : ""}`} aria-busy={stale} inert={stale}>
      {store.loading && <p className="rhymes-status" role="status" aria-live="polite">Loading rhymes…</p>}
      {store.error && <div className="rhymes-status" role="alert"><p>Couldn't load the rhyming dictionary. {store.error}</p>
        <button type="button" className="button" onClick={() => store.load()}>Try again</button></div>}
      {result?.kind === "empty" && <p className="rhymes-status">Type a word, or place your cursor on one in the script.</p>}
      {result?.kind === "unknown" && <p className="rhymes-status" role="status" aria-live="polite">No rhymes found for “{result.word}”. Try another spelling or a similar word.</p>}
      {found && pronunciation && <>
        {/\s/.test(store.query.trim()) && <p className="rhymes-status">Rhyming on “{found.word}”.</p>}
        {found.pronunciations.length > 1 && <div className="rhymes-pronunciations">
          <span id="rhymes-said">“{found.word}” as in</span>
          <div className="segmented" role="group" aria-labelledby="rhymes-said">{found.pronunciations.map((item, i) => (
            <button type="button" key={item.phones} className={item === pronunciation ? "on" : ""} aria-pressed={item === pronunciation} title={item.phones}
              onClick={() => setChoice(i)}>{item.example ?? item.phones}</button>
          ))}</div>
        </div>}
        <section aria-labelledby="rhymes-perfect">
          <h3 id="rhymes-perfect">Perfect rhymes</h3>
          {pronunciation.perfect.length ? pronunciation.perfect.map((group) => <div key={group.syllables} className="rhymes-group">
            <h4>{plural(group.syllables, "syllable")}</h4>
            {words(group.words)}
          </div>) : <p className="rhymes-status">None{pronunciation.hiddenPerfect ? " among common words" : ""}.</p>}
        </section>
        {pronunciation.lastSyllable && <section aria-labelledby="rhymes-last">
          <h3 id="rhymes-last">Last-syllable rhymes</h3>
          {pronunciation.lastSyllable.length ? words(pronunciation.lastSyllable)
            : <p className="rhymes-status">None{pronunciation.hiddenLastSyllable ? " among common words" : ""}.</p>}
        </section>}
        <section aria-labelledby="rhymes-near">
          <h3 id="rhymes-near">Near rhymes</h3>
          {pronunciation.near.length ? words(pronunciation.near) : <p className="rhymes-status">None.</p>}
        </section>
      </>}
    </div>
  </div>;
}
