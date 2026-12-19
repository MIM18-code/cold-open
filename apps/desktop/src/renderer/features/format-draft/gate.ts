import type { FormatterReadiness } from "../../../shared/channels/dictation.ts";
import { errorMessage } from "../../core/errors.ts";

export type FormatterProblem = Extract<FormatterReadiness, { state: "broken" }>;

export interface FormatterGateDeps {
  /** Asks main whether a take can be formatted now. */
  check(): Promise<FormatterReadiness>;
  /** Opens the AI setup sheet. */
  openSetup(purpose?: string): void;
  /** Explains what stopped working and offers its fix. */
  showProblem(problem: FormatterProblem, purpose?: string): void;
  /** Whether a sheet is still open: the setup sheet, the problem, or the Settings section a fix opened. */
  modalOpen(): boolean;
  subscribe(listener: () => void): () => void;
  /** The setup sheet calls `done` when the writer finishes setting up AI. */
  whenSetupDone(owner: object, done: () => void): void;
  cancelSetupWait(owner: object): void;
}

type Waiting = { action: () => void; purpose?: string; setupDone: boolean; stop: () => void };

/**
 * Format Draft and Auto-format ask here before they run. With a ready formatter the answer is yes. Otherwise this
 * opens AI setup (nothing set up) or says what stopped working, and runs the writer's action once the sheets close
 * with the formatter ready. Closing them without fixing it drops the action and shows nothing more.
 */
export class FormatterGate {
  private waiting: Waiting | null = null;
  /** Bumped by every new request and every cancel, so a check that comes back late can tell it no longer counts. */
  private generation = 0;
  private readonly deps: FormatterGateDeps;
  constructor(deps: FormatterGateDeps) { this.deps = deps; }

  /** True when the formatter can run now. False when the writer was sent to fix it; `action` runs later if they do. */
  async ensure(action: () => void, purpose?: string): Promise<boolean> {
    this.cancel();
    const request = this.generation;
    const readiness = await this.check();
    // Cancelled (the document changed) or replaced by a newer request while checking: open nothing, run nothing.
    if (request !== this.generation) return false;
    if (readiness.state === "ready") return true;
    this.wait(action, readiness, purpose);
    return false;
  }

  /** Forget a waiting action, for example when the document closes. */
  cancel(): void {
    this.generation += 1;
    this.waiting?.stop();
    this.waiting = null;
  }

  pending(): boolean { return this.waiting !== null; }

  private async check(): Promise<FormatterReadiness> {
    try {
      const readiness = await this.deps.check();
      if (!readiness?.state) throw new Error("No answer came back.");
      return readiness;
    } catch (error) {
      return { state: "broken", fix: "dictation-settings", message: `Cold Open couldn't check the formatter. ${errorMessage(error)}` };
    }
  }

  private wait(action: () => void, readiness: Exclude<FormatterReadiness, { state: "ready" }>, purpose?: string): void {
    if (readiness.state === "setup") this.deps.openSetup(purpose);
    else this.deps.showProblem(readiness, purpose);
    const entry: Waiting = { action, purpose, setupDone: false, stop: () => undefined };
    this.deps.whenSetupDone(this, () => { entry.setupDone = true; });
    const off = this.deps.subscribe(() => {
      if (this.waiting === entry && !this.deps.modalOpen()) void this.finish(entry);
    });
    entry.stop = () => { off(); this.deps.cancelSetupWait(this); };
    this.waiting = entry;
  }

  private async finish(entry: Waiting): Promise<void> {
    entry.stop();
    this.waiting = null;
    const request = this.generation;
    const readiness = await this.check();
    // Cancelled, or a newer request took over, while this one was checking.
    if (request !== this.generation || this.waiting) return;
    if (readiness.state === "ready") { entry.action(); return; }
    // Closed without finishing setup: that is the writer's answer, so nothing more is said.
    if (!entry.setupDone) return;
    // Setup finished but formatting still can't run, for example AI on this Mac uses a model other than the formatter.
    this.wait(entry.action, readiness.state === "setup"
      ? { state: "broken", fix: "dictation-settings", message: "AI is set up, but formatting still can't run. Check the formatting model in Settings > Dictation." }
      : readiness, entry.purpose);
  }
}
