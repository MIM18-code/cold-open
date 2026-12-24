// Whether a take can be formatted right now, checked before Format Draft runs or Auto-format turns on. "setup" means
// nothing was ever set up, so the AI setup sheet is the answer. "broken" means something was set up and stopped
// working; the message names the cause and the fix names where to repair it.
import { CLOUD_FORMATTER_NAMES, SETTING_DEFAULTS, type FormatterReadiness } from "../../shared/channels/dictation.ts";
import type { ProviderId } from "../../shared/channels/ai.ts";
import { modelMissingMessage, serverDownMessage } from "./errors.ts";
import type { DictationConfig } from "./config.ts";

export interface FormatterFacts {
  /** Format with, and the local formatter's settings (Settings > Dictation & Voices). */
  config: Pick<DictationConfig, "formatWith" | "formatter">;
  /** The provider chosen in Settings > AI, and its status when it is a cloud provider. */
  aiProvider: ProviderId;
  cloud?: { ready: boolean; note?: string };
  /** The local model server answered, and the models it has. `ok` when the formatting model is among them. */
  server: { ok: boolean; reachable: boolean; models: string[] };
  /** Ollama is on this Mac but may not be running, or Cold Open set it up before. */
  ollamaKnown: boolean;
}

export const SETUP_MESSAGE = "Choose a formatting provider in Tools > Set Up AI…";

const trim = (endpoint: string) => endpoint.replace(/\/+$/, "");

export function classifyFormatter(facts: FormatterFacts): FormatterReadiness {
  const { config, aiProvider, cloud, server } = facts;
  const { formatWith, formatter: local } = config;
  const cloudChosen = aiProvider !== "ollama";
  // Same order as chooseFormatter: a ready cloud provider first, then the model on this Mac.
  if (formatWith === "selected" && cloudChosen && cloud?.ready) return { state: "ready" };
  if (server.ok) return { state: "ready" };
  const name = cloudChosen ? CLOUD_FORMATTER_NAMES[aiProvider] : "";
  if (formatWith === "selected" && cloudChosen) {
    const reason = cloud?.note || (aiProvider === "chatgpt" ? "ChatGPT is signed out." : `The ${name} API key is missing.`);
    const settings = reason.includes(name) ? "Settings > AI" : `${name} in Settings > AI`;
    return { state: "broken", fix: "ai-settings",
      message: `${reason} Check ${settings} or set up local formatting.` };
  }
  if (formatWith === "local" && cloudChosen && cloud?.ready) {
    return { state: "broken", fix: "dictation-settings",
      message: `Formatting is set to use only a model on this Mac, and none is ready. To format with ${name}, choose My selected AI model under Format with in Settings > AI.` };
  }
  const ownOllama = local.provider === "ollama" && trim(local.endpoint) === SETTING_DEFAULTS.endpoint;
  const defaultModel = local.model === SETTING_DEFAULTS.model;
  if (!server.reachable) {
    if (!ownOllama) return { state: "broken", fix: "dictation-settings", message: serverDownMessage(config) };
    if (!facts.ollamaKnown && defaultModel) return { state: "setup", message: SETUP_MESSAGE };
    return { state: "broken", fix: "ai-setup",
      message: "Ollama isn't running, so the formatting model on this Mac can't start. Open the Ollama app, or choose Set up AI… and Cold Open will start it." };
  }
  if (ownOllama && local.model.startsWith("inklot-format:")) {
    return { state: "broken", fix: "formatting-models",
      message: "The formatting model version you chose is no longer on this Mac. Choose or download one in Settings > AI." };
  }
  if (!defaultModel || !ownOllama) return { state: "broken", fix: "dictation-settings", message: modelMissingMessage(config) };
  // Ollama is running but empty: the setup sheet downloads the formatting model.
  if (!server.models.length) return { state: "setup", message: SETUP_MESSAGE };
  return { state: "broken", fix: "formatting-models",
    message: `The formatting model (${local.model}) isn't on this Mac. Download it in Settings > AI, or use ChatGPT or an API key instead.` };
}
