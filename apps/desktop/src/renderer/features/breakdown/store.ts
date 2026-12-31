import { castSuggestions, normalizeSuggestions, scenesOf, type BreakdownSuggestion, type Script } from "@screenplay/engine";
import { AI_CHANNELS, AI_SETTINGS, judgesWholeScript, WHOLE_SCRIPT_NEEDS, type AiStatus, type ProviderId } from "../../../shared/channels/ai.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { revealScene } from "../../core/reveal-scene.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { desktop } from "../../core/platform.ts";
import { whenStill } from "../../core/when-still.ts";
import { AiClientError, runAi, type AiRun } from "../assistant/client.ts";
import { preferredProvider, sendTo } from "../assistant/provider.ts";
import { cancelAiRetry, retryWhenAiReady } from "../assistant/setup.ts";
import { needsAiSetup } from "../assistant/setup-state.ts";
import { writtenScript } from "../navigator/structure-model.ts";
import { caretParagraph } from "../story-map/caret.ts";
import { breakdownHighlights } from "./highlights.ts";
import { breakdownRequest, parseBreakdown } from "./request.ts";
import { liveSpan, tagReviewed, type ReviewSuggestion } from "./review.ts";

export const showTags = () => app.setting("breakdown.showTags", app.ui.rightPanel === "breakdown");

/** A scene's suggestions and what the writer has done with them so far. They stay while the caret is in other scenes. */
interface Review { rows: ReviewSuggestion[]; message: string; resultProvider?: ProviderId }

export class BreakdownStore {
  /** The rows on screen: the caret's scene, or every scene. */
  rows: ReviewSuggestion[] = [];
  sceneIndex = -1;
  all = false;
  busy = false;
  progress = "";
  error = "";
  setupRequired = false;
  provider: ProviderId = "ollama";
  providerReady = false;
  /** False until the first answer, so the panel does not offer setup before it knows. */
  providerKnown = false;
  revision = 0;
  private reviews = new Map<string, Review>();
  private batch: Omit<Review, "rows"> = { message: "" };
  /** The scene a request is running for. Undefined while it runs for all of them. */
  private asked?: string;
  private listeners = new Set<() => void>();
  private run?: AiRun;
  private token = 0;
  private session = app.session;
  private headingId?: string;
  private drawn = false;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.revision;
  private isOpen = () => app.ui.rightPanel === "breakdown";
  private isActive = () => this.isOpen() || showTags();
  private onSelection = () => { if (this.isOpen()) this.followCaret(); };
  private get shown() { return this.all ? this.batch : this.reviews.get(this.headingId ?? ""); }
  get message() { return this.shown?.message ?? ""; }
  get resultProvider() { return this.shown?.resultProvider; }
  /** Whether the request that is running will change the rows on screen. */
  get busyHere() { return this.busy && (this.all || !this.asked || this.asked === this.headingId); }
  private emit() {
    this.rows = this.all ? scenesOf(this.session.script().paragraphs).flatMap(scene => this.reviews.get(scene.headingId)?.rows ?? [])
      : this.reviews.get(this.headingId ?? "")?.rows ?? [];
    this.revision++; for (const listener of this.listeners) listener();
  }
  private draw = () => {
    const editor = app.editor;
    if (!editor) { this.drawn = false; return; }
    if (!this.isActive()) {
      if (this.drawn) {
        editor.setDecorations("breakdown", []);
        this.drawn = false;
      }
      return;
    }
    const marks = breakdownHighlights(this.session.script(), showTags(), this.isOpen() ? this.rows : []);
    if (marks.length || this.drawn) {
      editor.setDecorations("breakdown", marks);
      this.drawn = marks.length > 0;
    }
  };
  private readonly refresh = whenStill(() => {
    if (!this.isActive()) return;
    if (this.isOpen()) this.followCaret(false);
    this.draw();
  }, 150);
  private reviewRows(script: Script, suggestions: BreakdownSuggestion[]): ReviewSuggestion[] {
    const scenes = scenesOf(script.paragraphs);
    return suggestions.map(row => ({ ...row, checked: true, headingId: scenes[row.sceneIndex]!.headingId }));
  }
  /** The scene's review, started with its cast. */
  private review(script: Script, index: number): Review {
    const headingId = scenesOf(script.paragraphs)[index]!.headingId;
    let review = this.reviews.get(headingId);
    if (!review) this.reviews.set(headingId, review = { rows: this.reviewRows(script, castSuggestions(script, index)), message: "" });
    return review;
  }
  /** `fresh` with the writer's choices on rows that were already there. A cast row is the same one while it names the
   * same words in the same line, wherever its scene and those words now are. */
  private keepChoices(rows: ReviewSuggestion[], fresh: ReviewSuggestion[]): ReviewSuggestion[] {
    const words = (row: ReviewSuggestion) => JSON.stringify([row.paragraphId, row.quote]);
    const byId = new Map(rows.map(row => [row.id, row])), cast = new Map(rows.filter(row => row.source === "script").map(row => [words(row), row]));
    return fresh.map(row => {
      const old = byId.get(row.id) ?? (row.source === "script" ? cast.get(words(row)) : undefined);
      return !old || old.id === row.id ? old ?? row : { ...row, checked: old.checked, label: old.label, category: old.category };
    });
  }
  /** After an edit in the scene, or on coming back to it: add cast the script now has (a new cue, an undone tag) and drop
   * cast rows whose words are gone or now tagged, keeping the writer's choices on rows that remain and every model row. */
  private reconcileCast() {
    if (this.all || this.sceneIndex < 0) return;
    const script = this.session.script(), review = this.review(script, this.sceneIndex);
    const had = review.rows.filter(row => row.source === "script");
    const cast = this.keepChoices(had, this.reviewRows(script, castSuggestions(script, this.sceneIndex)));
    if (cast.length === had.length && cast.every(row => had.includes(row))) return;
    review.rows = [...cast, ...review.rows.filter(row => row.source !== "script")];
    this.emit();
  }
  private followCaret = (redraw = true) => {
    const scenes = scenesOf(writtenScript(this.session.script()).paragraphs), id = caretParagraph(this.session);
    const index = id ? scenes.findIndex(s => s.paragraphIds.includes(id)) : scenes.length ? 0 : -1;
    const headingId = scenes[index]?.headingId;
    if (headingId === this.headingId && index === this.sceneIndex) { this.reconcileCast(); return; }
    if (headingId !== this.headingId) {
      const left = this.reviews.get(this.headingId ?? "");
      if (left) left.message = "";
      // A running request goes on, and its answer is kept for its own scene.
      if (!this.all && !this.busy) this.clearError();
    }
    this.sceneIndex = index; this.headingId = headingId;
    this.reconcileCast();
    this.emit();
    if (redraw) this.draw();
  };
  private clearError() { cancelAiRetry(this); this.error = ""; this.setupRequired = false; }
  cancel = () => {
    cancelAiRetry(this);
    this.token++; this.run?.cancel(); this.run = undefined;
    this.busy = false; this.progress = ""; this.emit();
  };
  update = (id: string, patch: Partial<Pick<ReviewSuggestion, "checked" | "label" | "category">>) => {
    for (const review of this.reviews.values()) if (review.rows.some(row => row.id === id)) review.rows = review.rows.map(row => row.id === id ? { ...row, ...patch } : row);
    this.emit(); this.draw();
  };
  reveal = (row: ReviewSuggestion) => {
    const span = liveSpan(this.session.script(), row);
    if (span) app.editor?.revealParagraph(span.paragraphId, { offset: span.start, ifNeeded: true });
  };
  next = () => {
    const next = scenesOf(this.session.script().paragraphs)[this.sceneIndex + 1];
    if (!next) return;
    this.all = false;
    // From a planning view, open the script on that scene.
    if (!app.editor) { this.emit(); revealScene(next.headingId); return; }
    app.editor.setSelection({ paragraphId: next.headingId, offset: 0 });
    app.editor.revealParagraph(next.headingId);
    this.followCaret();
  };
  tag = () => {
    if (this.session.readOnly || this.busyHere) return;
    try {
      app.flushPending();
      const { tagged, skipped } = tagReviewed(this.session, this.rows);
      for (const row of this.rows) {
        const review = this.reviews.get(row.headingId)!;
        review.rows = review.rows.filter(kept => !kept.checked);
      }
      this.shown!.message = `Tagged ${tagged}.${skipped ? ` Skipped ${skipped}: the text moved, is already tagged, or has no name.` : ""}`;
      this.error = ""; this.emit(); this.draw();
    } catch (error) { this.error = errorMessage(error); this.emit(); }
  };

  /** `scene` is where the writer asked, wherever the caret goes while the answer is on its way. */
  suggest = async (all: boolean, scene = this.headingId) => {
    if (this.busy || (!all && !scene)) return;
    this.cancel();
    const token = this.token, session = this.session;
    const current = () => token === this.token && session === app.session && app.ui.rightPanel === "breakdown";
    this.busy = true; this.asked = all ? undefined : scene; this.clearError();
    if (this.shown) this.shown.message = "";
    this.emit();
    try {
      app.flushPending();
      const status = await desktop.invoke<AiStatus>(AI_CHANNELS.status);
      if (!current()) return;
      const provider = preferredProvider(status);
      this.provider = provider;
      this.providerReady = Boolean(status.providers.find(p => p.provider === provider)?.ready);
      this.providerKnown = true;
      this.emit();
      if (all && !judgesWholeScript(provider)) throw new Error(WHOLE_SCRIPT_NEEDS);
      const endpoint = app.setting<string>(AI_SETTINGS.ollamaEndpoint, "");
      const script = session.script(), scenes = scenesOf(script.paragraphs), at = (now: Script, id: string) => scenesOf(now.paragraphs).findIndex(s => s.headingId === id);
      const targets = all ? scenes.map(s => s.headingId) : [scene!];
      if (all) { this.batch = { message: "" }; this.all = true; scenes.forEach((_, index) => this.review(script, index)); }
      else if (this.headingId === scene) this.all = false;
      this.emit(); this.draw();
      for (const [ordinal, id] of targets.entries()) {
        if (!current()) return;
        const before = session.script(), index = at(before, id);
        if (index < 0) continue;
        this.progress = all ? `Scene ${ordinal + 1} of ${targets.length}` : `Scene ${index + 1} of ${scenes.length}`;
        this.emit();
        const request = breakdownRequest(before, index);
        let parsed: ReturnType<typeof parseBreakdown> | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          this.run = runAi({ ...sendTo(provider, endpoint), tier: "fast", json: true, maxTokens: 2000, ...request });
          const answer = await this.run.done;
          if (!current()) return;
          try { parsed = parseBreakdown(answer); break; }
          catch (error) { if (attempt === 1) throw error; }
        }
        // The writer may have gone on writing meanwhile, so the words are found in the script as it is now.
        const now = session.script(), place = at(now, id);
        if (place < 0) continue;
        const review = this.review(now, place);
        review.rows = this.keepChoices(review.rows, this.reviewRows(now, normalizeSuggestions(parsed, now, place)));
        review.resultProvider = provider;
        if (all) this.batch.resultProvider = provider;
        this.emit(); this.draw();
      }
      const done = all ? this.batch : this.reviews.get(scene!);
      const found = all ? [...this.reviews.values()].some(review => review.rows.length) : !!this.reviews.get(scene!)?.rows.length;
      if (done) done.message = found ? "Review the names and uncheck elements you don't want to tag." : "No untagged elements found.";
    } catch (error) {
      if (current() && !(error instanceof AiClientError && error.code === "cancelled")) {
        this.error = errorMessage(error);
        this.setupRequired = needsAiSetup(error);
        if (this.setupRequired) retryWhenAiReady(this, () => { if (current()) void this.suggest(all, scene); });
      }
    } finally {
      if (current()) { this.busy = false; this.progress = ""; this.run = undefined; this.emit(); }
    }
  };

  start() {
    let editor: EditorBridge | null = null, offSelection: (() => void) | undefined;
    let offChange: (() => void) | undefined;
    let open = false, tags = false, settings: unknown, statusToken = 0;
    const refreshStatus = () => {
      const token = ++statusToken;
      void desktop.invoke<AiStatus>(AI_CHANNELS.status).then(status => {
        if (token === statusToken) {
          const next = preferredProvider(status);
          this.provider = next;
          this.providerReady = Boolean(status.providers.find(p => p.provider === next)?.ready);
          this.providerKnown = true;
          this.emit();
        }
      }, () => undefined);
    };
    const syncSubscriptions = () => {
      if (this.isActive()) {
        if (!offChange) offChange = this.session.onChange(this.refresh);
      } else {
        this.refresh.cancel();
        offChange?.(); offChange = undefined;
      }
      if (this.isOpen() && editor) {
        if (!offSelection) offSelection = editor.onSelectionChange(this.onSelection);
      } else {
        offSelection?.(); offSelection = undefined;
      }
    };
    const offSession = app.onSession(session => {
      this.refresh.cancel();
      offChange?.(); offChange = undefined;
      if (this.isOpen()) this.cancel();
      else { cancelAiRetry(this); this.token++; this.run?.cancel(); this.run = undefined; this.busy = false; this.progress = ""; }
      this.session = session; this.all = false; this.rows = []; this.headingId = undefined; this.sceneIndex = -1;
      this.reviews.clear(); this.error = ""; this.setupRequired = false;
      syncSubscriptions();
      if (this.isOpen()) { this.followCaret(false); this.emit(); }
      this.draw();
    });
    const changed = () => {
      let needsFollow = false, needsDraw = false;
      if (app.editor !== editor) {
        if (this.drawn) { editor?.setDecorations("breakdown", []); this.drawn = false; }
        offSelection?.(); offSelection = undefined;
        editor = app.editor;
        // Write opens at the top of the script and only then puts the caret back. Its scene and review stay until it has.
        if (this.isOpen()) this.refresh();
        if (this.isActive()) needsDraw = true;
      }
      const nextOpen = this.isOpen(), nextTags = showTags();
      const openChanged = open !== nextOpen, tagsChanged = tags !== nextTags;
      if (openChanged) {
        open = nextOpen;
        if (open) {
          this.headingId = undefined; this.sceneIndex = -1; this.error = ""; this.setupRequired = false;
          this.all = this.all && this.rows.length > 0;
          this.batch.message = ""; for (const review of this.reviews.values()) review.message = "";
          needsFollow = true;
          refreshStatus();
        } else {
          this.cancel();
          this.headingId = undefined; this.sceneIndex = -1;
        }
        needsDraw = true;
      }
      if (tagsChanged) {
        tags = nextTags;
        needsDraw = true;
      }
      if (settings !== app.settings) {
        settings = app.settings;
        if (open && !openChanged) refreshStatus();
      }
      syncSubscriptions();
      if (needsFollow) {
        this.followCaret(false);
        if (openChanged) this.emit();
      }
      if (needsDraw) this.draw();
    };
    const offApp = app.subscribe(changed);
    changed();
    return () => {
      statusToken++;
      this.cancel();
      this.refresh.cancel();
      offApp(); offSession(); offChange?.(); offSelection?.();
      if (this.drawn) { editor?.setDecorations("breakdown", []); this.drawn = false; }
    };
  }
}
