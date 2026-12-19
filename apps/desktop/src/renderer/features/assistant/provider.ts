// Which provider a background AI feature (casting, sentence completion) uses: the one chosen in Settings.
// Choosing the local model keeps the script on this Mac even when ChatGPT is signed in or a key is saved.
import { DEFAULT_OLLAMA_ENDPOINT, type AiStatus, type ProviderId } from "../../../shared/channels/ai.ts";

/** The provider chosen in Settings when it is ready; otherwise the local model. Never a cloud provider the writer didn't choose. */
export function preferredProvider(status: Pick<AiStatus, "providers" | "active">): ProviderId {
  const chosen = status.active.provider;
  return status.providers.some((p) => p.provider === chosen && p.ready) ? chosen : "ollama";
}

// Short names for sentences; the Settings labels describe the sign-in method.
const NAMES: Record<ProviderId, string> = { ollama: "the local model", chatgpt: "ChatGPT", anthropic: "Claude", google: "Gemini", openai: "OpenAI" };
export const providerName = (provider: ProviderId) => NAMES[provider];

/** The Ollama address as the main process uses it: the setting, or the default when it is empty. */
const ollamaUrl = (endpoint: string | undefined) => endpoint?.trim() || DEFAULT_OLLAMA_ENDPOINT;

/** The host an Ollama address names, without brackets around IPv6, or "" when the address can't be read. */
function ollamaHost(endpoint: string | undefined): string {
  try {
    return new URL(ollamaUrl(endpoint)).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

/** Whether an address is this Mac: localhost, 127.0.0.0/8 or ::1. Any other host, or an unreadable address, is not. */
export function isLoopbackAddress(endpoint: string | undefined): boolean {
  const host = ollamaHost(endpoint);
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Whether script text sent to this provider stays on this Mac: only Ollama at a loopback address. Ollama elsewhere
 * on the network, and every cloud provider, needs the writer's one-time approval first.
 */
export function staysOnMac(provider: ProviderId, ollamaEndpoint: string | undefined): boolean {
  return provider === "ollama" && isLoopbackAddress(ollamaEndpoint);
}

/**
 * Where a request goes, as runAi takes it: the provider, and for Ollama the address the writer approved. The main
 * process refuses the request if Settings names another Ollama address by the time it would be sent.
 */
export function sendTo(provider: ProviderId, ollamaEndpoint: string | undefined): { provider: ProviderId; ollamaEndpoint?: string } {
  return provider === "ollama" ? { provider, ollamaEndpoint: ollamaUrl(ollamaEndpoint) } : { provider };
}

/** What a feature's approval list records: the provider, or Ollama with its host, so another host asks again. */
export function approvalKey(provider: ProviderId, ollamaEndpoint: string | undefined): string {
  return provider === "ollama" ? `ollama@${ollamaHost(ollamaEndpoint) || ollamaUrl(ollamaEndpoint)}` : provider;
}

/** Where the text goes, for the approval question: "Claude", or "Ollama at 192.168.1.20" for Ollama off this Mac. */
export function destinationName(provider: ProviderId, ollamaEndpoint: string | undefined): string {
  if (provider === "ollama" && !isLoopbackAddress(ollamaEndpoint)) return `Ollama at ${ollamaHost(ollamaEndpoint) || ollamaUrl(ollamaEndpoint)}`;
  return providerName(provider);
}
