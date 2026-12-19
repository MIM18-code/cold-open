// Turns the helper's and the model server's failures into messages that say what to do.
import { SETTING_DEFAULTS } from "../../shared/channels/dictation.ts";
import type { DictationConfig } from "./config.ts";

/** The writer's selected AI provider could not format a take. Its message is already plain; none of the local
 * server's advice (start Ollama, set up the local model) applies to it. */
export class CloudFormatError extends Error {}

export function helperMissingMessage(_path?: string): string {
  return "The speech helper is missing. Choose it in Settings > Dictation, or reinstall Cold Open.";
}

export function serverDownMessage(config: Pick<DictationConfig, "formatter">): string {
  return `Could not reach the model server at ${config.formatter.endpoint}. Start Ollama (open the Ollama app, or run "ollama serve" `
    + `in Terminal) and try again, or change the endpoint in Settings > Dictation.`;
}

function isDefaultLocalFormatter(config: Pick<DictationConfig, "formatter">): boolean {
  const { formatter } = config;
  return formatter.provider === SETTING_DEFAULTS.provider
    && formatter.endpoint.replace(/\/+$/, "") === SETTING_DEFAULTS.endpoint
    && formatter.model === SETTING_DEFAULTS.model;
}

export function modelMissingMessage(config: Pick<DictationConfig, "formatter">): string {
  if (isDefaultLocalFormatter(config)) {
    return "The formatting model is not installed yet. Open Settings > Dictation and choose Set up formatting on this Mac… to download it.";
  }
  return `The model server does not have ${config.formatter.model}. Run "ollama pull ${config.formatter.model}" in Terminal, `
    + `or choose another model in Settings > Dictation.`;
}

export function diagnoseTake(error: unknown, config: DictationConfig): { error: string; needsFormatterSetup?: true } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CloudFormatError) return { error: message };
  if (/Speech helper could not start|ENOENT|EACCES/.test(message)) return { error: helperMissingMessage(config.helperPath) };
  if (/weights are not downloaded/i.test(message)) {
    const engine = config.engine === "parakeet" ? "Parakeet" : config.engine;
    return { error: `The ${engine} speech model is not downloaded yet. Download it in the Dictate panel or Settings > Dictation, then try again.` };
  }
  if (/timeout|timed out|aborted/i.test(message) && /model server/i.test(message)) {
    return { error: `The model server at ${config.formatter.endpoint} did not answer in time. The first take after starting Ollama can be slow; try again.` };
  }
  const missingModel = /HTTP 404|model .*not found/i.test(message);
  const unreachable = /ECONNREFUSED|fetch failed/i.test(message);
  if ((missingModel || unreachable) && isDefaultLocalFormatter(config)) {
    return { error: "Set up the local formatting model, then try again.", needsFormatterSetup: true };
  }
  if (missingModel) return { error: modelMissingMessage(config) };
  if (unreachable || /Could not use the local model server/i.test(message)) return { error: serverDownMessage(config) };
  return { error: message };
}

export function explainError(error: unknown, config: DictationConfig): string {
  return diagnoseTake(error, config).error;
}
