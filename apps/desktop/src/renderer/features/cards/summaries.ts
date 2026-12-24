// AI summaries for index cards: one scene at a time from a card, or every card without a synopsis from the cards
// header. A summary is written as the scene's synopsis paragraph, one Undo step per scene, through session.edit like
// a synopsis typed on the card. Locked pages, locked scene numbers and numbered scenes don't refuse it: a synopsis
// never prints, so it changes no page, lock or number, and Revision Mode marks it like typed text.
//
// What a summary never does:
// - Replace a synopsis the writer didn't ask to replace. The synopsis is read when the writer clicks (or starts
//   Summarize all), and the summary is written only while the synopsis still reads the same.
// - Land on another scene. It is written after the scene's heading, found by ID, and only while the scene's text is
//   still mostly what was sent (a split or a rewrite of the scene drops it). A co-writer's move, delete or omit that arrives later is
//   repaired (anchor.ts), as an Undo step of its own.
// - Go anywhere the writer didn't approve: text goes to a cloud provider, or to Ollama off this Mac, only after a
//   one-time question, asked once however many cards are waiting. The provider and Ollama address are read again
//   for each scene just before it is sent, so a change in Settings while cards wait asks again. The request carries
//   the approved address, and the main process refuses it if Settings names another one by then.
// All requests, from cards and from Summarize all, share one limit of two at a time.
import type { Transaction, YTextEvent } from "yjs";
import { isOmitted, sceneBlocks, sceneSynopsis, scenesOf, type Scene } from "@screenplay/engine";
import { useSyncExternalStore } from "react";

import { AI_CHANNELS, AI_SETTINGS, type AiErrorCode, type AiStatus, type ProviderId } from "../../../shared/channels/ai.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { AiClientError, runAi, type AiRun } from "../assistant/client.ts";
import { approvalKey, destinationName, preferredProvider, sendTo, staysOnMac } from "../assistant/provider.ts";
import { followHeading, writeSummary, type WrittenSummary } from "./anchor.ts";
import { SUMMARY_SYSTEM, cardTexts, cleanSummary, hasSceneText, sameScene, sceneText } from "./preview.ts";

const CLOUD_SETTING = "cards.summary.cloudApproved";
/** Requests open at once, from cards and Summarize all together. */
const PARALLEL = 2;
/** Written summaries kept in view for a co-writer's late move. */
const WATCHED = 50;
/** Errors that would fail every other scene the same way, so Summarize all stops at the first. */
const FATAL: ReadonlySet<AiErrorCode> = new Set(["not-configured", "unauthorized", "rate-limited", "plan-limit", "unreachable"]);

export interface SummaryState {
  /** Where summaries go, or null while no AI provider is set up. */
  provider: ProviderId | null;
  /** Scenes with a summary on the way: waiting their turn or being written. */
  busy: ReadonlySet<string>;
  /** Of those, the ones whose request is open now. */
  running: ReadonlySet<string>;
  /** Summarize all, while it runs: scenes finished and the number it set out to do. */
  batch: { done: number; total: number } | null;
}

/** written; kept: the synopsis changed; changed: the scene's text changed; gone: the scene was deleted. */
type Outcome = "written" | "kept" | "changed" | "gone";
interface Target { id: ProviderId; chars: number; endpoint: string }
interface Job {
  session: DocumentSession;
  sceneId: string;
  headingId: string;
  /** The synopsis when the writer asked. */
  baseline: string;
  batch: boolean;
  cancelled: boolean;
  run?: AiRun;
}
interface Watch { session: DocumentSession; written: WrittenSummary }

const cancelled = () => new AiClientError("cancelled", "Cancelled.");

class Summaries {
  state: SummaryState = { provider: null, busy: new Set(), running: new Set(), batch: null };
  private listeners = new Set<() => void>();
  private jobs = new Map<string, Job>();
  private open = 0;
  private waiting: { job: Job; resolve: (go: boolean) => void }[] = [];
  private approvals = new Map<string, Promise<boolean>>();
  private statusToken = 0;
  private batchToken = 0;
  private watches: Watch[] = [];
  private unobserve: (() => void) | null = null;
  private arrived = new Set<string>();
  private checkQueued = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: Partial<SummaryState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  private mark(key: "busy" | "running", sceneId: string, on: boolean): void {
    const next = new Set(this.state[key]);
    if (on) next.add(sceneId);
    else next.delete(sceneId);
    this.set({ [key]: next });
  }

  /** Ask the main process which provider is ready. The buttons show only when one is. */
  refresh = (): void => {
    const token = ++this.statusToken;
    void desktop.invoke<AiStatus>(AI_CHANNELS.status).then((status) => {
      if (token !== this.statusToken) return;
      const provider = preferredProvider(status);
      this.set({ provider: status.providers.some((p) => p.provider === provider && p.ready) ? provider : null });
    }, () => {
      if (token === this.statusToken) this.set({ provider: null });
    });
  };

  /** Summarize one scene. `rewrite` replaces the synopsis it has; without it, a scene with a synopsis is left alone. */
  async summarize(sceneId: string, rewrite = false): Promise<void> {
    if (this.jobs.has(sceneId)) return;
    const session = app.session;
    let job: Job | undefined;
    try {
      app.flushPending();
      const scene = this.check(session, sceneId);
      const baseline = sceneSynopsis(session.script(), sceneId);
      if (!rewrite && baseline) return;
      job = this.add(session, scene, baseline, false);
      // Asked before the card waits its turn; process() checks again just before sending.
      if (!(await this.provider()) || job.cancelled || app.session !== session) return;
      const outcome = await this.process(job);
      if (outcome === "kept") {
        app.toast(rewrite ? "The synopsis changed while the summary was being written, so the existing synopsis was kept."
          : "This scene got a synopsis while the summary was being written, so that synopsis was kept.");
      } else if (outcome === "changed") {
        app.toast("The scene changed while its summary was being written, so the summary was dropped. Summarize it again.");
      } else if (outcome === "gone") {
        app.toast("That scene is no longer in the script.", "error");
      }
    } catch (error) {
      if (!(error instanceof AiClientError && error.code === "cancelled") && app.session === session) app.toast(errorMessage(error), "error");
    } finally {
      if (job) this.remove(job);
    }
  }

  /** Summarize every scene without a synopsis, sharing the two-at-a-time limit, until done or cancelled. */
  async summarizeAll(): Promise<void> {
    if (this.state.batch) return;
    const session = app.session;
    const token = ++this.batchToken;
    let jobs: Job[] = [];
    try {
      app.flushPending();
      if (session.readOnly) throw new Error("This script is read-only.");
      const script = session.script();
      const texts = cardTexts(script);
      const targets = scenesOf(script.paragraphs).filter((scene) => texts.get(scene.sceneId)?.summarizable
        && !sceneSynopsis(script, scene.sceneId) && !this.jobs.has(scene.sceneId));
      if (!targets.length) {
        app.toast("Every card with scene text already has a synopsis.");
        return;
      }
      // Ask for provider approval before flipping cards to Waiting or showing batch progress.
      if (!(await this.provider()) || app.session !== session || token !== this.batchToken) return;
      // Re-evaluate after approval in case the writer started an individual summary or typed a synopsis meanwhile.
      const current = session.script();
      const currentTexts = cardTexts(current);
      const readyTargets = scenesOf(current.paragraphs).filter((scene) => currentTexts.get(scene.sceneId)?.summarizable
        && !sceneSynopsis(current, scene.sceneId) && !this.jobs.has(scene.sceneId));
      if (!readyTargets.length) return;
      jobs = readyTargets.map((scene) => this.add(session, scene, "", true));
      this.set({ batch: { done: 0, total: jobs.length } });
      let written = 0, skipped = 0, failed = 0, firstFailure = "", stop: unknown = null;
      await Promise.all(jobs.map(async (job) => {
        try {
          if (job.cancelled || stop) return;
          const outcome = await this.process(job);
          if (outcome === "written") written++;
          else skipped++;
        } catch (error) {
          if (error instanceof AiClientError && error.code === "cancelled") {
            // Cancelled from its card, or the whole batch was; the rest go on unless the batch was.
          } else if (error instanceof AiClientError && (FATAL.has(error.code) || error.setupRequired)) {
            stop ??= error;
            for (const other of jobs) this.cancelJob(other);
          } else {
            failed++;
            firstFailure ||= errorMessage(error);
          }
        } finally {
          this.remove(job);
          if (token === this.batchToken && this.state.batch) this.set({ batch: { ...this.state.batch, done: this.state.batch.done + 1 } });
        }
      }));
      if (token !== this.batchToken || app.session !== session) return;
      const cards = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;
      const kept = skipped ? ` Left ${cards(skipped)} unchanged because the scene or synopsis changed.` : "";
      if (stop) {
        app.toast(`${written ? `Summarized ${cards(written)}, then stopped: ` : ""}${errorMessage(stop)}`, "error");
      } else if (failed) {
        app.toast(`Summarized ${cards(written)}. ${cards(failed)} failed: ${firstFailure}${kept}`, "error");
      } else if (written || skipped) {
        app.toast(`Summarized ${cards(written)}.${kept}`);
      }
    } catch (error) {
      if (app.session === session && token === this.batchToken) app.toast(errorMessage(error), "error");
    } finally {
      for (const job of jobs) this.remove(job);
      if (token === this.batchToken) this.set({ batch: null });
    }
  }

  /** Stop one scene's summary, or Summarize all and every card it queued. */
  cancel(sceneId?: string): void {
    if (sceneId) {
      const job = this.jobs.get(sceneId);
      if (job) this.cancelJob(job);
      return;
    }
    this.batchToken++;
    for (const job of [...this.jobs.values()]) if (job.batch) this.cancelJob(job);
    this.set({ batch: null });
  }

  /** Stop everything: the document changed. */
  cancelAll = (): void => {
    this.cancel();
    for (const job of [...this.jobs.values()]) this.cancelJob(job);
    this.watches = [];
    this.unobserve?.();
    this.unobserve = null;
  };

  private add(session: DocumentSession, scene: Scene, baseline: string, batch: boolean): Job {
    const job: Job = { session, sceneId: scene.sceneId, headingId: scene.headingId, baseline, batch, cancelled: false };
    this.jobs.set(scene.sceneId, job);
    this.mark("busy", scene.sceneId, true);
    return job;
  }

  private remove(job: Job): void {
    if (this.jobs.get(job.sceneId) !== job) return;
    this.jobs.delete(job.sceneId);
    this.mark("busy", job.sceneId, false);
  }

  private cancelJob(job: Job): void {
    job.cancelled = true;
    const at = this.waiting.findIndex((w) => w.job === job);
    if (at >= 0) this.waiting.splice(at, 1)[0]!.resolve(false);
    job.run?.cancel();
    this.remove(job);
  }

  /** One of the two places to send a request, or false when the job was cancelled while it waited. */
  private acquire(job: Job): Promise<boolean> {
    if (this.open < PARALLEL) {
      this.open++;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => this.waiting.push({ job, resolve }));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next.resolve(true);
    else this.open--;
  }

  /** The scene, in a writable script, and not omitted (an omitted scene keeps its text out of the script). */
  private check(session: DocumentSession, sceneId: string): Scene {
    if (session.readOnly) throw new Error("This script is read-only.");
    const script = session.script();
    const scene = scenesOf(script.paragraphs).find((s) => s.sceneId === sceneId);
    if (!scene) throw new Error("That scene is no longer in the script.");
    if (isOmitted(script.paragraphs[scene.start]!)) throw new Error("Restore an omitted scene before summarizing it.");
    return scene;
  }

  /**
   * The ready provider and Ollama address, once the writer has approved where scene text goes; null if they didn't.
   * For a job, nothing is asked once it is cancelled: a no from the card before it stops the batch.
   */
  private async provider(job?: Job): Promise<Target | null> {
    const status = await desktop.invoke<AiStatus>(AI_CHANNELS.status);
    if (job?.cancelled) throw cancelled();
    const provider = preferredProvider(status);
    if (!status.providers.some((p) => p.provider === provider && p.ready)) {
      this.set({ provider: null });
      throw new AiClientError("not-configured", "Set up AI in Settings > AI to summarize scenes.");
    }
    const endpoint = app.setting<string>(AI_SETTINGS.ollamaEndpoint, "");
    const target = { id: provider, chars: provider === status.active.provider ? status.active.contextChars : 36_000, endpoint };
    return (await this.approve(provider, endpoint)) ? target : null;
  }

  /** The one-time question before scene text leaves this Mac. Cards waiting at once share one question per place. */
  private approve(provider: ProviderId, endpoint: string): Promise<boolean> {
    if (staysOnMac(provider, endpoint)) return Promise.resolve(true);
    const key = approvalKey(provider, endpoint);
    if (app.setting<string[]>(CLOUD_SETTING, []).includes(key)) return Promise.resolve(true);
    let pending = this.approvals.get(key);
    if (!pending) {
      const name = destinationName(provider, endpoint);
      pending = (async () => {
        const answer = await messageBox({ type: "question", message: `Summarize scenes with ${name}?`,
          detail: `Each scene's text goes to ${name}. Script notes stay out. You won't be asked again for ${name}.`,
          buttons: [`Use ${name}`, "Cancel"], defaultId: 0, cancelId: 1 });
        if (answer !== 0) return false;
        await app.setSetting(CLOUD_SETTING, [...app.setting<string[]>(CLOUD_SETTING, []), key]);
        return true;
      })().finally(() => this.approvals.delete(key));
      this.approvals.set(key, pending);
    }
    return pending;
  }

  /** The text sent for a scene, found by ID; null when the scene is gone or has no text. */
  private sceneText(session: DocumentSession, sceneId: string, max: number): string | null {
    const paragraphs = session.script().paragraphs;
    const block = sceneBlocks(paragraphs).find((b) => b.sceneId === sceneId);
    if (!block || isOmitted(paragraphs[block.start]!) || !hasSceneText(paragraphs, block.start, block.end)) return null;
    return sceneText(paragraphs, block.start, block.end, max);
  }

  /** Wait for a turn, ask for the scene's summary, and write it unless the synopsis or the scene changed. */
  private async process(job: Job): Promise<Outcome> {
    const { session, sceneId } = job;
    if (!(await this.acquire(job))) throw cancelled();
    try {
      // Where the text goes is read again now: the provider or the Ollama address may have changed while the card
      // waited. A new place asks first; saying no there stops Summarize all.
      const provider = await this.provider(job);
      if (!provider) {
        if (job.batch) this.cancel();
        throw cancelled();
      }
      // Checked again just before the scene's text leaves: the script may have closed or become read-only.
      if (job.cancelled || app.session !== session) throw cancelled();
      app.flushPending();
      this.check(session, sceneId);
      if (sceneSynopsis(session.script(), sceneId) !== job.baseline) return "kept";
      const max = Math.min(20_000, Math.floor(provider.chars / 3));
      const sent = this.sceneText(session, sceneId, max);
      if (sent === null) throw new Error("This scene has no text to summarize yet.");
      this.mark("running", sceneId, true);
      const run = runAi({ tier: "fast", ...sendTo(provider.id, provider.endpoint), system: SUMMARY_SYSTEM, messages: [{ role: "user", content: sent }], maxTokens: 300 });
      job.run = run;
      const summary = cleanSummary(await run.done);
      if (!summary) throw new Error("The AI returned an empty summary. Try again.");
      if (job.cancelled || app.session !== session) throw cancelled();
      app.flushPending();
      if (session.readOnly) throw new Error("This script is read-only.");
      const now = this.sceneText(session, sceneId, max);
      if (now === null) return scenesOf(session.script().paragraphs).some((s) => s.sceneId === sceneId) ? "changed" : "gone";
      if (!sameScene(sent, now)) return "changed";
      const anchor = { headingId: job.headingId, sceneId, baseline: job.baseline };
      session.undo.stopCapturing();
      const result = session.edit(() => writeSummary(session.doc, anchor, summary));
      session.undo.stopCapturing();
      if (result.kind === "gone") return "gone";
      if (result.kind === "changed") return "kept";
      this.watch({ session, written: { ...anchor, text: summary, paragraphId: result.paragraphId } });
      return "written";
    } finally {
      this.mark("running", sceneId, false);
      this.release();
    }
  }

  /** Keep a written summary on its scene while co-writers' changes arrive (anchor.ts). */
  private watch(watch: Watch): void {
    if (watch.session !== app.session) return;
    this.watches = [...this.watches.filter((w) => w.session === watch.session), watch].slice(-WATCHED);
    if (this.unobserve) return;
    const body = watch.session.doc.body;
    const observer = (event: YTextEvent, transaction: Transaction) => {
      if (transaction.local) return;
      for (const op of event.delta) {
        if (typeof op.insert === "string" && op.insert.includes("\n") && typeof op.attributes?.id === "string") this.arrived.add(op.attributes.id);
      }
      if (this.checkQueued) return;
      this.checkQueued = true;
      queueMicrotask(this.follow);
    };
    body.observe(observer);
    this.unobserve = () => body.unobserve(observer);
  }

  private follow = (): void => {
    this.checkQueued = false;
    const arrived = this.arrived;
    this.arrived = new Set();
    for (const watch of [...this.watches]) {
      const { session, written } = watch;
      let keep = false;
      try {
        if (session !== app.session || session.readOnly) continue;
        // The repair is an edit of its own: Revision Mode marks it, and Undo takes it back before the summary.
        const result = followHeading(session.doc, written, arrived, (change) => {
          session.undo.stopCapturing();
          session.edit(change);
          session.undo.stopCapturing();
        });
        if (result.kind === "moved") written.paragraphId = result.paragraphId;
        if (result.kind === "dropped") {
          app.toast(result.summary ? "A co-writer summarized that scene at the same time, so their summary was kept."
            : "A co-writer wrote a synopsis for that scene at the same time, so theirs was kept.");
        }
        keep = result.kind === "ok" || result.kind === "moved";
      } catch {
        keep = false;
      } finally {
        if (!keep) this.watches = this.watches.filter((w) => w !== watch);
      }
    }
    if (!this.watches.length && this.unobserve) {
      this.unobserve();
      this.unobserve = null;
    }
  };
}

export const summaries = new Summaries();

export function useSummaries(): SummaryState {
  return useSyncExternalStore(summaries.subscribe, () => summaries.state);
}
