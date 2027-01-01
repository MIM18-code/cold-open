// Proofreading state for the open document: findings from the engine, the spell checker and the AI check, the
// writer's ignored findings and learned words (kept in the document so co-writers share them), and the marks
// drawn in the script. The checks run a moment after the document stops changing, whether or not the panel is open.
import { type Finding, type FindingKind, type Paragraph, documentTemplate, FINDING_KINDS, plainText, scriptVocabulary } from "@screenplay/engine";

import { AI_SETTINGS, type AiStatus, judgesWholeScript, type ProviderId } from "../../../shared/channels/ai.ts";
import { AI_CHANNELS } from "../../../shared/channels/ai.ts";
import { type MarkMenuItem, PROOFREAD } from "../../../shared/channels/proofread.ts";
import type { App } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import { desktop } from "../../core/platform.ts";
import { requestReveal } from "../../core/reveal.ts";
import { runAi, type AiRun } from "../assistant/client.ts";
import { destinationName, isLoopbackAddress, sendTo } from "../assistant/provider.ts";
import { startLocalAi } from "../assistant/setup.ts";
import { chosenAi, LOCAL_AI_STOPPED, activeReady, needsAiSetup } from "../assistant/setup-state.ts";
import { replaceInParagraph } from "./apply.ts";
import { AI_CHECK_SYSTEM, type AiFinding, atWordEdges, type ChunkLine, characterNames, checkPrompt, chunkParagraphs, isReadable, parseAiFindings, sceneParagraphs, spansBreak } from "./aicheck.ts";
import { GrammarCache } from "./grammar.ts";
import { LOCAL_CHECK_SYSTEM, answeredLines, localBatches, localPrompt, parseLocalCheck } from "./localcheck.ts";
import { SpellCache, computeFindings, formatFindings, inScriptOrder, scriptFindings, type CheckOptions } from "./check.ts";

export const IGNORED_KEY = "proofread.ignored";
export const LEARNED_KEY = "proofread.learned";
/** Words the writer chose to ignore everywhere in this script. Unlike learned words, they stay out of the Mac's dictionary. */
export const IGNORED_WORDS_KEY = "proofread.ignoredWords";
const DEBOUNCE_MS = 500;
/** Meta edits that are not the writer's typing: not part of undo. */
const META_ORIGIN = "proofread";

const PROVIDER_CHANGED = "The AI provider changed during the check. Run the check again.";

/** No findings, and no grammar checker either. */
export const GRAMMAR_MISSING = "No spelling suggestions. Grammar couldn't be checked. Quit and reopen Cold Open to try again.";
const UNREADABLE = "The model's answer could not be read. Try again, or choose a larger model in Settings > AI.";

export type AiScope = "scene" | "script";

export interface AiState {
  running: boolean;
  setupRequired?: boolean;
  progress?: string;
  error?: string;
  /** A model that was set up and stopped answering. */
  stopped?: boolean;
  /** How many suggestions the last run added to the list. */
  kept?: number;
  /** Lines the model skipped twice. */
  unchecked?: number;
}

export function kindOn(app: App, kind: FindingKind): boolean {
  return app.setting<boolean>(AI_SETTINGS.proofreadKind(kind), true) !== false;
}

function readList(session: DocumentSession, key: string): string[] {
  const value = session.doc.meta.get(key);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** Button and menu text for a replacement; spaces and nothing at all need words. */
export function describeFix(fix: string): string {
  if (!fix) return "remove";
  return fix.trim() ? fix : fix.length === 1 ? "one space" : "spaces";
}

/** The fix chosen for `chosenFor`, with the capitals of another copy of that word. */
function matchCase(fix: string, chosenFor: string, word: string): string {
  if (!fix) return fix;
  if (word.length > 1 && word === word.toUpperCase()) return fix.toUpperCase();
  if (/^\p{Lu}/u.test(word)) return fix[0]!.toUpperCase() + fix.slice(1);
  return /^\p{Lu}/u.test(chosenFor) ? fix[0]!.toLowerCase() + fix.slice(1) : fix;
}

function sameFinding(a: Finding, b: Finding): boolean {
  return a.id === b.id && a.from === b.from && a.to === b.to && a.kind === b.kind && a.message === b.message && a.replacement === b.replacement
    && (a.alternatives ?? []).join("\n") === (b.alternatives ?? []).join("\n");
}

function writeList(session: DocumentSession, key: string, list: string[]): void {
  session.doc.ydoc.transact(() => session.doc.meta.set(key, list), META_ORIGIN);
}

/**
 * True when a spelling, grammar or repeated-word finding already flags the same word span and offers the AI typo or grammar fix.
 * Also catches a wider AI phrase quote whose edit only changes that word to one of the checker's fixes.
 * An AI finding without a structured replacement is kept, since its message may explain a different correction.
 */
export function coveredBySpelling(ai: Finding, base: readonly Finding[], paragraphs: ReadonlyMap<string, Paragraph>): boolean {
  if (ai.rule === "ai.continuity" || ai.replacement === undefined) return false;
  const paragraph = paragraphs.get(ai.paragraphId);
  const text = paragraph ? plainText(paragraph.runs) : null;
  return base.some((finding) => {
    if (finding.kind !== "spelling" && finding.kind !== "grammar" && finding.kind !== "repeat" || finding.paragraphId !== ai.paragraphId) return false;
    const sameSpan = finding.from === ai.from && finding.to === ai.to;
    if (!sameSpan && (text === null || ai.from > finding.from || ai.to < finding.to)) return false;
    const offered = finding.alternatives ?? (finding.replacement !== undefined ? [finding.replacement] : []);
    if (sameSpan) return offered.includes(ai.replacement!);
    const prefix = text!.slice(ai.from, finding.from);
    const suffix = text!.slice(finding.to, ai.to);
    if (!ai.replacement!.startsWith(prefix) || !ai.replacement!.endsWith(suffix) || ai.replacement!.length < prefix.length + suffix.length) return false;
    return offered.includes(ai.replacement!.slice(prefix.length, ai.replacement!.length - suffix.length));
  });
}

/** Whether a finding only repeats a spelling the writer has ignored everywhere or taught: "dont" to "don't", by another check. */
export function onlySpells({ rule, proposed, replacement = proposed }: AiFinding, was: string, quiet: ReadonlySet<string>): boolean {
  if (replacement === undefined || !quiet.size) return false;
  const bare = (word: string) => word.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""), letters = (word: string) => word.replace(/'/g, "");
  const a = was.split(/\s+/).map(bare), b = replacement.split(/\s+/).map(bare);
  if (a.length !== b.length || a.every((word, i) => word === b[i])) return false;
  return a.every((word, i) => word === b[i] || quiet.has(word) && (rule === "grammar.apostrophe" || rule === "ai.typo" || letters(word) === letters(b[i]!)));
}

export class ProofreadStore {
  /** Findings to show: not ignored, in script order, engine and spelling and AI together. */
  findings: Finding[] = [];
  ignoredCount = 0;
  formatReview: { included?: ReadonlySet<string> } | null = null;
  selectedId: string | null = null;
  ai: AiState = { running: false };
  /** What "Check with AI" covers. A run started from the Commands palette sets it too, so the panel shows what ran. */
  aiScope: AiScope = "scene";
  version = 0;
  /** False until the open script's first check is done. */
  checked = false;
  /** False until the open script's grammar has been read once, or can't be. */
  grammarChecked = false;
  /** The script the findings were computed from. */
  paragraphs = new Map<string, Paragraph>();
  /** What the shown findings were drawn from: each one's paragraph, and the selected finding. */
  private shownParagraphs: (Paragraph | undefined)[] = [];
  private shownSelected: string | null = null;
  private base: Finding[] = [];
  private readonly grammar: GrammarCache;
  private aiFindings: Finding[] = [];
  private aiQuotes = new Map<string, string>();
  /** The whole line an AI grammar finding was made from: a verb is right or wrong only beside its subject. */
  private aiLines = new Map<string, string>();
  private aiTypes = new Map<string, Paragraph["type"]>();
  private reading: Promise<void> = Promise.resolve();
  private aiRun: AiRun | null = null;
  private aiToken = 0;
  private readonly spell: SpellCache;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checkWorker: Worker | null = null;
  private checkWorkerBroken = false;
  private nextAnalysisId = 0;
  private readonly pendingAnalysis = new Map<number, {
    resolve(value: { findings: Finding[]; vocabulary: string[] }): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** Bumped by each recompute and each change, so a recompute split over two tasks can tell it is stale. */
  private pass = 0;
  /** The line being typed. What is missing from a heading is not worth saying until the caret leaves it. */
  private writing: string | null = null;
  private decorated: App["editor"] = null;
  private clicks = new Map<string, { onClick: () => void; onMenu: () => void }>();
  /** The document the marks were last drawn for; null while a swapped document still needs them. */
  private decoratedSession: DocumentSession | null = null;
  private readonly app: App;
  /** Ignored findings and learned words of a read-only script, which may not change: kept in this window only. */
  private readonly localIgnored = new Set<string>();
  private readonly localLearned = new Set<string>();
  private readonly localIgnoredWords = new Set<string>();

  constructor(app: App) {
    this.app = app;
    this.spell = new SpellCache({
      isMisspelled: (word) => desktop.spelling.isMisspelled(word),
      suggestions: (word) => desktop.spelling.suggestions(word),
    });
    this.grammar = new GrammarCache((texts) => desktop.invoke(PROOFREAD.grammar, texts));
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private emit(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  /** Begin watching the document. Returns a function that stops. */
  start(): () => void {
    let session = this.app.session;
    const changed = () => { this.noteWriting(); this.schedule(); };
    let offChange = session.onChange(changed);
    const offSession = this.app.onSession((next) => {
      offChange();
      session = next;
      offChange = next.onChange(changed);
      this.writing = null;
      this.cancelAi();
      this.ai = { running: false };
      this.aiFindings = [];
      this.aiQuotes.clear();
      this.aiLines.clear();
      this.aiTypes.clear();
      this.localIgnored.clear();
      this.localLearned.clear();
      this.localIgnoredWords.clear();
      this.formatReview = null;
      this.selectedId = null;
      this.finish([], []);
      this.checked = this.grammarChecked = false;
      this.emit();
      this.schedule(0);
      // Taking the new document cleared the marks. Draw them again even when the check finds the same things.
      this.decoratedSession = null;
    });
    // The editor and the settings can change without the document changing.
    let lastKinds = this.kindsKey(), lastProvider = chosenAi(this.app), editor: App["editor"] = null, offSelection: (() => void) | undefined;
    const followCaret = () => {
      if (this.app.editor === editor) return;
      editor = this.app.editor;
      offSelection?.();
      offSelection = editor?.onSelectionChange(() => this.leaveLine());
      this.leaveLine();
    };
    followCaret();
    const offApp = this.app.subscribe(() => {
      if (this.formatReview && this.app.ui.rightPanel !== "proofread") this.showAll();
      const kinds = this.kindsKey();
      if (kinds !== lastKinds) {
        lastKinds = kinds;
        this.schedule(0);
      }
      // They may have switched to keep the script on this Mac.
      if (chosenAi(this.app) !== lastProvider) {
        lastProvider = chosenAi(this.app);
        if (this.ai.running) {
          this.cancelAi();
          this.setAi({ running: false, error: PROVIDER_CHANGED });
        } else if (this.ai.stopped) this.setAi({ running: false });
      }
      followCaret();
      if (this.app.editor !== this.decorated || this.app.session !== this.decoratedSession) this.decorate();
    });
    this.schedule(0);
    return () => {
      offChange();
      offSession();
      offApp();
      offSelection?.();
      clearTimeout(this.timer);
      this.cancelAi();
      this.disposeWorker();
    };
  }

  private noteWriting(): void {
    const { editor, session } = this.app, id = editor?.hasFocus?.() ? editor.currentParagraphId() : null;
    if (id && session.doc.has(id) && this.changed(id)) this.writing = id;
  }

  /** Whether a paragraph has changed, or gone, since the last check. */
  private changed(id: string): boolean {
    const { doc } = this.app.session;
    return !doc.has(id) || doc.paragraphs()[doc.indexOf(id)] !== this.paragraphs.get(id);
  }

  private leaveLine(): void {
    const { editor } = this.app;
    if (this.writing === null || editor?.hasFocus?.() && editor.currentParagraphId() === this.writing) return;
    this.writing = null;
    this.refresh();
  }

  private disposeWorker(): void {
    this.checkWorker?.terminate();
    this.checkWorker = null;
    for (const pending of this.pendingAnalysis.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("The proofreading worker was stopped."));
    }
    this.pendingAnalysis.clear();
  }

  /** The returned result is advisory; runInSteps checks the document generation before publishing. */
  private async analyzeInWorker(paragraphs: readonly Paragraph[], kinds: ReadonlySet<FindingKind>): Promise<{ findings: Finding[]; vocabulary: Set<string> } | null> {
    if (paragraphs.length < 300 || this.checkWorkerBroken || typeof Worker === "undefined" ||
        (typeof location !== "undefined" && location.protocol === "about:")) return null;
    try {
      if (!this.checkWorker) {
        const { CheckWorker } = await import("./worker-loader.ts");
        const worker = new CheckWorker();
        this.checkWorker = worker;
        worker.onmessage = (event: MessageEvent<{ id: number; findings?: Finding[]; vocabulary?: string[]; error?: string }>) => {
          const pending = this.pendingAnalysis.get(event.data.id);
          if (!pending) return;
          this.pendingAnalysis.delete(event.data.id);
          clearTimeout(pending.timer);
          if (!event.data.findings || !event.data.vocabulary || event.data.error)
            pending.reject(new Error(event.data.error ?? "The proofreading response was invalid."));
          else pending.resolve({ findings: event.data.findings, vocabulary: event.data.vocabulary });
        };
        worker.onerror = () => {
          this.disposeWorker();
          this.checkWorkerBroken = true;
        };
      }
      const worker = this.checkWorker;
      const id = ++this.nextAnalysisId;
      const result = await new Promise<{ findings: Finding[]; vocabulary: string[] }>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingAnalysis.delete(id);
          reject(new Error("The proofreading worker timed out."));
        }, 15_000);
        this.pendingAnalysis.set(id, { resolve, reject, timer });
        try { worker.postMessage({ id, paragraphs, kinds: [...kinds] }); }
        catch (error) {
          clearTimeout(timer);
          this.pendingAnalysis.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      return { findings: result.findings, vocabulary: new Set(result.vocabulary) };
    } catch (error) {
      console.warn("Background proofreading unavailable; using the on-page fallback.", error);
      this.checkWorkerBroken = true;
      this.disposeWorker();
      return null;
    }
  }

  private ollamaEndpoint(): string {
    return this.app.setting<string>(AI_SETTINGS.ollamaEndpoint, "");
  }

  private kindsKey(): string {
    return FINDING_KINDS.map((kind) => (kindOn(this.app, kind) ? "1" : "0")).join("");
  }

  private schedule(delay = DEBOUNCE_MS): void {
    clearTimeout(this.timer);
    this.pass++;
    this.timer = setTimeout(() => void this.runInSteps(), delay);
  }

  private checkOptions(): CheckOptions {
    const { session } = this.app;
    const learned = new Set([...readList(session, LEARNED_KEY), ...this.ignoredWords(), ...this.localLearned]);
    return { kinds: new Set(FINDING_KINDS.filter((kind) => kindOn(this.app, kind))), spell: this.spell, learned };
  }

  /**
   * The recompute after the document stops changing, in short tasks (the engine's checks, the script's vocabulary,
   * then spelling a slice of the script at a time) with a yield after each, so a key pressed meanwhile never waits
   * long. A change in between starts over. Checks of single paragraphs are cached per paragraph (check.ts), so
   * mostly the edited paragraph is checked again.
   */
  private async runInSteps(): Promise<void> {
    if (this.formatReview) return this.runNow();
    const pass = ++this.pass;
    const paragraphs = this.app.session.doc.paragraphs();
    const options = this.checkOptions();
    const step = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return pass === this.pass;
    };
    const analysis = await this.analyzeInWorker(paragraphs, options.kinds);
    if (pass !== this.pass) return;
    const found = analysis?.findings ?? scriptFindings(paragraphs, options.kinds);
    if (options.kinds.has("spelling")) {
      if (!(await step())) return;
      const vocabulary = analysis?.vocabulary ?? scriptVocabulary(paragraphs);
      for (const batch of options.spell.batches(paragraphs, options.learned, vocabulary)) {
        for (const finding of batch) found.push(finding);
        if (!(await step())) return;
      }
    }
    if (!(await step())) return;
    this.finish(paragraphs, inScriptOrder(paragraphs, found));
    await (this.reading = this.readGrammar(paragraphs));
  }

  /** Grammar comes from a helper that takes milliseconds a line, so the other marks don't wait for it. */
  private async readGrammar(paragraphs: readonly Paragraph[]): Promise<void> {
    const pass = this.pass;
    if (kindOn(this.app, "grammar") && await this.grammar.read(paragraphs, () => pass === this.pass, () => this.refresh()) && pass === this.pass) this.refresh();
    if (this.grammarChecked || pass !== this.pass) return;
    this.grammarChecked = true;
    this.emit();
  }

  /** Recompute now. Exposed for tests and for actions that need fresh findings. */
  runNow(): void {
    clearTimeout(this.timer);
    this.pass++;
    if (this.formatReview) {
      const script = this.app.session.script();
      this.finish(script.paragraphs, formatFindings(script, this.formatReview.included));
      return;
    }
    const paragraphs = this.app.session.doc.paragraphs();
    this.finish(paragraphs, computeFindings(paragraphs, this.checkOptions()));
    this.reading = this.readGrammar(paragraphs);
  }

  reviewFormat(included?: ReadonlySet<string>): void {
    const app = this.app;
    if (app.ui.modal) app.closeModal();
    if (app.ui.focusMode) app.setFocusMode(false);
    app.togglePanel("proofread", true);
    this.formatReview = included ? { included } : {};
    this.runNow();
    const first = this.findings[0];
    if (first && !app.editor) requestReveal(app.session, { paragraphId: first.paragraphId, offset: first.from });
    app.setView("script");
    if (first) this.reveal(first);
    this.emit();
  }

  showAll(): void {
    this.formatReview = null;
    this.schedule(0);
    this.emit();
  }

  private finish(paragraphs: readonly Paragraph[], findings: Finding[]): void {
    for (const paragraph of paragraphs) {
      const was = this.paragraphs.get(paragraph.id);
      if (was && was !== paragraph) this.grammar.carry(was, paragraph);
    }
    this.paragraphs = new Map(paragraphs.map((paragraph) => [paragraph.id, paragraph]));
    this.base = findings;
    this.aiFindings = this.aiFindings.filter((finding) => this.aiStillHolds(finding));
    this.refresh();
    if (!this.checked) {
      this.checked = true;
      this.emit();
    }
  }

  private aiStillHolds(finding: Finding): boolean {
    // Against the script as it is now: the last background check may have been before the latest words.
    const { doc } = this.app.session, paragraph = doc.has(finding.paragraphId) ? doc.paragraphs()[doc.indexOf(finding.paragraphId)] : undefined;
    const quote = this.aiQuotes.get(finding.id);
    // The model saw line breaks and notes as spaces.
    return !!paragraph && quote !== undefined && atWordEdges(plainText(paragraph.runs), finding.from, finding.to) && plainText(paragraph.runs).slice(finding.from, finding.to).replace(/[\n\u0001]/g, " ") === quote
      // What is wrong in action can be right in dialogue.
      && (this.aiTypes.get(finding.id) ?? paragraph.type) === paragraph.type
      && (finding.replacement === undefined || !spansBreak(paragraph, finding.from, finding.to))
      && (finding.rule !== "ai.grammar" || this.aiLines.get(finding.id) === plainText(paragraph.runs));
  }

  /** Grammar for the lines read so far. A sentence still being typed is not wrong yet. */
  private grammarFindings(): Finding[] {
    if (this.formatReview || !kindOn(this.app, "grammar")) return [];
    const found = this.grammar.findings([...this.paragraphs.values()]);
    if (!found.length) return found;
    const taken = new Map<string, Finding[]>();
    for (const finding of this.base) if (finding.kind === "spelling" || finding.kind === "repeat") taken.set(finding.paragraphId, [...(taken.get(finding.paragraphId) ?? []), finding]);
    return found.filter(({ paragraphId, from, to, kind }) => {
      if (!kindOn(this.app, kind)) return false;
      if (taken.get(paragraphId)?.some((other) => other.from < to && other.to > from)) return false;
      if (this.changed(paragraphId)) return false;
      return paragraphId !== this.writing || /[.?!]/.test(plainText(this.paragraphs.get(paragraphId)!.runs).slice(to));
    });
  }

  private ignoredWords(): string[] {
    return [...readList(this.app.session, IGNORED_WORDS_KEY), ...this.localIgnoredWords];
  }

  ignoredIds(): Set<string> {
    return new Set([...readList(this.app.session, IGNORED_KEY), ...this.localIgnored]);
  }

  private refresh(): void {
    const ignored = this.ignoredIds(), quiet = this.formatReview ? new Set<string>() : this.checkOptions().learned;
    const loud = (finding: Finding) => !onlySpells(finding, this.wordOf(finding), quiet);
    const grammar = this.grammarFindings().filter(loud), flagged = [...this.base, ...grammar];
    const ai = this.formatReview ? [] : this.aiFindings.filter((finding) => !this.changed(finding.paragraphId) && loud(finding) && !coveredBySpelling(finding, flagged, this.paragraphs));
    // A stage play's scenes have no INT., EXT. or time of day. Check Script Format makes its own exceptions (formatFindings).
    const stage = documentTemplate(this.app.session.doc) === "stage";
    // A heading finished since the last check waits for the next one: what was missing from it may be there now.
    const base = this.formatReview ? this.base : this.base.filter(({ rule, paragraphId }) =>
      !rule.startsWith("structure.heading-") || !stage && paragraphId !== this.writing && !this.changed(paragraphId));
    const all = [...base, ...grammar, ...ai];
    const order = new Map([...this.paragraphs.keys()].map((id, index) => [id, index]));
    const shown = all.filter((finding) => !ignored.has(finding.id));
    shown.sort((a, b) => ((order.get(a.paragraphId) ?? 0) - (order.get(b.paragraphId) ?? 0)) || a.from - b.from);
    const ignoredCount = all.length - shown.length + (this.formatReview ? 0 : this.app.session.readOnly ? this.localIgnoredWords.size : this.ignoredWords().length);
    if (this.selectedId && !shown.some((finding) => finding.id === this.selectedId)) this.selectedId = null;
    // Typing elsewhere in the script finds the same things: leave the marks and the panel alone. A finding's
    // paragraph is the same object until it changes, so its marks and snippet are still right.
    const shownParagraphs = shown.map((finding) => this.paragraphs.get(finding.paragraphId));
    const unchanged = ignoredCount === this.ignoredCount && this.selectedId === this.shownSelected && shown.length === this.findings.length
      && shown.every((finding, i) => sameFinding(finding, this.findings[i]!) && shownParagraphs[i] === this.shownParagraphs[i]);
    if (unchanged) return;
    this.findings = shown;
    this.shownParagraphs = shownParagraphs;
    this.shownSelected = this.selectedId;
    this.ignoredCount = ignoredCount;
    this.decorate();
    this.emit();
  }

  private decorate(): void {
    const editor = this.app.editor;
    this.decorated = editor;
    this.decoratedSession = this.app.session;
    // A new handler makes ProseMirror redraw an otherwise unchanged underline. Keep
    // the actions for the findings still on screen, without holding on to old scripts.
    const previous = this.clicks;
    this.clicks = new Map();
    editor?.setDecorations("proofread", this.findings.map(({ id, paragraphId, from, to, kind, replacement, message }) => {
      // A closure here would also retain the preceding map on every check.
      const handlers = previous.get(id) ?? { onClick: this.focus.bind(this, id), onMenu: this.openMenu.bind(this, id) };
      this.clicks.set(id, handlers);
      return {
        paragraphId, from, to, ...handlers,
        className: `proofread-mark proofread-${kind}${id === this.selectedId ? " proofread-selected" : ""}`,
        title: replacement !== undefined ? `${message} Suggestion: ${replacement}` : message,
      };
    }), "gradual");
  }

  /** The writer clicked a mark: show it in the panel. */
  focus(id: string): void {
    this.selectedId = id;
    this.app.togglePanel("proofread", true);
    this.refresh();
  }

  reveal(finding: Finding): void {
    this.selectedId = finding.id;
    const editor = this.app.editor;
    if (editor) {
      editor.revealParagraph(finding.paragraphId, { offset: finding.from });
      editor.setSelection({ paragraphId: finding.paragraphId, offset: finding.from }, { paragraphId: finding.paragraphId, offset: finding.to });
    }
    this.refresh();
  }

  /** The finding as it stands in the current text, or null when the text has changed and it no longer applies. */
  private current(id: string): Finding | null {
    this.runNow();
    return this.findings.find((finding) => finding.id === id) ?? null;
  }

  /** Apply a finding's replacement (or one of its alternatives). Never called except by the writer's click. */
  accept(finding: Finding, replacement = finding.replacement): void {
    const fresh = this.current(finding.id);
    if (!fresh || replacement === undefined) {
      this.app.toast("That suggestion no longer applies.", "info");
      return;
    }
    if (this.app.session.readOnly) return;
    // The words around it changed since this line was read: a co-writer may have put it right from the other side.
    if (fresh.rule.startsWith("grammar.") && !this.grammar.knows(this.paragraphs.get(fresh.paragraphId)!)) {
      void this.acceptWhenRead(fresh, replacement);
      return;
    }
    replaceInParagraph(this.app, fresh.paragraphId, fresh.from, fresh.to, replacement);
    this.moveAi(fresh, replacement);
    this.runNow();
  }

  private async acceptWhenRead(finding: Finding, replacement: string): Promise<void> {
    const { session } = this.app, paragraph = this.paragraphs.get(finding.paragraphId)!;
    const read = await this.grammar.readNow(paragraph);
    if (this.app.session !== session) return;
    this.refresh();
    const now = this.findings.find((other) => other.paragraphId === finding.paragraphId && other.rule === finding.rule && other.from === finding.from && other.to === finding.to
      && (other.replacement === replacement || other.alternatives?.includes(replacement)));
    if (read && now && !this.changed(paragraph.id) && this.paragraphs.get(paragraph.id) === paragraph) this.accept(now, replacement);
    else this.app.toast("That suggestion no longer applies.", "info");
  }

  /** A fix leaves the AI's other suggestions in the line standing, except one for the very next word: "These" and "dog" both fixed "This dogs". */
  private moveAi({ paragraphId, from, to }: Finding, replacement: string): void {
    const shift = replacement.length - (to - from), line = plainText(this.app.session.doc.paragraph(paragraphId).runs), before = plainText(this.paragraphs.get(paragraphId)!.runs);
    this.aiFindings = this.aiFindings.flatMap((finding) => {
      if (finding.paragraphId !== paragraphId) return [finding];
      if (finding.from < to && finding.to > from) return [];
      if (finding.rule === "ai.grammar" && !before.slice(Math.min(to, finding.to), Math.max(from, finding.from)).trim()) return [];
      this.aiLines.set(finding.id, line);
      return [finding.from >= to ? { ...finding, from: finding.from + shift, to: finding.to + shift } : finding];
    });
  }

  ignore(finding: Finding): void {
    const session = this.app.session;
    const list = readList(session, IGNORED_KEY);
    if (session.readOnly) this.localIgnored.add(finding.id);
    else if (!list.includes(finding.id)) writeList(session, IGNORED_KEY, [...list, finding.id]);
    this.refresh();
  }

  /** The word a spelling finding marks. */
  private wordOf(finding: Finding): string {
    const paragraph = this.paragraphs.get(finding.paragraphId);
    return paragraph ? plainText(paragraph.runs).slice(finding.from, finding.to) : "";
  }

  /** Every place the same misspelling is marked, this one included. */
  sameWord(finding: Finding): Finding[] {
    if (finding.kind !== "spelling") return [finding];
    const word = this.wordOf(finding).toLowerCase();
    return this.findings.filter((other) => other.kind === "spelling" && this.wordOf(other).toLowerCase() === word);
  }

  /** Fix the same misspelling everywhere, as one undo step. */
  acceptAll(finding: Finding, replacement = finding.replacement): void {
    const fresh = this.current(finding.id);
    if (!fresh || replacement === undefined) {
      this.app.toast("That suggestion no longer applies.", "info");
      return;
    }
    const { session } = this.app, all = this.sameWord(fresh);
    if (session.readOnly) return;
    const chosenFor = this.wordOf(fresh), words = all.map((other) => this.wordOf(other));
    session.undo.stopCapturing();
    // From the end of the script back, so earlier offsets still count.
    const fixes = words.map((word) => matchCase(replacement, chosenFor, word));
    session.edit(() => { for (let i = all.length - 1; i >= 0; i--) session.doc.rewriteText(all[i]!.paragraphId, fixes[i]!, all[i]!.from, all[i]!.to); });
    for (let i = all.length - 1; i >= 0; i--) this.moveAi(all[i]!, fixes[i]!);
    session.undo.stopCapturing();
    this.runNow();
    this.app.toast(`Changed in ${all.length} ${all.length === 1 ? "place" : "places"}.`, "info");
  }

  /** Stop marking this word in this script, without teaching it to the Mac. */
  ignoreWord(finding: Finding): void {
    const word = this.wordOf(finding).toLowerCase(), { session } = this.app;
    if (!word) return;
    const list = readList(session, IGNORED_WORDS_KEY);
    if (session.readOnly) this.localIgnoredWords.add(word);
    else if (!list.includes(word)) writeList(session, IGNORED_WORDS_KEY, [...list, word]);
    this.runNow();
  }

  /** The menu a right-click on a mark opens, as in other Mac apps: corrections first. */
  private async openMenu(id: string): Promise<void> {
    const finding = this.findings.find((item) => item.id === id);
    if (!finding) return;
    const { session } = this.app, { readOnly } = session, spelling = finding.kind === "spelling", same = spelling ? this.sameWord(finding).length : 1;
    const fixes = (finding.alternatives ?? (finding.replacement === undefined ? [] : [finding.replacement])).slice(0, 5);
    const items: MarkMenuItem[] = [
      ...(fixes.length ? fixes.map((fix, i) => ({ id: `fix:${i}`, label: describeFix(fix), enabled: !readOnly })) : [{ id: "none", label: spelling ? "No suggestions" : finding.message, enabled: false }]),
      null,
      ...(same > 1 && fixes.length ? [{ id: "all", label: `Change All ${same} to “${fixes[0]}”`, enabled: !readOnly }] : []),
      { id: "ignore", label: "Ignore" },
      ...(spelling ? [{ id: "ignoreWord", label: "Ignore All" }, { id: "learn", label: "Learn Spelling" }] : []),
      null,
      { id: "show", label: "Show in Proofread" },
    ];
    const marked = this.wordOf(finding);
    const alike = () => this.findings.filter((other) => other.paragraphId === finding.paragraphId && (other.rule === finding.rule) && this.wordOf(other) === marked).length;
    const before = alike(), line = this.paragraphs.get(finding.paragraphId);
    const chosen = await desktop.invoke<string | null>(PROOFREAD.menu, items);
    if (!chosen || this.app.session !== session) return;
    // IDs count repeats: if the line changed meanwhile, this ID may now belong to another copy of the same slip.
    this.runNow();
    if (chosen !== "show" && this.paragraphs.get(finding.paragraphId) !== line && Math.max(before, alike()) > 1) {
      this.app.toast("That suggestion no longer applies.", "info");
      return;
    }
    if (chosen.startsWith("fix:")) this.accept(finding, fixes[Number(chosen.slice(4))]);
    else if (chosen === "all") this.acceptAll(finding);
    else if (chosen === "show") this.focus(id);
    else {
      // The line may have changed while the menu was open.
      const fresh = this.current(id);
      if (!fresh) return;
      if (chosen === "ignore") this.ignore(fresh);
      else if (chosen === "ignoreWord") this.ignoreWord(fresh);
      else if (chosen === "learn") this.learn(fresh);
    }
  }

  restoreIgnored(): void {
    const session = this.app.session;
    // Restoring a check on sides must leave decisions about the rest of the draft alone.
    const scope = this.formatReview && new Set(this.base.map(f => f.id));
    if (scope) for (const id of scope) this.localIgnored.delete(id);
    else { this.localIgnored.clear(); this.localIgnoredWords.clear(); }
    if (!session.readOnly) writeList(session, IGNORED_KEY, scope ? readList(session, IGNORED_KEY).filter(id => !scope.has(id)) : []);
    if (!scope && !session.readOnly && readList(session, IGNORED_WORDS_KEY).length) writeList(session, IGNORED_WORDS_KEY, []);
    this.runNow();
  }

  /** Add a word to this script's learned words and to the system dictionary, or only to this window for a read-only script. */
  learn(finding: Finding): void {
    const paragraph = this.paragraphs.get(finding.paragraphId);
    if (!paragraph) return;
    const word = plainText(paragraph.runs).slice(finding.from, finding.to);
    if (!word) return;
    const session = this.app.session;
    const list = readList(session, LEARNED_KEY);
    if (session.readOnly) this.localLearned.add(word.toLowerCase());
    else if (!list.includes(word.toLowerCase())) writeList(session, LEARNED_KEY, [...list, word.toLowerCase()]);
    if (!session.readOnly) desktop.spelling.addToDictionary(word);
    this.spell.forget(word);
    this.runNow();
  }

  /** Tools > Check Spelling and Grammar: everything found as the writer typed, from the first one. */
  async review(): Promise<void> {
    if (this.formatReview) this.showAll();
    this.app.togglePanel("proofread", true);
    this.selectedId = null;
    if (!this.findings.length) {
      // Nothing found yet isn't nothing wrong: grammar takes a moment longer.
      this.runNow();
      const { pass } = this;
      if (!this.findings.length) await this.reading;
      if (pass !== this.pass) return;
    }
    this.next(1);
  }

  get checksGrammar(): boolean {
    return kindOn(this.app, "grammar");
  }

  /** Grammar is switched on and can't be checked. */
  get grammarMissing(): boolean {
    return kindOn(this.app, "grammar") && !this.grammar.available;
  }

  /** Step to the next finding after the caret, wrapping around. */
  next(step: 1 | -1 = 1): void {
    // The last check may have been before the latest words.
    if (!this.findings.length) this.runNow();
    if (!this.findings.length) {
      this.app.toast(this.grammarMissing ? GRAMMAR_MISSING : "No proofreading suggestions.", "info");
      return;
    }
    const index = this.findings.findIndex((finding) => finding.id === this.selectedId);
    const target = this.findings[(index + step + this.findings.length) % this.findings.length]!;
    this.app.togglePanel("proofread", true);
    this.reveal(target);
  }

  // ---- AI check ----

  cancelAi(): void {
    this.aiToken++;
    this.aiRun?.cancel();
    this.aiRun = null;
    if (this.ai.running) this.setAi({ running: false });
  }

  setAiScope(scope: AiScope): void {
    this.aiScope = scope;
    this.emit();
  }

  private setAi(state: AiState): void {
    this.ai = state;
    this.emit();
  }

  /** Start the AI on this Mac again and go on with the check it stopped. */
  async restartAi(): Promise<void> {
    if (this.ai.running) return;
    const token = ++this.aiToken, chosen = chosenAi(this.app);
    this.setAi({ running: true, progress: "Starting AI on this Mac…" });
    try {
      await startLocalAi();
    } catch (error) {
      if (token === this.aiToken) this.setAi({ running: false, stopped: true, error: errorMessage(error) });
      return;
    }
    if (token !== this.aiToken) return;
    this.setAi({ running: false });
    // Picking another provider meanwhile is no request to send the script there.
    if (chosen === chosenAi(this.app)) await this.checkWithAi(this.aiScope);
  }

  async checkWithAi(scope: AiScope): Promise<void> {
    if (this.ai.running) return;
    if (this.formatReview) this.showAll();
    const token = ++this.aiToken;
    this.aiScope = scope;
    const script = this.app.session.script();
    let paragraphs = script.paragraphs;
    if (scope === "scene") paragraphs = sceneParagraphs(paragraphs, this.app.editor?.currentParagraphId() ?? null);
    this.setAi({ running: true, progress: "Starting…" });
    const endpoint = this.ollamaEndpoint(), kept = new Set<string>();
    let ready = false, used: ProviderId | undefined;
    try {
      const status = await desktop.invoke<AiStatus>(AI_CHANNELS.status);
      ready = activeReady(status);
      used = status.active.provider;
      const size = Math.max(2000, Math.min(15_000, Math.floor(status.active.contextChars / 6)));
      const chunks = chunkParagraphs(paragraphs, size);
      if (!chunks.length) {
        this.setAi({ running: false, kept: 0 });
        return;
      }
      const local = !judgesWholeScript(status.active.provider), names = characterNames(script.paragraphs);
      const misspelled = (word: string) => desktop.spelling.isMisspelled(word);
      // A local model gets a few lines at a time, for spelling and grammar only (see localcheck.ts).
      const localPart = (lines: ChunkLine[]) => ({ lines, system: LOCAL_CHECK_SYSTEM, prompt: localPrompt(lines), json: false, answered: (raw: string) => answeredLines(raw, lines, misspelled), parse: (raw: string) => parseLocalCheck(raw, lines, misspelled) });
      const parts = local ? localBatches(chunks).map(localPart)
        : chunks.map((chunk) => ({ lines: chunk.lines, system: AI_CHECK_SYSTEM, prompt: checkPrompt(chunk, names), json: true, answered: (raw: string) => isReadable(raw) ? chunk.lines : [], parse: (raw: string) => parseAiFindings(raw, chunk) }));
      const lines = parts.reduce((n, part) => n + part.lines.length, 0);
      let read = 0, unchecked = 0, understood = false;
      const ask = (part: typeof parts[number]) => this.askPart(part, sendTo(status.active.provider, endpoint), ready);
      // Each answer shows as it comes in: a long script takes a local model many minutes. It replaces earlier AI findings for its lines.
      const keep = (part: typeof parts[number], answer: string, answered: readonly ChunkLine[]) => {
        const checked = new Map(answered.map((line) => [line.paragraph.id, line]));
        const found = part.parse(answer).filter((finding) => checked.has(finding.paragraphId));
        this.aiFindings = this.aiFindings.filter((finding) => !checked.has(finding.paragraphId));
        for (const finding of found) {
          const { paragraph, text } = checked.get(finding.paragraphId)!;
          this.aiQuotes.set(finding.id, text.slice(finding.from, finding.to));
          this.aiLines.set(finding.id, plainText(paragraph.runs));
          this.aiTypes.set(finding.id, paragraph.type);
          kept.add(finding.id);
          // The line may have changed while the model read it.
          if (this.aiStillHolds(finding)) this.aiFindings.push(finding);
        }
        this.refresh();
      };
      for (const [index, part] of parts.entries()) {
        if (token !== this.aiToken) return;
        // The prompt was chosen for the provider the check started with, so every part goes to that provider, and the
        // check stops if the writer picks another one partway (they may have switched to keep the script local).
        if (index > 0 && ((await desktop.invoke<AiStatus>(AI_CHANNELS.status)).active.provider !== status.active.provider || this.ollamaEndpoint() !== endpoint)) {
          throw new Error(PROVIDER_CHANGED);
        }
        if (token !== this.aiToken) return;
        this.setAi({ running: true, progress: parts.length === 1 ? "Checking…" : local ? `Checked ${read} of ${lines} lines${read ? "" : ". A long script takes a while."}` : `Checking part ${index + 1} of ${parts.length}` });
        const answer = await ask(part);
        if (token !== this.aiToken) return;
        const answered = part.answered(answer);
        if (!answered.length && !understood) throw new Error(UNREADABLE);
        understood = true;
        keep(part, answer, answered);
        // A small model can leave lines out. Ask once more for those, so no suggestions means they were read.
        const missed = part.lines.filter((line) => !answered.includes(line));
        if (missed.length) {
          const again = local ? localPart(missed) : part, second = await ask(again);
          if (token !== this.aiToken) return;
          const late = again.answered(second);
          keep(again, second, late);
          unchecked += missed.length - late.length;
        }
        read += part.lines.length;
      }
      this.runNow();
      // Grammar found meanwhile takes the place of the same finding from AI.
      for (let reading; reading !== this.reading;) await (reading = this.reading);
      if (token !== this.aiToken) return;
      this.setAi({ running: false, kept: this.findings.filter((finding) => kept.has(finding.id)).length, ...(unchecked ? { unchecked } : {}) });
    } catch (error) {
      if (token !== this.aiToken) return;
      // Set up when the check began, so it needs starting again and not setting up.
      if (kept.size) this.runNow();
      const dropped = ready && used === "ollama" && needsAiSetup(error);
      const stopped = dropped && isLoopbackAddress(endpoint) || errorMessage(error) === LOCAL_AI_STOPPED;
      // Nothing on this Mac can start an Ollama somewhere else again.
      if (dropped && !stopped) this.setAi({ running: false, error: `${destinationName("ollama", endpoint)} stopped answering.` });
      else this.setAi({ running: false, error: stopped ? LOCAL_AI_STOPPED : errorMessage(error), ...(stopped ? { stopped } : needsAiSetup(error) ? { setupRequired: true } : {}) });
    } finally {
      if (token === this.aiToken) this.aiRun = null;
    }
  }

  private askPart({ system, prompt, json }: { system: string; prompt: string; json: boolean }, to: { provider: ProviderId; ollamaEndpoint?: string }, quiet: boolean): Promise<string> {
    const run = runAi({ tier: "fast", ...to, whileSelected: true, system, messages: [{ role: "user", content: prompt }], ...(json ? { json } : {}),
      // A full part of a rough draft can hold dozens of mistakes, and a cut-off answer can't be read at all.
      maxTokens: judgesWholeScript(to.provider) ? 4000 : 2000 }, undefined, { quiet });
    this.aiRun = run;
    return run.done;
  }
}
