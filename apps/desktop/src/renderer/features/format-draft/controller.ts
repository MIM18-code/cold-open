import { autoApplyHold, DICTATION, formattedByText, type FormatTextRequest, type TakeContext, type TakeResult } from "../../../shared/channels/dictation.ts";
import type { DesktopBridge } from "../../../shared/api.ts";
import type { EditorBridge, Selection } from "../../core/editor-bridge.ts";
import { errorMessage } from "../../core/errors.ts";
import type { DocumentSession } from "../../core/session.ts";
import { applyDraftFormatting, captureDraftTarget, linesFor, targetIsCurrent, type DraftTarget } from "./target.ts";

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
  offerFormatterSetup(): void;
  /** Resolves true when a formatter can run now. Otherwise the writer is sent to set one up, and `resume` runs if they do. */
  ensureReady?(resume: () => void): Promise<boolean>;
  cancelReady?(): void;
  notify(message: string, error?: boolean): void;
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
    this.set({ phase: "idle" });
  }
  async format(): Promise<void> {
    if (this.state.phase !== "idle") return;
    const generation = ++this.generation;
    const session = this.deps.session();
    const editor = this.deps.editor();
    let target: DraftTarget, cached: TakeResult | null;
    try {
      const selection = editor?.getSelection() ?? null;
      const caret = editor?.currentParagraphId() ?? null;
      target = this.deps.heldContinuation?.(session, selection, caret) ?? captureDraftTarget(session, selection, caret);
      cached = this.deps.takeHeld?.(session, target) ?? null;
    } catch (error) {
      this.deps.notify(errorMessage(error), true);
      return;
    }
    // A held Auto-format take needs no model. Anything else checks the formatter first, so a missing one opens setup
    // before any request is sent.
    if (!cached && this.deps.ensureReady) {
      this.set({ phase: "working", target });
      const ready = await this.deps.ensureReady(() => this.resume(session, target));
      if (generation !== this.generation) return;
      if (!ready) { this.set({ phase: "idle" }); return; }
    }
    await this.run(generation, session, target, cached);
  }
  /** Format Draft after AI setup finished: the passage the writer asked for, if it is still there unchanged. */
  private resume(session: DocumentSession, target: DraftTarget): void {
    if (this.state.phase !== "idle") return;
    if (this.deps.session() !== session || !targetIsCurrent(session, target)) {
      this.deps.notify("The passage changed before formatting started, so it wasn't formatted. Run Format Draft again.", false);
      return;
    }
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
        this.set({ phase: "idle" });
        this.deps.notify("Format Draft needs an AI provider or local formatting model. Your draft was left untouched.", false);
        this.deps.offerFormatterSetup();
        return;
      }
      if (take.error) throw new Error(take.error);
      if (!take.elements.length) throw new Error("The formatter returned no screenplay elements. Your draft was left untouched.");
      const hold = cached && take.autoApplyErrors ? autoApplyHold(take) : null;
      // A first cue that isn't inserted, because the cue above already names the speaker, has nothing to check.
      const lines = linesFor(session, target.from, take.elements), skipped = take.elements.length - lines.length;
      const warnings = [...new Set([...target.warnings, ...(take.autoApplyErrors ?? ["Review these changes before applying them to the script."]),
        ...(hold ? [hold] : []),
        ...take.warnings, ...lines.filter((e) => e.uncertainty).map((e) => e.uncertainty),
        ...take.diagnostics.filter((d) => d.severity === "error" && (d.elementIndex === null || d.elementIndex >= skipped)).map((d) => d.message)])];
      this.set({ phase: "review", target, take, warnings });
      if (cached || warnings.length || this.deps.alwaysReview()) this.deps.review();
      else this.apply();
    } catch (error) {
      if (generation !== this.generation) return;
      this.activeId = undefined;
      this.set({ phase: "idle" });
      this.deps.notify(errorMessage(error), true);
    }
  }
  apply(): boolean {
    const { target, take } = this.state;
    if (!target || !take) return false;
    try {
      const { length } = linesFor(this.deps.session(), target.from, take.elements);
      const caret = applyDraftFormatting(this.deps.session(), target, take.elements);
      this.deps.clearHeld?.(target);
      this.deps.editor()?.setSelection(caret);
      this.deps.editor()?.focus();
      this.set({ phase: "idle" });
      const by = take.formattedBy ? ` (${formattedByText(take.formattedBy).replace(/^Formatted /, "")})` : "";
      this.deps.notify(`Formatted ${length} screenplay ${length === 1 ? "element" : "elements"}${by}. Undo restores the rough draft.`);
      return true;
    } catch (error) {
      this.deps.notify(errorMessage(error), true);
      return false;
    }
  }
}
