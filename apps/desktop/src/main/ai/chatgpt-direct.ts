import { PLAN_LIMIT_MESSAGE, type AiTurn, type ChatgptStatus } from "../../shared/channels/ai.ts";
import { boundedChunks, boundedJson, connectionError, diagnosticCode, diagnosticText, object, request, requestIdOf } from "./chatgpt-http.ts";
import type { ChatgptOAuth } from "./chatgpt-oauth.ts";
import { AiError, fastReasoningEffort, type ChatRequest, type FetchLike } from "./providers.ts";
import { readResponseTurn, responseInput, responseTools } from "./tool-calls.ts";

export interface ChatgptModel { id: string; label: string }
export interface DirectProvider {
  readonly signal?: AbortSignal;
  status(): Promise<ChatgptStatus>;
  models(signal: AbortSignal): Promise<ChatgptModel[]>;
  stream(chat: ChatRequest, signal: AbortSignal): Promise<string>;
  turn?(chat: ChatRequest, signal: AbortSignal): Promise<AiTurn>;
}

const API = "https://api.openai.com/v1";
const LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";

function rejectedReasoning(raw: Record<string, unknown>): boolean {
  const error = object(raw.error);
  return [diagnosticText(error.param), diagnosticText(error.message), diagnosticText(raw.detail)]
    .some((value) => /\breasoning\b|\beffort\b/i.test(value));
}

/** Direct plan usage, without hosted tools or an API-key fallback. */
// The catalog carries each model's base instructions, so a real account's list runs to megabytes, well past the 512 KB
// cap on other responses. It changes rarely, so it is kept per account for a few minutes instead of fetched per request.
const CATALOG_LIMIT = 16 * 1024 * 1024;
const CATALOG_TTL_MS = 5 * 60_000;

export class ChatgptDirect implements DirectProvider {
  private active = 0;
  private catalog: { profileId: string; at: number; models: ChatgptModel[] } | undefined;
  private readonly account: ChatgptOAuth;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  constructor(account: ChatgptOAuth, fetchFn: FetchLike, timeoutMs = 90_000) {
    this.account = account;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  status(): Promise<ChatgptStatus> { return this.account.status(); }
  get signal(): AbortSignal { return this.account.signal; }

  /**
   * OpenAI's errors-and-recovery guidance: keep the status, error code and request ID; never erase credentials over a
   * 401 or a temporary failure. Only a terminal refresh error (in the account) asks the writer to sign in again.
   */
  /** The finished message with every token the account holds, and the bearer this request used, removed. */
  private redacted(error: AiError, bearer: string): AiError {
    return new AiError(error.code, this.account.redact(error.message, bearer));
  }

  /** `sender` is the account and token the request went out with; a response can arrive after an account switch. */
  private failure(status: number, raw: Record<string, unknown>, requestId: string | null, sender: { token: string; profileId: string }): AiError {
    const error = object(raw.error);
    // Status, OpenAI's own code (or an admission "detail"), and the request ID, so a report can be traced.
    const code = diagnosticCode(error.code) || diagnosticText(raw.detail);
    const diagnostics = [status ? `HTTP ${status}` : "", code, requestId ? `request ID ${requestId}` : ""].filter(Boolean).join(", ");
    const tail = diagnostics ? ` (${diagnostics})` : "";
    if (error.code === LIMIT_CODE) {
      this.account.pause(sender.profileId);
      return new AiError("plan-limit", `${PLAN_LIMIT_MESSAGE}${tail}. ChatGPT requests are paused. Review your plan or this app's limit in ChatGPT settings, then resume in Settings > AI.`);
    }
    if (status === 401) {
      // Renew once: the next request refreshes first. A 401 right after a renewal is not retried again, because a
      // fresh token that is still refused points at the account or its permission, not at an old token.
      if (this.account.expireAccess(sender.profileId, sender.token)) {
        return new AiError("unauthorized", `ChatGPT did not accept your sign-in${tail}. Try again and Cold Open will refresh it.`);
      }
      return new AiError("unauthorized", `ChatGPT still refuses this account${tail}. Check your plan permission in ChatGPT, or sign out and choose Continue with ChatGPT again.`);
    }
    if (error.code === "subscription_sharing_unsupported_capability") {
      const param = diagnosticText(error.param) || "part of this request";
      return new AiError("bad-response", `ChatGPT plan usage does not support ${param}${tail}. Choose another model or provider.`);
    }
    if (error.code === "subscription_sharing_user_not_eligible") {
      return new AiError("unauthorized", `This account or workspace is not eligible for ChatGPT plan usage${tail}. Choose another provider in Settings > AI.`);
    }
    if (status === 403) return new AiError("unauthorized", `ChatGPT did not permit this request${tail}. Check the account's plan permission and serving region.`);
    if (status === 429) return new AiError("rate-limited", `ChatGPT is rate limiting requests${tail}. Try again later.`);
    if (error.code === "subscription_sharing_usage_unavailable" || status >= 500) {
      return new AiError("unreachable", `ChatGPT plan usage is temporarily unavailable${tail}. Try again later.`);
    }
    return new AiError("bad-response", `ChatGPT did not complete the request${tail}. Try again or choose another provider.`);
  }

  async models(caller: AbortSignal): Promise<ChatgptModel[]> {
    const signal = AbortSignal.any([caller, this.account.signal, AbortSignal.timeout(10_000)]);
    try {
      const sender = await this.account.access(signal), token = sender.token;
      signal.throwIfAborted();
      const cached = this.catalog;
      if (cached && cached.profileId === sender.profileId && Date.now() - cached.at < CATALOG_TTL_MS) return cached.models;
      const response = await request(this.fetchFn, `${API}/models`, { method: "GET", headers: { authorization: `Bearer ${token}` } }, signal);
      const data = await boundedJson(response, signal, response.ok ? CATALOG_LIMIT : undefined);
      signal.throwIfAborted();
      if (!response.ok) throw this.redacted(this.failure(response.status, data, requestIdOf(response), sender), token);
      if (!Array.isArray(data.models)) throw new AiError("bad-response", "ChatGPT returned no model list.");
      const models = data.models.map(object).filter((m) => m.visibility === "list" && typeof m.slug === "string" && typeof m.display_name === "string")
        .map((m) => ({ id: m.slug as string, label: m.display_name as string }));
      this.catalog = { profileId: sender.profileId, at: Date.now(), models };
      return models;
    } catch (error) { throw connectionError(signal, error); }
  }

  async stream(chat: ChatRequest, caller: AbortSignal): Promise<string> {
    return (await this.turn(chat, caller)).text;
  }

  async turn(chat: ChatRequest, caller: AbortSignal): Promise<AiTurn> {
    if (this.active >= 2) throw new AiError("rate-limited", "Two ChatGPT requests are already running. Wait for one to finish.");
    // Never sets `service_tier` (no priority/fast-mode surcharge): only lowers reasoning effort on fast-tier turns.
    const effort = !chat.tools?.length && chat.tier === "fast" ? fastReasoningEffort(chat.model) : undefined;
    const makeBody = (reasoningEffort?: "none" | "low") => JSON.stringify({ model: chat.model, store: false, stream: true,
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      input: [{ role: "developer", content: chat.system + (chat.json ? "\nReturn one valid JSON object." : "") }, ...responseInput(chat.messages)],
      ...(chat.tools?.length ? { tools: [{ type: "namespace", name: "screenplay", description: "Read the screenplay and propose edits.", tools: responseTools(chat.tools) }],
        include: ["reasoning.encrypted_content"] } : {}) });
    let body = makeBody(effort);
    if (Buffer.byteLength(body) > 400_000) throw new AiError("failed", "That ChatGPT request is too large. Send a smaller passage.");
    const signal = AbortSignal.any([caller, this.account.signal, AbortSignal.timeout(this.timeoutMs)]);
    this.active++;
    try {
      const sender = await this.account.access(signal), token = sender.token;
      signal.throwIfAborted();
      let response = await request(this.fetchFn, `${API}/responses`, { method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }, signal);
      if (!response.ok) {
        const data = await boundedJson(response, signal);
        signal.throwIfAborted();
        if (effort && response.status === 400 && rejectedReasoning(data)) {
          body = makeBody(undefined);
          response = await request(this.fetchFn, `${API}/responses`, { method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }, signal);
          if (!response.ok) {
            const retryData = await boundedJson(response, signal);
            signal.throwIfAborted();
            throw this.redacted(this.failure(response.status, retryData, requestIdOf(response), sender), token);
          }
        } else {
          throw this.redacted(this.failure(response.status, data, requestIdOf(response), sender), token);
        }
      }
      if (!response.body) throw new AiError("bad-response", "ChatGPT returned no response.");
      let buffer = "", text = "", completed = false;
      let turn: AiTurn | undefined;
      const decoder = new TextDecoder();
      for await (const chunk of boundedChunks(response.body, signal, 2 * 1024 * 1024)) {
        buffer += decoder.decode(chunk, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") continue;
          let event: Record<string, unknown>;
          try { event = object(JSON.parse(data)); }
          catch { throw new AiError("bad-response", "ChatGPT returned an unreadable response."); }
          if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
            signal.throwIfAborted();
            const failure = object(event.response);
            throw this.redacted(this.failure(response.status, event.type === "error" ? { error: event.error ?? event } : failure, requestIdOf(response), sender), token);
          }
          if (event.type === "response.output_text.delta" && typeof event.delta === "string") text += event.delta;
          if (event.type === "response.completed") {
            const terminal = object(event.response);
            if (terminal.status !== undefined && terminal.status !== "completed") {
              throw new AiError("bad-response", "ChatGPT did not finish the answer.");
            }
            if (chat.tools?.length) turn = readResponseTurn(terminal, chat.tools);
            completed = true;
            break;
          }
        }
        if (completed) break;
      }
      signal.throwIfAborted();
      if (!completed) throw new AiError("bad-response", "ChatGPT stopped before finishing the answer. No result was used.");
      if (turn) {
        this.account.accessWorked(sender.profileId);
        return turn;
      }
      if (!text.trim()) throw new AiError("bad-response", "ChatGPT completed without an answer.");
      if (chat.json) {
        let value: unknown;
        try { value = JSON.parse(text); }
        catch { throw new AiError("bad-response", "ChatGPT returned an unreadable answer. No result was used."); }
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          throw new AiError("bad-response", "ChatGPT returned an unexpected answer format. No result was used.");
        }
      }
      this.account.accessWorked(sender.profileId);
      return { text };
    } catch (error) { throw connectionError(signal, error); }
    finally { this.active--; }
  }
}
