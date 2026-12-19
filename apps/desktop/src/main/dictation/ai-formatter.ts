// Formatting through the AI provider the writer selected in Settings > AI (ChatGPT sign-in or an API key), sent by the
// app's own AI runner. Same prompt, schema, parsing and repair retry as the local formatter (proposeTake); the checks
// after it (formatTake, shortcutErrors) are the pipeline's and do not change with the model.
import { type ChatMessage, type Formatter, LocalFormatter, type Proposal, proposeTake } from "@screenplay/dictation";

import type { AiErrorCode, AiEvent, AiRequest, AiStarted, AiStatus, ProviderId } from "../../shared/channels/ai.ts";
import { CLOUD_FORMATTER_NAMES, type FormattedBy } from "../../shared/channels/dictation.ts";
import type { DictationConfig } from "./config.ts";
import { CloudFormatError } from "./errors.ts";

/** The parts of AiRunner the formatter uses, so tests can stand in for it. */
export interface FormatRunner {
  provider(): ProviderId;
  status(): Promise<AiStatus>;
  start(owner: string, request: AiRequest, emit: (event: AiEvent) => void, allow?: () => boolean): Promise<AiStarted>;
  cancel(owner: string, id: string): void;
}

export type LabelledFormatter = Formatter & { readonly formattedBy: FormattedBy };

/** The runner's requests are grouped by owner; window owners are numeric, so this never cancels theirs. */
export const FORMAT_OWNER = "dictation-formatter";
/** Per request; a take can make two (the repair retry). The local formatter allows 180 s on slower hardware. */
export const CLOUD_TIMEOUT_MS = 120_000;
/** The runner's ceiling. The answer repeats every spoken word plus a source quote for each line. */
const MAX_OUTPUT_TOKENS = 16_000;

let counter = 0;

const codeOf = (error: unknown): AiErrorCode | undefined =>
  error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code as AiErrorCode : undefined;

/** Where to repair a rejected key or an expired sign-in, so the take's error says what to do next. */
function fixFor(provider: Exclude<ProviderId, "ollama">, code: AiErrorCode | undefined): string {
  if (code !== "unauthorized" && code !== "not-configured") return "";
  return provider === "chatgpt" ? " Sign in to ChatGPT again in Settings > AI." : " Check or replace the API key in Settings > AI.";
}

export class AiFormatter implements LabelledFormatter {
  formattedBy: FormattedBy & { where: "cloud" };
  private readonly runner: FormatRunner;
  private readonly timeoutMs: number;
  private readonly allowed: () => boolean;

  /** `allowed` reads the current Format with setting; it is checked before every send, including the repair retry. */
  constructor(runner: FormatRunner, provider: Exclude<ProviderId, "ollama">, timeoutMs = CLOUD_TIMEOUT_MS, allowed: () => boolean = () => true) {
    this.runner = runner;
    this.timeoutMs = timeoutMs;
    this.allowed = allowed;
    this.formattedBy = { where: "cloud", provider, name: CLOUD_FORMATTER_NAMES[provider] };
  }

  format(transcript: string, context: Record<string, unknown>, signal?: AbortSignal): Promise<Proposal> {
    const { name } = this.formattedBy;
    return proposeTake((messages, s) => this.complete(messages, s), transcript, context, signal,
      () => new CloudFormatError(`${name}'s draft didn't match your original text. Cold Open kept your words.`));
  }

  private complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const { provider, name } = this.formattedBy;
    const localOnly = () => new CloudFormatError(`Formatting is now set to only a model on this Mac, so this text was not sent to ${name}. Format it again.`);
    if (!this.allowed()) throw localOnly();
    const [system, ...rest] = messages;
    const id = `format-${Date.now().toString(36)}-${++counter}`;
    const request: AiRequest = {
      // ChatGPT has no enforced JSON mode, and its json flag rejects a fenced answer before parseProposal can strip the
      // fence or the repair retry can run. The keyed providers' JSON modes are real.
      id, provider, tier: "fast", system: system!.content, json: provider !== "chatgpt", maxTokens: MAX_OUTPUT_TOKENS,
      messages: rest.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
    };
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settle();
      };
      const stop = () => this.runner.cancel(FORMAT_OWNER, id);
      const onAbort = () => { stop(); finish(() => reject(signal!.reason)); };
      const timer = setTimeout(() => {
        stop();
        finish(() => reject(new CloudFormatError(`${name} did not answer in time. Try again.`)));
      }, this.timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      // start() registers the request before its first await, so a cancel from here on reaches it.
      this.runner.start(FORMAT_OWNER, request, (event) => {
        if (event.id !== id || event.type === "delta") return;
        if (event.type === "done") {
          if (event.model) this.formattedBy = { ...this.formattedBy, model: event.model };
          finish(() => resolve(event.text));
        } else if (event.code === "cancelled") {
          // Not this take's cancel (that settles above): the account signed out or switched while it ran.
          finish(() => reject(new CloudFormatError(`${name} stopped before it finished, for example because the account signed out. Try again.`)));
        } else {
          finish(() => reject(new CloudFormatError(`${name} couldn't format this text. ${event.message}${fixFor(provider, event.code)}`)));
        }
      // The runner asks `allowed` again after it has unlocked the key and picked the model, right before it sends.
      }, () => this.allowed()).then(
        (started) => { this.formattedBy = { ...this.formattedBy, model: started.model }; },
        (error: unknown) => finish(() => reject(this.allowed()
          ? new CloudFormatError(`${name} couldn't format this text. ${error instanceof Error ? error.message : String(error)}${fixFor(provider, codeOf(error))}`)
          : localOnly())),
      );
    });
  }
}

/** The local formatter, labelled for the take it formats. */
export function localFormatter(config: DictationConfig): LabelledFormatter {
  return Object.assign(new LocalFormatter(config.formatter), { formattedBy: { where: "local", model: config.formatter.model } as FormattedBy });
}

/**
 * The formatter for the next take. The writer's selected AI provider when the setting allows it and the provider is
 * ready (signed in to ChatGPT with plan usage on, or a key set); otherwise the local formatter, exactly as before.
 * A provider that fails during a take is that take's error: there is no fallback once a provider has been chosen.
 */
export async function chooseFormatter(
  config: DictationConfig, runner?: FormatRunner, allowed: () => boolean = () => true,
): Promise<LabelledFormatter> {
  if (config.formatWith !== "local" && runner) {
    const provider = runner.provider();
    if (provider !== "ollama") {
      const status = await runner.status();
      if (status.providers.find((p) => p.provider === provider)?.ready) return new AiFormatter(runner, provider, CLOUD_TIMEOUT_MS, allowed);
    }
  }
  return localFormatter(config);
}
