// What the Rhymes panel shows, kept outside React because the panel unmounts whenever another right panel opens.
import type { App } from "../../core/app.ts";
import { textAtCaret } from "./caret.ts";
import { rhymeService, type RhymeService } from "./load.ts";
import type { RhymeResult } from "./rhymes.ts";

type Listener = () => void;

const keyOf = (query: string, includeRare: boolean) => `${includeRare ? 1 : 0}${query}`;

export class RhymeStore {
  query = "";
  /** The dictionary is loaded and lookups can run. */
  ready = false;
  /** The last answer accepted, and the search it answers. */
  answer: { key: string; result: RhymeResult } | null = null;
  error = "";
  loading = false;
  /** Bumped to ask the panel to focus its search box. Monotonic so React effects always fire on repeat calls. */
  focusRequest = 0;
  private consumedFocus = 0;
  private version = 0;
  /** The search the panel shows now; only an answer to it is accepted. */
  private wanted = "";
  private asked = "";
  private readonly listeners = new Set<Listener>();
  private readonly service: RhymeService;

  constructor(service: RhymeService = rhymeService) {
    this.service = service;
    // The worker can die between lookups, with nothing waiting to hear of it.
    service.onFailure((error) => this.fail(error));
  }

  subscribe = (listener: Listener) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private emit() { this.version++; for (const listener of this.listeners) listener(); }

  setQuery(query: string): void {
    this.query = query;
    this.emit();
  }

  /** Load the dictionary, starting a new worker if the last one failed. Does nothing while loading or loaded. */
  load(): void {
    if (this.ready || this.loading) return;
    this.loading = true;
    this.error = "";
    this.emit();
    this.service.load().then(() => { this.ready = true; }, (error: unknown) => { this.fail(error); })
      .finally(() => { this.loading = false; this.emit(); });
  }

  /** The answer for this search, or null until it arrives. */
  answerFor(query: string, includeRare: boolean): RhymeResult | null {
    return this.answer?.key === keyOf(query, includeRare) ? this.answer.result : null;
  }

  /** Look up rhymes. An answer counts only while its search is still the one asked for last. */
  search(query: string, includeRare: boolean): void {
    const key = keyOf(query, includeRare);
    this.wanted = key;
    if (!this.ready || key === this.asked || this.answer?.key === key) return;
    this.asked = key;
    this.service.lookUp(query, includeRare).then((result) => {
      if (this.asked === key) this.asked = "";
      if (key !== this.wanted) return;
      this.answer = { key, result };
      this.emit();
    }, (error: unknown) => {
      if (this.asked === key) this.asked = "";
      if (key === this.wanted) this.fail(error);
    });
  }

  private fail(error: unknown): void {
    this.ready = false;
    this.answer = null;
    this.asked = "";
    this.error = error instanceof Error ? error.message : String(error);
    this.emit();
  }

  /** Search for the selected text, or the word at the caret. Keeps the current search when there is neither. */
  takeFromCaret(app: App): void {
    const word = textAtCaret(app);
    if (word && word !== this.query) this.setQuery(word);
  }

  requestFocus(): void {
    this.focusRequest++;
    this.emit();
  }

  consumeFocus(): boolean {
    if (this.focusRequest <= this.consumedFocus) return false;
    this.consumedFocus = this.focusRequest;
    return true;
  }
}
