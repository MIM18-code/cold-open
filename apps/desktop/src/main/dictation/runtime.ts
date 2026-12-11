// Wires the pipeline to the real speech helper and the formatter: the local model server, or the writer's selected AI
// provider through the app's AI runner (ai-formatter.ts). The service loads this module on
// first use: @screenplay/dictation reads its prompt file when it loads, and a missing file should fail
// dictation, not the whole app.
import { LocalFormatter, SpeechHelper } from "@screenplay/dictation";
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";

import type {
  CheckResult, FormattedBy, FormatTextRequest, HelperStatus, PrepareResult, ProcessAudioRequest, ServerStatus, TakeResult,
} from "../../shared/channels/dictation.ts";
import { chooseFormatter, type FormatRunner } from "./ai-formatter.ts";
import { type DictationConfig, type HelperLookup, helperPathProblem, readConfig, trustedHelper } from "./config.ts";
import { explainError, helperMissingMessage, modelMissingMessage } from "./errors.ts";
import { DictationPipeline, type Progress } from "./pipeline.ts";

export interface RuntimeOptions {
  /** Current settings, read on every request so a change applies to the next take. */
  settings(): Record<string, unknown>;
  lookup: HelperLookup;
  /** The app's AI runner, for formatting with the writer's selected provider. Without it, formatting stays local. */
  ai?: () => FormatRunner | undefined;
}

export function checkHelper(path: string): Promise<HelperStatus> {
  return new Promise((resolve) => {
    if (!existsSync(path)) return resolve({ ok: false, path, message: helperMissingMessage(path) });
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return resolve({ ok: false, path, message: `The speech helper at ${path} is not executable. Run "chmod +x" on it, or build it again.` });
    }
    execFile(path, ["engines"], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) return resolve({ ok: false, path, message: `The speech helper at ${path} did not run: ${error.message}` });
      try {
        const engines: string[] = JSON.parse(stdout.trim().split("\n").pop() ?? "{}").engines ?? [];
        resolve({ ok: true, path, message: `Speech helper found. Engines: ${engines.join(", ") || "none listed"}.` });
      } catch {
        resolve({ ok: true, path, message: "Speech helper found." });
      }
    });
  });
}

export async function checkServer(config: DictationConfig): Promise<ServerStatus> {
  try {
    const models = await new LocalFormatter({ ...config.formatter, timeoutSeconds: 5 }).models();
    if (!models.includes(config.formatter.model)) return { ok: false, models, message: modelMissingMessage(config) };
    return { ok: true, models, message: `Model server answered. ${config.formatter.model} is installed.` };
  } catch (error) {
    return { ok: false, models: [], message: explainError(error, config) };
  }
}

const WARM_FRESH_MS = 15 * 60_000;

export class DictationRuntime {
  private helper?: SpeechHelper;
  private helperPath = "";
  /** Helpers replaced by another, still exiting: quitting waits for them too. */
  private readonly closing = new Set<Promise<void>>();
  private readonly warming = new Map<string, Promise<boolean>>();
  private readonly warmedAt = new Map<string, number>();
  private readonly warmAbort = new AbortController();
  private activeFormats = 0;
  private readonly pipeline: DictationPipeline;
  private readonly options: RuntimeOptions;

  constructor(options: RuntimeOptions) {
    this.options = options;
    this.pipeline = new DictationPipeline({
      speech: (config) => this.speech(config),
      // The setting is read again before each cloud send: switching to this Mac only stops a take already under way.
      formatter: (config) => chooseFormatter(config, this.options.ai?.(), () => this.config().formatWith !== "local"),
    });
  }

  config(): DictationConfig {
    return readConfig(this.options.settings(), this.options.lookup);
  }

  /** Why the chosen helper must not run (it is no longer an executable file), or null. */
  private refusal(config: DictationConfig): string | null {
    return config.helperGranted ? helperPathProblem(config.helperPath) : null;
  }

  private speech(config: DictationConfig) {
    const refused = this.refusal(config);
    if (refused) throw new Error(refused);
    if (!existsSync(config.helperPath)) throw new Error(helperMissingMessage(config.helperPath));
    if (!this.helper || this.helperPath !== config.helperPath) {
      const closing = this.helper?.close();
      if (closing) {
        this.closing.add(closing);
        void closing.finally(() => this.closing.delete(closing));
      }
      this.helper = new SpeechHelper(config.helperPath);
      this.helperPath = config.helperPath;
    }
    return this.helper.engine(config.engine, config.whisperModel ? { "whisper-model": config.whisperModel } : {});
  }

  private warmKey(config: DictationConfig): string {
    return [config.formatter.provider, config.formatter.endpoint, config.formatter.model, config.formatter.ollamaDisableThinking ? "1" : "0"].join("|");
  }

  private markWarmed(config: DictationConfig, take: TakeResult): void {
    if (!take.error && take.formattedBy?.where === "local" && config.formatter.provider === "ollama") {
      this.warmedAt.set(this.warmKey(config), Date.now());
    }
  }

  private warmLocalModel(config: DictationConfig, force = false): Promise<boolean> {
    if (config.formatter.provider !== "ollama" || this.warmAbort.signal.aborted) return Promise.resolve(false);
    const key = this.warmKey(config);
    const inflight = this.warming.get(key);
    if (inflight) return inflight;
    if (!force) {
      if (this.activeFormats > 0) return Promise.resolve(false);
      const last = this.warmedAt.get(key);
      if (last !== undefined && Date.now() - last < WARM_FRESH_MS) return Promise.resolve(false);
    }
    const task = new LocalFormatter(config.formatter).warm(this.warmAbort.signal).then((warmed) => {
      if (warmed) this.warmedAt.set(key, Date.now());
      return warmed;
    }).finally(() => {
      if (this.warming.get(key) === task) this.warming.delete(key);
    });
    this.warming.set(key, task);
    return task;
  }

  async processAudio(request: ProcessAudioRequest, progress: Progress): Promise<TakeResult> {
    const config = await trustedHelper(this.config());
    this.activeFormats++;
    try {
      const take = await this.pipeline.processAudio(request, config, progress);
      this.markWarmed(config, take);
      return take;
    } finally {
      this.activeFormats--;
    }
  }

  async processText(request: FormatTextRequest, progress: Progress, signal?: AbortSignal): Promise<TakeResult> {
    const config = this.config();
    this.activeFormats++;
    try {
      const take = await this.pipeline.processText(request, config, progress, signal);
      this.markWarmed(config, take);
      return take;
    } finally {
      this.activeFormats--;
    }
  }

  /** Warm the local Ollama model only when local formatting is the active path. Never hits Ollama when a cloud provider is active. */
  async warmLocal(options: { force?: boolean } = {}): Promise<boolean> {
    const config = this.config();
    const formatter = await chooseFormatter(config, this.options.ai?.());
    if (formatter.formattedBy.where !== "local") return false;
    return this.warmLocalModel(config, options.force === true);
  }

  /** Load the speech model and ask Ollama to load the formatting model in parallel so the first take is not slow. */
  async prepare(): Promise<PrepareResult> {
    const config = await trustedHelper(this.config());
    let speechTask: Promise<number>;
    try {
      speechTask = this.pipeline.prepare(config);
    } catch (error) {
      throw new Error(explainError(error, config));
    }
    const formatterTask = (async (): Promise<{ formattedBy?: FormattedBy; modelWarning?: string }> => {
      let formattedBy: FormattedBy | undefined;
      try {
        // Only the local model needs loading; a take formatted by the writer's AI provider never waits on it.
        const formatter = await chooseFormatter(config, this.options.ai?.());
        formattedBy = formatter.formattedBy;
        if (formatter.formattedBy.where === "local") await this.warmLocalModel(config, true);
        return { formattedBy };
      } catch (error) {
        return { formattedBy, modelWarning: explainError(error, config) };
      }
    })();
    let speechMs: number;
    try {
      speechMs = await speechTask;
    } catch (error) {
      void formatterTask.catch(() => undefined);
      throw new Error(explainError(error, config));
    }
    const { formattedBy, modelWarning } = await formatterTask;
    const result: PrepareResult = { engine: config.engine, speechMs };
    if (formattedBy) result.formattedBy = formattedBy;
    if (modelWarning) result.modelWarning = modelWarning;
    return result;
  }

  /** Which model the next take would be formatted with, for Settings. */
  async formatter(): Promise<FormattedBy> {
    return (await chooseFormatter(this.config(), this.options.ai?.())).formattedBy;
  }

  async check(): Promise<CheckResult> {
    const config = this.config();
    let refused: string | null = null, run = config;
    try { run = await trustedHelper(config); } catch (error) { refused = (error as Error).message; }
    const [helper, server] = await Promise.all([
      refused ? { ok: false, path: config.helperPath, message: refused } : checkHelper(run.helperPath),
      checkServer(config),
    ]);
    return { helper, server };
  }

  status(): { helperPath: string; exists: boolean } {
    const { helperPath } = this.config();
    return { helperPath, exists: existsSync(helperPath) };
  }

  /** Settles once the speech helper, and any it replaced, has exited or been killed. */
  async close(): Promise<void> {
    this.warmAbort.abort();
    await Promise.all([this.helper?.close(), ...this.closing]);
  }
}
