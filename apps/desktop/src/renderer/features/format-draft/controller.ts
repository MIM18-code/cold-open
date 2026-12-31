import { autoApplyHold, DICTATION, formattedByText, type FormatTextRequest, type TakeContext, type TakeResult } from "../../../shared/channels/dictation.ts";
import type { DesktopBridge } from "../../../shared/api.ts";
import type { EditorBridge, Position, Selection } from "../../core/editor-bridge.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import { checkNotes } from "./check-notes.ts";
import { caretLeft, markPlace, movedOn, type Place } from "./place.ts";
import { applyDraftFormatting, captureDraftTarget, DraftGuidance, linesFor, targetIsCurrent, type DraftTarget } from "./target.ts";

export interface DraftFormatState {
  phase: "idle" | "working" | "review";
  target?: DraftTarget;
  take?: TakeResult;
  warnings?: string[];
}
export interface DraftFormatDeps {
  session(): DocumentSession;
  editor(): EditorBridge | null;
  context(target: DraftTarget): TakeContext;
  invoke: DesktopBridge["invoke"];
  alwaysReview(): boolean;
  review(): void;
  /**
   * The result needs a review and the writer has gone on writing: say so, with a button that calls showReview.
   * `earlier` is one that waited while another passage was formatted.
   */
  reviewLater?(earlier?: boolean): void;
  offerFormatterSetup(): void;
  /** Resolves true when a formatter can run now. Otherwise the writer is sent to set one up, and `resume` runs if they do. */
  ensureReady?(resume: () => void): Promise<boolean>;
  cancelReady?(): void;
  notify(message: string, error: boolean): void;
  /** Take back the last notify: the writer is formatting again. */
  clearNotice?(): void;
  /** The passage was formatted where the writer is. */
  applied(message: string): void;
  /** Formatted while the writer was elsewhere: say so, with a way to see it. */
  announce?(message: string, at: Position): void;
  takeHeld?(session: DocumentSession, target: DraftTarget): TakeResult | null;
  heldContinuation?(session: DocumentSession, selection: Selection | null, caret: string | null): DraftTarget | null;
  clearHeld?(target?: DraftTarget): void;
}
let requestId = Date.now();
export const nextFormatRequestId = (): number => ++requestId;
export class DraftFormatController {
  private state: DraftFormatState = { phase: "idle" };
  private generation = 0;
  private activeId: number | undefined;
  private place: Place = { selection: null, focus: null };
  /** Results that still want a review, put aside while another passage is formatted. The last one comes back first. */
  private aside: { state: DraftFormatState; place: Place }[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly deps: DraftFormatDeps;
  constructor(deps: DraftFormatDeps) { this.deps = deps; }
  snapshot = (): DraftFormatState => this.state;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(state: DraftFormatState): void { this.state = state; for (const listener of this.listeners) listener(); }
  cancel(): void {
    const target = this.state.target;
    this.generation++;
    this.deps.cancelReady?.();
    if (this.activeId !== undefined) void this.deps.invoke(DICTATION.cancelFormat, this.activeId).catch(() => undefined);
    this.activeId = undefined;
    this.deps.clearHeld?.(target);
    this.finish();
  }
  /** Nothing is running or in review. A result put aside comes back, unless its script has closed. */
  private finish(): void {
    this.set({ phase: "idle" });
    const { id } = this.deps.session();
    this.aside = this.aside.filter(({ state }) => state.target?.sessionId === id);
    const earlier = this.aside.pop();
    if (!earlier) return;
    this.place = earlier.place;
    this.set(earlier.state);
    this.deps.reviewLater?.(true);
  }
  private putAside(): void {
    if (this.state.phase === "review") this.aside.push({ state: this.state, place: this.place });
  }
  async format(): Promise<void> {
    if (this.state.phase === "working") return;
    this.deps.clearNotice?.();
    const session = this.deps.session();
    const editor = this.deps.editor();
    let target: DraftTarget, cached: TakeResult | null;
    try {
      const selection = editor?.getSelection() ?? null;
      const caret = editor?.currentParagraphId() ?? null;
      target = this.deps.heldContinuation?.(session, selection, caret) ?? captureDraftTarget(session, selection, caret);
      const waiting = this.state.target;
      if (this.state.phase === "review" && waiting && target.paragraphIds.every((id) => waiting.paragraphIds.includes(id))) {
        if (targetIsCurrent(session, waiting)) return this.showReview();
        // The writer has changed that passage and wants it formatted as it is now.
        this.deps.clearHeld?.(waiting);
      } else this.putAside();
      cached = this.deps.takeHeld?.(session, target) ?? null;
    } catch (error) {
      this.deps.notify(errorMessage(error), !(error instanceof DraftGuidance));
      return;
    }
    const generation = ++this.generation;
    const place = this.place = markPlace(editor);
    // A held Auto-format take needs no model. Anything else checks the formatter first, so a missing one opens setup
    // before any request is sent.
    if (!cached && this.deps.ensureReady) {
      this.set({ phase: "working", target });
      const ready = await this.deps.ensureReady(() => this.resume(session, target, place));
      if (generation !== this.generation) return;
      if (!ready) { this.finish(); return; }
    }
    await this.run(generation, session, target, cached);
  }
  /** Format Draft after AI setup finished: the passage the writer asked for, if it is still there unchanged. */
  private resume(session: DocumentSession, target: DraftTarget, asked: Place): void {
    if (this.state.phase === "working") return;
    if (this.deps.session() !== session || !targetIsCurrent(session, target)) {
      this.deps.notify("The passage changed before formatting started, so it wasn't formatted. Run Format Draft again.", false);
      return;
    }
    this.putAside();
    // Setup had the keyboard until now. The caret is still judged by where it was when the writer asked.
    this.place = { ...markPlace(this.deps.editor()), selection: asked.selection };
    void this.run(++this.generation, session, target, null);
  }
  private async run(generation: number, session: DocumentSession, target: DraftTarget, cached: TakeResult | null): Promise<void> {
    try {
      let take: TakeResult;
      if (cached) {
        take = cached;
      } else {
        const takeId = nextFormatRequestId();
        this.activeId = takeId;
        this.set({ phase: "working", target });
        const request: FormatTextRequest = { takeId, text: target.text, context: this.deps.context(target), extractCommands: false };
        take = await this.deps.invoke<TakeResult>(DICTATION.format, request);
        if (generation !== this.generation) return;
        this.activeId = undefined;
        if (this.deps.session() !== session || !targetIsCurrent(session, target)) throw new Error("The passage changed while formatting, so your draft was left untouched. Run Format Draft again.");
      }
      if (take.needsFormatterSetup) {
        this.finish();
        this.deps.notify("Format Draft needs an AI provider or local formatting model. Your draft was left untouched.", false);
        this.deps.offerFormatterSetup();
        return;
      }
      if (take.error) throw new Error(take.error);
      if (!take.elements.length) throw new Error("The formatter returned no screenplay elements. Your draft was left untouched.");
      const hold = cached && take.autoApplyErrors ? autoApplyHold(take) : null;
      // A first cue that isn't inserted, because the cue above already names the speaker, has nothing to check.
      const lines = linesFor(session, target.from, take.elements), skipped = take.elements.length - lines.length;
      const plain = (messages: readonly string[]) => messages.map((message) => ({ message }));
      const warnings = checkNotes([...plain(target.warnings), ...plain(take.autoApplyErrors ?? ["Review these changes before applying them to the script."]),
        ...plain(hold ? [hold] : []), ...plain(take.warnings),
        ...lines.filter((line) => line.uncertainty).map((line) => ({ message: line.uncertainty, line })),
        ...take.diagnostics.filter((d) => d.severity === "error" && (d.elementIndex === null || d.elementIndex >= skipped))
          .map((d) => ({ message: d.message, ...(d.elementIndex === null ? {} : { line: take.elements[d.elementIndex] }) }))]).map((note) => note.message);
      this.set({ phase: "review", target, take, warnings });
      const moved = movedOn(this.deps.editor(), this.place, target.paragraphIds);
      if (!cached && !warnings.length && !this.deps.alwaysReview()) { if (!this.apply(moved)) this.cancel(); }
      else if (moved && this.deps.reviewLater) this.deps.reviewLater();
      else this.deps.review();
    } catch (error) {
      if (generation !== this.generation) return;
      this.activeId = undefined;
      this.finish();
      this.deps.notify(errorMessage(error), true);
    }
  }
  /** Open the review for a result that is waiting for one. */
  showReview(): void {
    const { phase, target } = this.state;
    if (phase !== "review" || !target) return;
    if (targetIsCurrent(this.deps.session(), target)) return this.deps.review();
    this.cancel();
    this.deps.notify("The passage changed before you reviewed it, so your draft was left untouched. Run Format Draft again.", false);
  }
  /** The caret goes to the end of the formatted passage, unless the writer has moved it elsewhere since asking. */
  apply(moved?: boolean): boolean {
    const { target, take } = this.state;
    if (!target || !take) return false;
    const editor = this.deps.editor(), stay = moved ?? caretLeft(editor, this.place, target.paragraphIds);
    try {
      const { length } = linesFor(this.deps.session(), target.from, take.elements);
      const end = applyDraftFormatting(this.deps.session(), target, take.elements);
      this.deps.clearHeld?.(target);
      if (!stay) {
        editor?.setSelection(end);
        editor?.focus();
      }
      const by = take.formattedBy ? ` (${formattedByText(take.formattedBy).replace(/^Formatted /, "")})` : "";
      const message = `Formatted ${length} screenplay ${length === 1 ? "element" : "elements"}${by}. Undo restores the rough draft.`;
      if (stay && this.deps.announce) this.deps.announce(message, end);
      else this.deps.applied(message);
      // What this passage was formatted into replaces any result still waiting for part of it.
      this.aside = this.aside.filter(({ state }) => !state.target?.paragraphIds.some((id) => target.paragraphIds.includes(id)));
      this.finish();
      return true;
    } catch (error) {
      this.deps.notify(errorMessage(error), true);
      return false;
    }
  }
}
