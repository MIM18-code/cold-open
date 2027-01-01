// The HTTP providers: Ollama, Anthropic, Google and OpenAI. Plain fetch, no SDKs. Each provider has a request
// builder and a parser for one streamed event, both pure so tests can run them against canned responses.
import { randomUUID } from "node:crypto";
import { DEFAULT_MODELS, type AiErrorCode, type AiMessage, type AiTier, type AiTool, type AiTurn, type KeyedProvider, type ProviderId } from "../../shared/channels/ai.ts";
import { type SseEvent, StreamLimitError, readLines, readSse } from "./stream.ts";
import { readCalls, record, readResponseTurn, responseInput, responseTools, toolParseError } from "./tool-calls.ts";
import { boundedJson } from "./chatgpt-http.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type HttpProvider = Exclude<ProviderId, "chatgpt">;

export class AiError extends Error {
  readonly code: AiErrorCode;
  /** The HTTP status when the provider answered with an error, so a refused model can be told from a dropped line. */
  readonly status?: number;
  constructor(code: AiErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export { DEFAULT_MODELS };

/** Each tier's model line, by the ID shapes in the live lists. Google renamed Flash to Hydrogen at version 4. */
export const MODEL_LINES: Record<KeyedProvider, Record<AiTier, RegExp>> = {
  // An optional 8-digit snapshot date; the minor stops at three digits so a date is never read as one.
  anthropic: { fast: /^claude-haiku-(\d{1,3})(?:-(\d{1,3}))?(?:-(\d{8}))?$/, smart: /^claude-sonnet-(\d{1,3})(?:-(\d{1,3}))?(?:-(\d{8}))?$/ },
  google: { fast: /^gemini-(\d+)(?:\.(\d+))?-(?:flash|hydrogen)$/, smart: /^gemini-(\d+)(?:\.(\d+))?-(?:flash|hydrogen)$/ },
  openai: { fast: /^gpt-(\d+)(?:\.(\d+))?-luna$/, smart: /^gpt-(\d+)(?:\.(\d+))?-sol$/ },
};

/**
 * Reasoning effort for fast-tier OpenAI/ChatGPT requests (e.g. dictation formatting).
 * Never sets `service_tier` (no priority/fast-mode surcharge): this only trims internal reasoning tokens,
 * which reduces both latency and token usage on standard subscriptions and API keys.
 */
export function fastReasoningEffort(model: string): "none" | "low" | undefined {
  if (MODEL_LINES.openai.fast.test(model)) return "none";
  if (/^(?:gpt-[5-9]|o\d)/i.test(model)) return "low";
  return undefined;
}

/** Sort key: major, minor, then an undated ID over a dated one, then the later date. */
function modelVersion(match: readonly (string | undefined)[]): number[] {
  const date = match[3];
  return [Number(match[1]), Number(match[2] ?? 0), date ? 0 : 1, Number(date ?? 0)];
}

/** The newest model in the tier's line among the listed IDs and the built-in, so never older than the built-in. */
export function newestModel(provider: KeyedProvider, tier: AiTier, listed: readonly string[]): string {
  const line = MODEL_LINES[provider][tier];
  let best = DEFAULT_MODELS[provider][tier];
  let bestVersion = modelVersion(best.match(line) ?? ["", "0"]);
  for (const id of listed) {
    const match = id.match(line);
    if (!match) continue;
    const version = modelVersion(match);
    const index = version.findIndex((part, i) => part !== bestVersion[i]);
    if (index >= 0 && version[index]! > bestVersion[index]!) {
      best = id;
      bestVersion = version;
    }
  }
  return best;
}

/** Ollama models worth using for proofreading and questions, best first. */
const OLLAMA_PREFERENCE = [/^qwen3\.5/, /^gemma4/, /^qwen3/, /^gemma3/, /^llama3\.[123]/, /^phi4/, /^mistral/];

export interface InstalledModel {
  name: string;
  size?: number;
}

/** The best small model Ollama has installed: the preferred families in order, else the largest under 8 GB. */
export function pickOllamaModel(installed: readonly InstalledModel[]): string | null {
  const usable = installed.filter((m) => !/embed|rerank/i.test(m.name));
  for (const pattern of OLLAMA_PREFERENCE) {
    const match = usable.filter((m) => pattern.test(m.name)).sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
    if (match) return match.name;
  }
  const small = usable.filter((m) => (m.size ?? 0) <= 8e9).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
  return (small ?? usable.sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0])?.name ?? null;
}

export interface ChatRequest {
  model: string;
  tier: AiTier;
  system: string;
  messages: AiMessage[];
  maxTokens: number;
  json: boolean;
  tools?: AiTool[];
}

export interface ProviderConfig {
  ollamaEndpoint: string;
  apiKey?: string;
  /** Set after a local model reports it can't think, for the retry. */
  noThinking?: boolean;
  /** Set after an OpenAI model rejects fast-tier `reasoning.effort`, for the retry. */
  noReasoning?: boolean;
}

export interface BuiltRequest {
  url: string;
  init: { method: string; headers: Record<string, string>; body?: string };
}

const JSON_HEADERS = { "content-type": "application/json" };
const OLLAMA_THINKING_TOKENS = 6000;

export function buildRequest(provider: HttpProvider, request: ChatRequest, config: ProviderConfig): BuiltRequest {
  if (request.tools?.length) return buildToolRequest(provider, request, config);
  const key = config.apiKey ?? "";
  switch (provider) {
    case "ollama":
      return {
        url: `${config.ollamaEndpoint.replace(/\/+$/, "")}/api/chat`,
        init: {
          method: "POST", headers: JSON_HEADERS,
          body: JSON.stringify({
            model: request.model,
            messages: [{ role: "system", content: request.system }, ...request.messages],
            stream: true,
            // Thinking models spend minutes reasoning before the first word; proofreading and answers don't need it.
            think: false,
            ...(request.json ? { format: "json" } : {}),
            // Ollama's default window is 4096 tokens, which cuts a script off silently.
            options: { temperature: 0.2, num_predict: request.maxTokens, num_ctx: 16384 },
            keep_alive: "30m",
          }),
        },
      };
    case "anthropic":
      return {
        url: "https://api.anthropic.com/v1/messages",
        init: {
          method: "POST", headers: { ...JSON_HEADERS, "x-api-key": key, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: request.model, max_tokens: request.maxTokens, system: request.system, messages: request.messages, stream: true }),
        },
      };
    case "google":
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`,
        init: {
          method: "POST", headers: { ...JSON_HEADERS, "x-goog-api-key": key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: request.system }] },
            contents: request.messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
            generationConfig: {
              maxOutputTokens: request.maxTokens, temperature: 0.2,
              // Always explicit: Flash/Hydrogen models reject "minimal", and fast tasks like formatting do not need "high".
              thinkingConfig: { thinkingLevel: request.tier === "fast" ? "low" : "high" },
              ...(request.json ? { responseMimeType: "application/json" } : {}),
            },
          }),
        },
      };
    case "openai": {
      const effort = request.tier === "fast" && !config.noReasoning ? fastReasoningEffort(request.model) : undefined;
      // OpenAI's Responses API requires the word "json" inside `input` (not only `instructions`) for json_object mode.
      const input = request.json && !request.messages.some((m) => /\bjson\b/i.test(m.content))
        ? [{ role: "developer", content: "Return one valid JSON object." }, ...request.messages]
        : request.messages;
      return {
        url: "https://api.openai.com/v1/responses",
        init: {
          method: "POST", headers: { ...JSON_HEADERS, authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model: request.model, instructions: request.system, input, stream: true, store: false,
            max_output_tokens: request.maxTokens,
            ...(effort ? { reasoning: { effort } } : {}),
            ...(request.json ? { text: { format: { type: "json_object" } } } : {}),
          }),
        },
      };
    }
  }
}

function grouped(messages: AiMessage[], convert: (message: AiMessage) => { role: string; content: Record<string, unknown>[] }) {
  const output: { role: string; content: Record<string, unknown>[] }[] = [];
  for (const message of messages) {
    const next = convert(message);
    const last = output.at(-1);
    if (last?.role === next.role) last.content.push(...next.content);
    else output.push(next);
  }
  return output;
}

function buildToolRequest(provider: HttpProvider, chat: ChatRequest, config: ProviderConfig): BuiltRequest {
  const tools = chat.tools!;
  const key = config.apiKey ?? "";
  const calls = new Map(chat.messages.flatMap((message) => message.toolCalls ?? []).map((call) => [call.id, call]));
  const post = (url: string, headers: Record<string, string>, body: unknown): BuiltRequest => ({
    url, init: { method: "POST", headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) },
  });
  switch (provider) {
    // Tool turns think: in tests on a 77-scene feature, qwen3.5 without it claimed reviews it never did, and with it
    // reported what it read and judged continuity correctly. Thinking tokens count against num_predict.
    case "ollama": return post(`${config.ollamaEndpoint.replace(/\/+$/, "")}/api/chat`, {}, {
      model: chat.model, stream: false, think: !config.noThinking, keep_alive: "30m",
      options: { temperature: 0.2, num_predict: chat.maxTokens + (config.noThinking ? 0 : OLLAMA_THINKING_TOKENS), num_ctx: 16384 },
      tools: tools.map((tool) => ({ type: "function", function: tool })),
      messages: [{ role: "system", content: chat.system }, ...chat.messages.map((message) => ({
        role: message.role, content: message.content,
        ...(message.role === "tool" ? { tool_name: message.name } : {}),
        ...(message.toolCalls?.length ? { tool_calls: message.toolCalls.map((call, index) => ({
          type: "function", function: { index, name: call.name, arguments: call.arguments },
        })) } : {}),
      }))],
    });
    case "anthropic": return post("https://api.anthropic.com/v1/messages", { "x-api-key": key, "anthropic-version": "2023-06-01" }, {
      model: chat.model, max_tokens: chat.maxTokens, system: chat.system, stream: false,
      tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
      messages: grouped(chat.messages, (message) => ({ role: message.role === "tool" ? "user" : message.role,
        content: message.role === "tool" ? [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }]
          : [...(message.content ? [{ type: "text", text: message.content }] : []), ...(message.toolCalls ?? []).map((call) => ({
            type: "tool_use", id: call.id, name: call.name, input: call.arguments,
          }))],
      })),
    });
    case "google": return post(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chat.model)}:generateContent`, { "x-goog-api-key": key }, {
      systemInstruction: { parts: [{ text: chat.system }] },
      tools: [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters })) }],
      contents: grouped(chat.messages, (message) => ({ role: message.role === "assistant" ? "model" : "user",
        content: message.role === "tool" ? [{ functionResponse: { ...(!calls.get(message.toolCallId!)?.generatedId ? { id: message.toolCallId } : {}), name: message.name, response: { result: message.content } } }]
          : [...(message.content ? [{ text: message.content }] : []), ...(message.toolCalls ?? []).map((call) => ({
            functionCall: { ...(!call.generatedId ? { id: call.id } : {}), name: call.name, args: call.arguments }, ...(call.signature ? { thoughtSignature: call.signature } : {}),
          }))],
      })).map((message) => ({ role: message.role, parts: message.content })),
      generationConfig: { maxOutputTokens: chat.maxTokens, temperature: 0.2, thinkingConfig: { thinkingLevel: "high" } },
    });
    case "openai": return post("https://api.openai.com/v1/responses", { authorization: `Bearer ${key}` }, {
      model: chat.model, instructions: chat.system, input: responseInput(chat.messages), store: false, stream: false,
      tools: responseTools(tools), include: ["reasoning.encrypted_content"], max_output_tokens: chat.maxTokens,
    });
  }
}

export function readToolTurn(provider: HttpProvider, raw: unknown, tools: readonly AiTool[]): AiTurn {
  const data = record(raw);
  if (provider === "openai") return readResponseTurn(data, tools);
  let text = "";
  let rawCalls: unknown;
  switch (provider) {
    case "ollama": {
      const message = record(data.message);
      if (data.done !== true || !data.message) throw new AiError("bad-response", "Ollama did not complete the answer.");
      text = typeof message.content === "string" ? message.content : "";
      if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw toolParseError();
      rawCalls = (message.tool_calls ?? []).map((value: unknown) => {
        const call = record(record(value).function);
        return { id: randomUUID(), name: call.name, arguments: call.arguments };
      });
      break;
    }
    case "anthropic": {
      if (!Array.isArray(data.content)) throw new AiError("bad-response", "Anthropic sent no answer.");
      const content = data.content.map(record);
      rawCalls = content.filter((part) => part.type === "tool_use").map((part) => ({ id: part.id, name: part.name, arguments: part.input }));
      if (data.stop_reason !== "end_turn" && data.stop_reason !== "tool_use") throw new AiError("bad-response", "Anthropic did not complete the answer.");
      text = content.filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
      break;
    }
    case "google": {
      const candidate = record(Array.isArray(data.candidates) ? data.candidates[0] : undefined);
      // Gemini's own name for an invalid generated call: retried like any unparseable tool turn, then the fallback.
      if (candidate.finishReason === "MALFORMED_FUNCTION_CALL") throw toolParseError();
      if (candidate.finishReason !== "STOP") throw new AiError("bad-response", "Google did not complete the answer.");
      const content = record(candidate.content);
      if (!Array.isArray(content.parts)) throw new AiError("bad-response", "Google sent no answer.");
      const parts = content.parts.map(record);
      rawCalls = parts.filter((part) => part.functionCall !== undefined).map((part) => {
        const call = record(part.functionCall);
        return { id: call.id === undefined ? randomUUID() : call.id, name: call.name, arguments: call.args === undefined ? {} : call.args,
          ...(call.id === undefined ? { generatedId: true } : {}),
          ...(part.thoughtSignature !== undefined ? { signature: part.thoughtSignature } : {}) };
      });
      text = parts.filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
      break;
    }
  }
  const { toolCalls, skippedCalls } = readCalls(rawCalls, tools);
  if (toolCalls.length) return { text: "", toolCalls, ...(skippedCalls ? { skippedCalls } : {}) };
  if (!text.trim()) throw new AiError("bad-response", `${NAMES[provider]} finished without an answer.`);
  return { text };
}

/** Tool turns are buffered so a malformed or incomplete batch cannot execute partially. */
export async function toolChat(provider: HttpProvider, chat: ChatRequest, config: ProviderConfig, fetchFn: FetchLike, signal: AbortSignal): Promise<AiTurn> {
  try {
    const response = await send(provider, buildRequest(provider, chat, config), fetchFn, signal);
    let data: Record<string, unknown>;
    try { data = await boundedJson(response, signal, 2 * 1024 * 1024); }
    catch (error) {
      if (signal.aborted) throw error;
      throw toolParseError();
    }
    signal.throwIfAborted();
    return readToolTurn(provider, data, chat.tools ?? []);
  } catch (error) {
    if (signal.aborted) throw new AiError("cancelled", "Cancelled.");
    if (provider === "ollama" && !config.noThinking && error instanceof AiError && /does not support thinking/i.test(error.message)) {
      return toolChat(provider, chat, { ...config, noThinking: true }, fetchFn, signal);
    }
    if (provider === "ollama" && error instanceof AiError && /does not support tools|(?:error|failed).*pars.*tool/i.test(error.message)) throw toolParseError();
    throw error;
  }
}

export interface Delta {
  text?: string;
  /** The stream finished normally. */
  done?: boolean;
  error?: { code: AiErrorCode; message: string };
}

function parse(data: string): any {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function classify(message: string, status?: number): AiErrorCode {
  if (status === 401 || status === 403 || /api key|unauthori|authenticat|permission/i.test(message)) return "unauthorized";
  if (status === 429 || /rate.?limit|quota|usage limit|overloaded|credit|billing/i.test(message)) return "rate-limited";
  return "failed";
}

/** The provider is out of capacity for now, which says nothing about this account's limits. */
function busyMessage(name: string, message: string, status?: number): string | undefined {
  return status === 503 || status === 529 || /overloaded/i.test(message) ? `${name} is busy right now. Try again in a minute.` : undefined;
}

/** Read one streamed line (Ollama) or event (the others) into text, a finish or an error. */
export function readDelta(provider: HttpProvider, event: string | SseEvent): Delta {
  const data = parse(typeof event === "string" ? event : event.data);
  if (!data) return {};
  switch (provider) {
    case "ollama":
      if (data.error) return { error: { code: classify(String(data.error)), message: String(data.error) } };
      return { ...(typeof data.message?.content === "string" && data.message.content ? { text: data.message.content } : {}), ...(data.done ? { done: true } : {}) };
    case "anthropic":
      if (data.type === "error") return { error: { code: classify(data.error?.message ?? "", undefined), message: data.error?.message ?? "Anthropic returned an error." } };
      if (data.type === "content_block_delta" && data.delta?.type === "text_delta") return { text: data.delta.text };
      return data.type === "message_stop" ? { done: true } : {};
    case "google": {
      if (data.error) return { error: { code: classify(data.error.message ?? "", data.error.code), message: data.error.message ?? "Google returned an error." } };
      if (data.promptFeedback?.blockReason) return { error: { code: "failed", message: `Google blocked the request (${data.promptFeedback.blockReason}).` } };
      const parts: { text?: string; thought?: boolean }[] = data.candidates?.[0]?.content?.parts ?? [];
      const text = parts.filter((part) => !part.thought && typeof part.text === "string").map((part) => part.text).join("");
      return { ...(text ? { text } : {}), ...(data.candidates?.[0]?.finishReason ? { done: true } : {}) };
    }
    case "openai":
      if (data.type === "response.output_text.delta" && typeof data.delta === "string") return { text: data.delta };
      if (data.type === "response.completed") return { done: true };
      if (data.type === "response.failed" || data.type === "response.incomplete" || data.type === "error") {
        // A stream error event nests its details under "error"; a failed response under "response.error".
        const failure = data.error ?? data.response?.error;
        const message = failure?.message ?? data.response?.incomplete_details?.reason ?? data.message ?? "OpenAI did not finish the answer.";
        return { error: { code: classify(`${failure?.type ?? ""} ${failure?.code ?? ""} ${message}`), message: String(message) } };
      }
      return {};
  }
}

async function failureOf(response: Response, name: string): Promise<AiError> {
  let detail = "";
  try {
    const body = parse(await response.text());
    const raw = body?.error?.message ?? body?.error ?? body?.message;
    detail = typeof raw === "string" ? raw : "";
  } catch {
    // The body is only for the message.
  }
  const code = classify(detail, response.status);
  const busy = busyMessage(name, detail, response.status);
  if (busy) return new AiError(code, busy, response.status);
  const base = code === "unauthorized" ? `${name} did not accept the API key.` : code === "rate-limited" ? `${name} says the usage limit was reached.` : `${name} returned ${response.status}.`;
  return new AiError(code, detail ? `${base} ${detail}` : base, response.status);
}

const NAMES: Record<HttpProvider, string> = { ollama: "Ollama", anthropic: "Anthropic", google: "Google", openai: "OpenAI" };

async function send(provider: HttpProvider, built: BuiltRequest, fetchFn: FetchLike, signal: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    // fetch drops only Authorization on a redirect to another origin; x-api-key and x-goog-api-key would follow it.
    response = await fetchFn(built.url, { ...built.init, redirect: "error", signal });
  } catch (error) {
    if (signal.aborted) throw new AiError("cancelled", "Cancelled.");
    throw new AiError(
      "unreachable",
      provider === "ollama"
        ? "Ollama is not running at that address. Choose Set up AI… to install or start Ollama, or check the address under Advanced in Settings > AI."
        : `Could not reach ${NAMES[provider]}. Check your internet connection and try again.`,
    );
  }
  if (!response.ok) throw await failureOf(response, NAMES[provider]);
  return response;
}

/** The longest answer kept, in characters. Far past any real answer: about a thousand script pages. */
export const MAX_ANSWER = 4_000_000;

/** Stream a chat answer. Resolves with the whole text; `onDelta` sees each piece as it arrives. */
export async function streamChat(
  provider: HttpProvider, request: ChatRequest, config: ProviderConfig, fetchFn: FetchLike, signal: AbortSignal, onDelta: (text: string) => void,
): Promise<string> {
  let response: Response;
  try {
    response = await send(provider, buildRequest(provider, request, config), fetchFn, signal);
  } catch (error) {
    if (provider === "openai" && request.tier === "fast" && !config.noReasoning && fastReasoningEffort(request.model)
      && error instanceof AiError && error.status === 400 && /\breasoning\b|\beffort\b/i.test(error.message)) {
      return streamChat(provider, request, { ...config, noReasoning: true }, fetchFn, signal, onDelta);
    }
    throw error;
  }
  if (!response.body) throw new AiError("bad-response", `${NAMES[provider]} sent no answer.`);
  let text = "";
  let finished = false;
  try {
    const events = provider === "ollama" ? readLines(response.body) : readSse(response.body);
    for await (const event of events) {
      const delta = readDelta(provider, event);
      if (delta.error) throw new AiError(delta.error.code, busyMessage(NAMES[provider], delta.error.message) ?? delta.error.message);
      if (delta.text) {
        // An endpoint that never stops would otherwise grow this text, and the page showing it, without limit.
        if (text.length + delta.text.length > MAX_ANSWER) throw new AiError("bad-response", `${NAMES[provider]} sent more than one answer can hold, so it was stopped.`);
        text += delta.text;
        onDelta(delta.text);
      }
      if (delta.done) {
        // Leaving the loop cancels the body, so a provider that keeps the connection open after its last event
        // neither holds the answer back nor has it reported as a stall.
        finished = true;
        break;
      }
    }
  } catch (error) {
    if (signal.aborted) throw new AiError("cancelled", "Cancelled.");
    if (error instanceof AiError) throw error;
    if (error instanceof StreamLimitError) throw new AiError("bad-response", `The answer from ${NAMES[provider]} was stopped: ${error.message}.`);
    throw new AiError(
      "unreachable",
      provider === "ollama"
        ? "The connection to Ollama dropped. Make sure Ollama is running and try again."
        : `The connection to ${NAMES[provider]} dropped. Check your internet connection and try again.`,
    );
  }
  if (signal.aborted) throw new AiError("cancelled", "Cancelled.");
  if (!finished && !text) throw new AiError("bad-response", `${NAMES[provider]} finished without an answer.`);
  // Ollama always says when it is done. Without that it stopped partway, and the text so far looks whole.
  if (!finished && provider === "ollama") throw new AiError("unreachable", "The connection to Ollama dropped. Make sure Ollama is running and try again.");
  return text;
}

export interface ModelEntry {
  id: string;
  size?: number;
}

/** The models a provider offers. Also the cheapest way to test a key: listing costs nothing. */
export async function listModels(provider: HttpProvider, config: ProviderConfig, fetchFn: FetchLike, signal: AbortSignal): Promise<ModelEntry[]> {
  const get = (url: string, headers: Record<string, string>) => send(provider, { url, init: { method: "GET", headers } }, fetchFn, signal);
  const key = config.apiKey ?? "";
  switch (provider) {
    case "ollama": {
      const body = await (await get(`${config.ollamaEndpoint.replace(/\/+$/, "")}/api/tags`, {})).json() as { models?: { name?: string; size?: number; remote_host?: string; remote_model?: string }[] };
      // Ollama's cloud models run on Ollama's servers; "AI on this Mac" promises the script stays here.
      return (body.models ?? []).filter((m) => m.name && !m.remote_host && !m.remote_model && !/(?:^|[:-])cloud$/i.test(m.name))
        .map((m) => ({ id: m.name!, ...(m.size ? { size: m.size } : {}) }));
    }
    case "anthropic": {
      const body = await (await get("https://api.anthropic.com/v1/models?limit=100", { "x-api-key": key, "anthropic-version": "2023-06-01" })).json() as { data?: { id: string }[] };
      return (body.data ?? []).map((m) => ({ id: m.id }));
    }
    case "google": {
      const body = await (await get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { "x-goog-api-key": key })).json() as
        { models?: { name: string; supportedGenerationMethods?: string[] }[] };
      return (body.models ?? []).filter((m) => m.supportedGenerationMethods?.includes("generateContent")).map((m) => ({ id: m.name.replace(/^models\//, "") }));
    }
    case "openai": {
      const body = await (await get("https://api.openai.com/v1/models", { authorization: `Bearer ${key}` })).json() as { data?: { id: string }[] };
      return (body.data ?? []).map((m) => ({ id: m.id })).filter((m) => /^(gpt|o\d)/.test(m.id));
    }
  }
}
