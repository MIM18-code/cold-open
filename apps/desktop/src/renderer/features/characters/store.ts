// The character in use and the highlighted characters, for the open script in this window. This is how the writer is
// looking at the script, not part of it: nothing here is saved, synced or printed.
import { app } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { whenStill } from "../../core/when-still.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { followName, freeHue, highlightMarks, speechIndex, stepSpeech, type SpeechIndex } from "./model.ts";
import { otherNames } from "./names.ts";

export const PANEL = "characters";
const SOURCE = "characters";
const DELAY = 150;

export interface CharactersState {
  /** The row in use: the one the speech commands act on while the panel shows. */
  selected: string | null;
  /** Highlighted characters and their colors. */
  hues: ReadonlyMap<string, number>;
}

const EMPTY: CharactersState = { selected: null, hues: new Map() };

const liveIndex = (): SpeechIndex => speechIndex(app.session.doc.paragraphs(), otherNames(app.session.doc));

class CharactersStore {
  private state = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** The cues of each character in the state when last looked at, to follow a rename. */
  private known = new Map<string, readonly string[]>();
  /** Where the last jump landed, for stepping on from a view without the script's caret. */
  private last: string | null = null;
  private drawn = false;
  private lineCount = 0;
  private readonly refreshSoon = whenStill(() => this.refresh(), DELAY);
  private frame = 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getState = () => this.state;

  private set(next: CharactersState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  select(name: string | null): void {
    if (this.state.selected === name) return;
    this.set({ ...this.state, selected: name });
    this.refresh();
  }

  toggleHighlight(name: string): void {
    const hues = new Map(this.state.hues);
    if (!hues.delete(name)) hues.set(name, freeHue(hues.values()));
    this.set({ ...this.state, hues });
    this.refresh();
  }

  clearHighlights(): void {
    this.set({ ...this.state, hues: new Map() });
    this.refresh();
  }

  /** Go to a character's next or previous speech from the caret. */
  jump(name: string, direction: 1 | -1): void {
    const cue = stepSpeech(liveIndex(), name, app.editor?.currentParagraphId() ?? this.last, direction);
    if (!cue) return;
    this.last = cue;
    this.select(name);
    revealScene(cue);
  }

  /** The character the speech commands act on: the row in use while the panel shows, else whoever speaks at the caret. */
  target(): string | null {
    const index = liveIndex(), { selected } = this.state;
    const picked = selected !== null && index.cues.has(selected) ? selected : null;
    if (picked && app.ui.leftPanel === PANEL && !app.ui.focusMode) return picked;
    const caret = app.editor?.currentParagraphId();
    return (caret && index.lines.get(caret)?.name) || picked;
  }

  /** Follow renames, then draw. The editor skips the redraw when the marks are the ones it already shows. */
  private refresh(): void {
    this.refreshSoon.cancel();
    cancelAnimationFrame(this.frame);
    const { selected, hues } = this.state;
    if (hues.size || selected !== null) {
      const index = liveIndex();
      const now = (name: string) => followName(index, name, this.known.get(name) ?? []);
      const names = [...new Set([...hues.keys(), ...(selected === null ? [] : [selected])])];
      const renamed = names.some((name) => now(name) !== name);
      const known = new Map(names.map((name) => [now(name), index.cues.get(now(name)) ?? this.known.get(name) ?? []]));
      if (renamed) this.set({ selected: selected === null ? null : now(selected), hues: new Map([...hues].map(([name, hue]) => [now(name), hue])) });
      this.known = known;
    }
    this.draw();
  }

  private draw(): void {
    const { hues } = this.state;
    if (!app.editor || (!hues.size && !this.drawn)) return;
    app.editor.setDecorations(SOURCE, highlightMarks(liveIndex(), hues));
    this.drawn = hues.size > 0;
  }

  private readonly changed = () => {
    if (!this.state.hues.size && this.state.selected === null) return;
    cancelAnimationFrame(this.frame);
    // Tints follow typing inside a line by themselves. A new or removed line is tinted in the next frame; anything
    // else (a retyped cue, another element) waits for a pause.
    const count = app.session.doc.paragraphs().length;
    if (count !== this.lineCount) this.frame = requestAnimationFrame(() => this.refresh());
    else this.refreshSoon();
    this.lineCount = count;
  };

  start(): () => void {
    let editor: EditorBridge | null = app.editor;
    let offChange = app.session.onChange(this.changed);
    const offSession = app.onSession((session) => {
      offChange();
      offChange = session.onChange(this.changed);
      this.known = new Map();
      this.last = null;
      this.set(EMPTY);
      this.refresh();
    });
    const offApp = app.subscribe(() => {
      if (app.editor === editor) return;
      editor = app.editor;
      this.drawn = false;
      this.draw();
    });
    return () => {
      this.refreshSoon.cancel();
      cancelAnimationFrame(this.frame);
      offChange(); offSession(); offApp();
    };
  }
}

export const characters = new CharactersStore();
