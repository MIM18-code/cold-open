// Edit Character Dialogue: one character's lines read top to bottom, one speech open for editing at a time.
import { plainText, speakerTerms, type Run, type SpeakerTerm } from "@screenplay/engine";
import { Fragment, memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";

import { app, matchesAccelerator } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useDocVersion, useScript, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { messageBox } from "../../core/platform.ts";
import { caretParagraph, revealScene } from "../navigator/structure-data.ts";
import { usePagination } from "../print/live.ts";
import {
  applyDialogueDrafts, dialogueDraft, discardDialogueDraft, saveDialogueDraft, unappliedDrafts, type DraftTarget, type DraftVersion,
} from "./drafts.ts";
import type { EscapeStep } from "./index.tsx";
import {
  needleRanges, segments, speechAt, transcripts, type Context, type Needle, type SpeechLine, type TranscriptScene, type TranscriptSpeech,
} from "./transcript.ts";
import { useOtherNames } from "../characters/use-names.ts";
import "./dialogue-desk.css";

type Drafts = readonly (readonly DraftVersion[])[];
/** Where a click landed in a speech, so its field opens with the caret there. */
interface Hint { line: string; offset: number; }

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** What a line reads as in the transcript: an unapplied draft in place of the script's wording. */
const shownRuns = (line: SpeechLine, drafts?: readonly DraftVersion[]): Run[] => (drafts?.length ? [{ text: drafts[0]!.text }] : line.runs);

/** The previous value while the new one says the same, so an edit elsewhere re-renders no speech. */
function useStable<T extends object>(next: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
  const last = useRef<ReadonlyMap<string, T>>(new Map());
  return useMemo(() => {
    const stable = new Map([...next].map(([id, value]) => {
      const known = last.current.get(id);
      return [id, known && JSON.stringify(known) === JSON.stringify(value) ? known : value];
    }));
    last.current = stable;
    return stable;
  }, [next]);
}

function Beside({ context }: { context: Context }) {
  return <p className="dialogue-context">{context.speaker ? <span>{context.speaker}</span> : null}{context.text}</p>;
}

function LineText({ line, drafts, needle }: { line: SpeechLine; drafts?: readonly DraftVersion[]; needle: Needle | null }) {
  const runs = shownRuns(line, drafts), text = plainText(runs);
  if (!line.spoken) return <p className="dialogue-direction">{text}</p>;
  if (!text.trim()) return <p className="dialogue-direction" data-line={line.id}>Empty line</p>;
  return <p data-line={line.id}>{segments(runs, needleRanges(text, needle)).map(({ text: part, run, found }, i) => {
    const style = (["bold", "italic", "underline", "strikeout", "allCaps"] as const).filter((mark) => run[mark]).map((mark) => `dialogue-${mark}`).join(" ");
    return found ? <mark key={i} className={style || undefined}>{part}</mark> : style ? <span key={i} className={style}>{part}</span> : <Fragment key={i}>{part}</Fragment>;
  })}</p>;
}

function hintAt(event: MouseEvent): Hint | undefined {
  const at = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  const line = at && (at.offsetNode instanceof Element ? at.offsetNode : at.offsetNode.parentElement)?.closest<HTMLElement>("[data-line]");
  if (!at || !line) return;
  const range = document.createRange();
  range.setStart(line, 0);
  range.setEnd(at.offsetNode, at.offset);
  return { line: line.dataset.line!, offset: range.toString().length };
}

interface Field extends DraftTarget { key: string; version?: number; }

/** The open speech: a field for each stretch of dialogue, and Apply and Discard once one of them has changed. */
function OpenSpeech({ speech, drafts, hint, onDone }: { speech: TranscriptSpeech; drafts?: Drafts; hint?: Hint; onDone: () => void }) {
  const session = useSession();
  useDocVersion();
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const fields = [...root.current!.querySelectorAll("textarea")];
    const field = fields.find((el) => el.dataset.field === hint?.line) ?? fields[0];
    field?.focus({ preventScroll: true });
    const at = hint && field?.dataset.field === hint.line ? hint.offset : field?.value.length ?? 0;
    field?.setSelectionRange(at, at);
    root.current!.scrollIntoView({ block: "nearest" });
  }, []);

  const fieldsOf = (line: SpeechLine, i: number): Field[] => {
    const own = drafts?.[i] ?? [];
    return own.length > 1 ? own.map((draft, n) => ({ key: draft.recordId, paragraphId: line.id, recordId: draft.recordId, version: n + 1 }))
      : [{ key: line.id, paragraphId: line.id, ...(own[0] ? { recordId: own[0].recordId } : {}) }];
  };
  const fields = speech.lines.flatMap((line, i) => (line.spoken ? fieldsOf(line, i) : []));
  // Two co-writers' versions of one line can't both be applied, so then each version has its own buttons.
  const separate = fields.some((field) => field.version);
  const original = (id: string) => (session.doc.has(id) ? plainText(session.doc.paragraph(id).runs) : "");
  const isChanged = ({ paragraphId, recordId }: Field) => !!dialogueDraft(session, paragraphId, recordId);
  const isStale = ({ paragraphId, recordId }: Field) => {
    const draft = dialogueDraft(session, paragraphId, recordId);
    return !!draft && draft.base !== original(paragraphId);
  };

  const attempt = (change: () => void) => {
    try {
      if (app.session !== session) throw new Error("Another script is open now.");
      change();
      setError("");
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  };
  const finish = (list: readonly Field[]) => { if (!fields.some((field) => !list.includes(field) && isChanged(field))) onDone(); };
  const apply = (list: readonly Field[]) => {
    if (session.readOnly || !list.some(isChanged) || list.some(isStale)) return;
    if (attempt(() => applyDialogueDrafts(session, list))) finish(list);
  };
  const discard = async (list: readonly Field[]) => {
    const response = await messageBox({ type: "warning", message: "Discard your changes to this speech?", detail: "The script keeps its current wording.", buttons: ["Keep", "Discard"], defaultId: 0, cancelId: 0 });
    if (response !== 1) return;
    if (attempt(() => session.edit(() => { for (const { paragraphId, recordId } of list) discardDialogueDraft(session, paragraphId, recordId); }))) finish(list);
  };

  const actions = (list: readonly Field[]) => (list.some(isChanged) ? <div className="dialogue-actions">
    <button type="button" className="button primary" title="⌘Return" disabled={session.readOnly || list.some(isStale)} onClick={() => apply(list)}>Apply</button>
    <button type="button" className="button" disabled={session.readOnly} onClick={() => void discard(list)}>Discard</button>
  </div> : null);

  return <div ref={root} className="dialogue-open">
    {speech.extension ? <p className="dialogue-direction">{speech.extension}</p> : null}
    {speech.lines.map((line, i) => (line.spoken ? fieldsOf(line, i).map((field) => {
      const source = original(line.id), draft = dialogueDraft(session, line.id, field.recordId);
      return <div key={field.key}>
        {field.version ? <p className="dialogue-note">Draft {field.version} of {drafts![i]!.length}, saved by different writers</p> : null}
        <textarea data-field={line.id} aria-label={`Dialogue for ${speech.character}${field.version ? `, draft ${field.version}` : ""}`} rows={1}
          value={draft?.text ?? source} readOnly={session.readOnly || !session.doc.has(line.id)} maxLength={20000}
          onChange={(event) => { const { value } = event.target; attempt(() => saveDialogueDraft(session, line.id, draft?.base ?? source, value, field.recordId)); }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return;
            event.preventDefault();
            apply(separate ? [field] : fields);
          }} />
        {isStale(field) ? <p className="dialogue-note" role="status">{session.doc.has(line.id)
          ? <>The script changed after you started this draft. It now reads: <q>{source}</q></> : "This line is no longer in the script."}</p> : null}
        {separate ? actions([field]) : null}
      </div>;
    }) : <p key={line.id} className="dialogue-direction">{plainText(line.runs)}</p>))}
    {separate ? null : actions(fields)}
    {error ? <p className="dialogue-note dialogue-error" role="alert">{error}</p> : null}
  </div>;
}

interface RowProps {
  speech: TranscriptSpeech;
  drafts?: Drafts;
  page: string;
  current: boolean;
  open: boolean;
  hint?: Hint;
  needle: Needle | null;
  onOpen: (id: string, hint?: Hint) => void;
  onDone: () => void;
}

const SpeechRow = memo(function SpeechRow({ speech, drafts, page, current, open, hint, needle, onOpen, onDone }: RowProps) {
  const target = speech.lines.find((line) => line.spoken)!.id, tabIndex = current ? 0 : -1;
  const versions = Math.max(0, ...(drafts ?? []).map((own) => own.length));
  return <li className={`dialogue-speech${current ? " on" : ""}`} data-speech={speech.id} aria-current={current || undefined}>
    {speech.before ? <Beside context={speech.before} /> : null}
    <div className="dialogue-row">
      <button type="button" className="dialogue-page" tabIndex={tabIndex} title="Show in the script" aria-label={page ? `Page ${page}, show in the script` : "Show in the script"}
        onClick={() => { app.closeModal(); revealScene(target); }}>{page || "–"}</button>
      {open ? <OpenSpeech speech={speech} drafts={drafts} hint={hint} onDone={onDone} />
        : <div className="dialogue-text" role="button" tabIndex={tabIndex} aria-expanded={false}
          onClick={(event) => { if (getSelection()?.isCollapsed ?? true) onOpen(speech.id, hintAt(event)); }}>
          {speech.extension ? <p className="dialogue-direction">{speech.extension}</p> : null}
          {speech.lines.map((line, i) => <LineText key={line.id} line={line} drafts={drafts?.[i]} needle={needle} />)}
        </div>}
      {versions && !open ? <span className="dialogue-unapplied">{versions > 1 ? `${versions} drafts` : "Not applied"}</span> : null}
    </div>
    {speech.after ? <Beside context={speech.after} /> : null}
  </li>;
});

function WordList({ words, phrases, chosen, onChoose }: { words: SpeakerTerm[]; phrases: SpeakerTerm[]; chosen: Needle | null; onChoose: (term: SpeakerTerm) => void }) {
  const [stop, setStop] = useState("");
  const all = [...words, ...phrases];
  const tabStop = all.some((term) => term.text === stop) ? stop : all[0]?.text;
  const keys = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    buttons[buttons.indexOf(event.target as HTMLButtonElement) + step]?.focus();
  };
  const list = (label: string, terms: SpeakerTerm[]) => (terms.length ? <section>
    <h3>{label}</h3>
    <ul aria-label={label}>{terms.map((term) => <li key={term.text}>
      <button type="button" tabIndex={term.text === tabStop ? 0 : -1} aria-pressed={!!chosen?.words && chosen.text === term.text}
        aria-label={`${term.text}, ${count(term.count, "time")}`} onFocus={() => setStop(term.text)} onClick={() => onChoose(term)}>
        <span>{term.text}</span><span>{term.count}</span>
      </button>
    </li>)}</ul>
  </section> : null);
  return <aside id="dialogue-words" className="dialogue-words" aria-label="Words used more than other characters use them" onKeyDown={keys}>
    <p>Used more than other characters use them</p>
    {list("Words", words)}
    {list("Phrases", phrases)}
    {all.length ? null : <p>No words to list yet.</p>}
  </aside>;
}

const NO_SCENES: TranscriptScene[] = [];

/** Whoever the window was opened for, else the speaker at the caret, else whoever has the most speeches. */
function firstCharacter(all: ReadonlyMap<string, TranscriptScene[]>, initial: string | undefined, atCaret: string | undefined): string {
  if (initial) return initial;
  if (atCaret && all.has(atCaret)) return atCaret;
  const speeches = (scenes: TranscriptScene[]) => scenes.reduce((n, scene) => n + scene.speeches.length, 0);
  return [...all].reduce<[string, number]>((best, [name, scenes]) => (speeches(scenes) > best[1] ? [name, speeches(scenes)] : best), ["", 0])[0];
}

export function DialogueDesk({ initial, escape }: { initial?: string; escape?: EscapeStep }) {
  const session = useSession(), script = useScript(200), version = useDocVersion(), pagination = usePagination();
  const { readOnly, format } = useSessionState();
  const others = useOtherNames(script);
  const all = useMemo(() => transcripts(script.paragraphs, others), [script, others]);
  const [caret] = useState(() => speechAt(script.paragraphs, caretParagraph(session), others));
  const [character, setCharacter] = useState(() => firstCharacter(all, initial, caret?.character));
  const [open, setOpen] = useState<{ id: string; hint?: Hint } | null>(null);
  const [needle, setNeedle] = useState<Needle | null>(null);
  const [showWords, setShowWords] = useSetting("dialogue.words", false);
  const list = useRef<HTMLDivElement>(null), find = useRef<HTMLInputElement>(null);

  const scenes = all.get(character) ?? NO_SCENES;
  const speeches = useStable(useMemo(() => new Map(scenes.flatMap((scene) => scene.speeches.map((speech) => [speech.id, speech] as const))), [scenes]));
  const rows = useMemo(() => [...speeches.values()], [speeches]);

  const drafted = useMemo(() => unappliedDrafts(session), [session, version]);
  const drafts = useStable<Drafts>(useMemo(() => new Map(rows.flatMap((speech) => {
    const own = speech.lines.map((line) => drafted.get(line.id) ?? []);
    return own.some((versions) => versions.length) ? [[speech.id, own] as const] : [];
  })), [rows, drafted]));
  const names = useMemo(() => [...new Set([...all.keys(), ...(character ? [character] : [])])].sort(), [all, character]);
  const draftCounts = useMemo(() => new Map(drafted.size ? [...all].map(([name, own]) =>
    [name, own.reduce((n, scene) => n + scene.speeches.filter((speech) => speech.lines.some((line) => drafted.has(line.id))).length, 0)]) : []), [all, drafted]);

  // The current speech, and how to bring it into view: a new object each time, so going to the same one again scrolls.
  const [place, setPlace] = useState<{ id: string; focus: boolean; block: ScrollLogicalPosition }>(() => ({
    id: caret?.character === character ? caret.id : "", focus: true, block: "center",
  }));
  const current = speeches.has(place.id) ? place.id : rows[0]?.id ?? "";
  const rowOf = (id: string) => list.current?.querySelector<HTMLElement>(`[data-speech="${CSS.escape(id)}"]`);
  useLayoutEffect(() => {
    const row = rowOf(current);
    if (place.focus) row?.querySelector<HTMLElement>(".dialogue-text")?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: place.block });
  }, [place]);
  const go = (id: string | undefined, focus: boolean, block: ScrollLogicalPosition = "nearest") => {
    if (!id) return;
    setOpen(null);
    setPlace({ id, focus, block });
  };

  const matching = (target: Needle | null) => (target ? rows.filter((speech) =>
    speech.lines.some((line, i) => line.spoken && needleRanges(plainText(shownRuns(line, drafts.get(speech.id)?.[i])), target).length)).map((speech) => speech.id) : []);
  const found = useMemo(() => matching(needle), [rows, drafts, needle]);
  const foundSet = useMemo(() => new Set(found), [found]);
  const position = found.indexOf(current);
  /** The first of `ids` after the current speech, or before it, going round at the ends. */
  const step = (ids: readonly string[], direction: 1 | -1, here = false): string | undefined => {
    const order = new Map(rows.map((speech, i) => [speech.id, i])), at = order.get(current) ?? 0;
    const beyond = (id: string) => (order.get(id)! - at) * direction > (here ? -1 : 0);
    return direction === 1 ? ids.find(beyond) ?? ids[0] : ids.findLast(beyond) ?? ids.at(-1);
  };
  const search = (next: Needle | null) => {
    setNeedle(next);
    go(step(matching(next), 1, true), false, "center");
  };

  // The rows are memoized, so what they call has to stay the same function.
  const handlers = useRef({ onOpen: (_id: string, _hint?: Hint) => {}, onDone: () => {} });
  handlers.current = {
    onOpen: (id, hint) => { setPlace({ id, focus: false, block: "nearest" }); setOpen({ id, hint }); },
    onDone: () => go(current, true),
  };
  const [onOpen] = useState(() => (id: string, hint?: Hint) => handlers.current.onOpen(id, hint));
  const [onDone] = useState(() => () => handlers.current.onDone());

  if (escape) escape.current = (target) => {
    if (open && list.current?.contains(target as Node)) go(open.id, true);
    else if (needle && (target === find.current || (target as Element)?.closest?.(".dialogue-words"))) setNeedle(null);
    else return false;
    return true;
  };
  useEffect(() => () => { if (escape) escape.current = null; }, [escape]);

  const keys = (event: KeyboardEvent) => {
    if (!(event.target as HTMLElement).matches(".dialogue-text, .dialogue-page") || event.metaKey || event.ctrlKey || event.altKey) return;
    const at = rows.findIndex((speech) => speech.id === current);
    if (event.key === "ArrowDown") go(rows[Math.min(rows.length - 1, at + 1)]?.id, true);
    else if (event.key === "ArrowUp") go(rows[Math.max(0, at - 1)]?.id, true);
    else if (event.key === "Home") go(rows[0]?.id, true);
    else if (event.key === "End") go(rows.at(-1)?.id, true);
    else if ((event.key === "Enter" || event.key === " ") && (event.target as HTMLElement).matches(".dialogue-text")) onOpen(current);
    else return;
    event.preventDefault();
  };

  const terms = useDeferredValue(showWords ? script : null);
  const { words, phrases } = useMemo(() => (terms ? speakerTerms(terms.paragraphs, character, others) : { words: [], phrases: [] }), [terms, character, others]);
  const pageOf = (speech: TranscriptSpeech) => {
    const at = pagination?.positions.get(speech.lines.find((line) => line.spoken)!.id);
    return at ? pagination!.pages[at.page]?.number ?? "" : "";
  };

  // The script's Find is off behind a dialog, so its key finds here.
  const findKey = (event: KeyboardEvent) => {
    const key = app.commands.find((command) => command.id === "editor.find")?.accelerator;
    if (!key || !matchesAccelerator(event.nativeEvent, key)) return;
    event.preventDefault();
    find.current?.focus();
    find.current?.select();
  };

  return <section className="dialogue-desk" onKeyDown={findKey}>
    {names.length ? <div className="dialogue-bar">
      <select aria-label="Character" title={character} value={character} onChange={(event) => {
        const name = event.target.value;
        setCharacter(name);
        setOpen(null);
        if (needle?.words) setNeedle(null);
        setPlace({ id: caret?.character === name ? caret.id : "", focus: false, block: "center" });
      }}>
        {names.map((name) => { const n = draftCounts.get(name); return <option key={name} value={name}>{n ? `${name} (${count(n, "draft")})` : name}</option>; })}
      </select>
      <span className="dialogue-count">{count(rows.length, "speech", "speeches")}{readOnly ? ", read-only" : ""}</span>
      <div className="dialogue-find">
        <span className="dialogue-found" role="status">{!needle?.text.trim() ? "" : !found.length ? "None" : position < 0 ? count(found.length, "speech", "speeches") : `${position + 1} of ${found.length}`}</span>
        <input ref={find} type="search" aria-label="Find in these speeches" placeholder="Find in these speeches" value={needle?.text ?? ""}
          onChange={(event) => search(event.target.value ? { text: event.target.value } : null)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") go(step(found, event.shiftKey ? -1 : 1), false, "center");
            else if (event.key === "ArrowDown") go(current, true);
            else return;
            event.preventDefault();
          }} />
        <button type="button" className="icon-button" aria-label="Previous match" title="Previous match (Shift-Return)" disabled={!found.length} onClick={() => go(step(found, -1), false, "center")}>↑</button>
        <button type="button" className="icon-button" aria-label="Next match" title="Next match (Return)" disabled={!found.length} onClick={() => go(step(found, 1), false, "center")}>↓</button>
      </div>
      <button type="button" className={`icon-button dialogue-toggle${showWords ? " on" : ""}`} aria-expanded={showWords} aria-controls="dialogue-words" onClick={() => {
        if (showWords && needle?.words) setNeedle(null);
        setShowWords(!showWords);
      }}>Word list</button>
    </div> : null}
    <div className="dialogue-main">
      <div ref={list} className="dialogue-transcript" onKeyDown={keys}>
        {scenes.map((scene) => <section key={scene.id} aria-label={scene.heading}>
          <h3>{scene.heading}</h3>
          <ol>{scene.speeches.map(({ id }) => {
            const speech = speeches.get(id);
            return speech ? <SpeechRow key={id} speech={speech} drafts={drafts.get(id)} page={pageOf(speech)} current={id === current} open={open?.id === id}
              hint={open?.id === id ? open.hint : undefined} needle={foundSet.has(id) ? needle : null} onOpen={onOpen} onDone={onDone} /> : null;
          })}</ol>
        </section>)}
        {rows.length ? null : <p className="dialogue-empty">{character ? `${character} has no lines yet.` : "Write some dialogue to see it here."}</p>}
      </div>
      {showWords && names.length ? <WordList words={words} phrases={phrases} chosen={needle}
        onChoose={(term) => (needle?.words && needle.text === term.text ? setNeedle(null) : search({ text: term.text, words: term.words }))} /> : null}
    </div>
    {drafts.size ? <div className="dialogue-foot">
      <span>{count(drafts.size, "draft")} not applied.{format === "screenplay" ? "" : " Save as a Cold Open file to keep drafts after you close the script."}</span>
      <button type="button" className="dialogue-link" onClick={() => go(step([...drafts.keys()], 1), true, "center")}>Go to next draft</button>
    </div> : null}
  </section>;
}

export default DialogueDesk;
