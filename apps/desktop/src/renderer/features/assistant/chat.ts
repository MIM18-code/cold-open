// The assistant conversation: messages, the running request, and sending. One conversation per open document;
// it is cleared when another document replaces this one. Kept outside React so it survives the panel closing.
import { AI_CHANNELS, AI_SETTINGS, type AiMessage, type AiStatus, judgesWholeScript, type ProductionData, supportsTools } from "../../../shared/channels/ai.ts";
import type { App } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import { AiClientError, runAiTurn, type AiTurnRun } from "./client.ts";
import { readStoredCast } from "../table-read/cast-store.ts";
import { FALLBACK_NOTE, runAgent } from "./agent.ts";
import { sceneNames, type SceneNames, type Suggestion } from "./suggestions.ts";
import { QUICK_ACTIONS, assistantSystem, buildScriptContext, selectedText } from "./context.ts";
import { cancelAiRetry, retryWhenAiReady, startLocalAi } from "./setup.ts";
import { LOCAL_AI_STOPPED, chosenAi, needsAiSetup } from "./setup-state.ts";

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** The answer is still arriving. */
  streaming?: boolean;
  error?: string;
  setupRequired?: boolean;
  /** The provider stopped answering. The same question can be sent again. */
  retryable?: boolean;
  /** What the answer was based on, shown under it. */
  note?: string;
  steps?: string[];
  proposals?: Suggestion[];
  toolAnswer?: boolean;
  /** In the script that was sent. */
  scenes?: SceneNames;
}

export interface SendOptions {
  backlot?: boolean;
  selection?: boolean;
}

export class Chat {
  messages: ChatMessage[] = [];
  busy = false;
  version = 0;
  private run: AiTurnRun | null = null;
  private controller: AbortController | null = null;
  /** Bumped when the conversation is cleared, so an answer still on its way for the old one is dropped. */
  private generation = 0;
  private nextId = 1;
  private again: { send: () => void; to: string } | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly app: App;

  constructor(app: App) {
    this.app = app;
    app.onSession(() => this.clear());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getVersion = (): number => this.version;

  private emit(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  clear(): void {
    cancelAiRetry(this);
    this.again = null;
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    this.run?.cancel();
    this.run = null;
    this.messages = [];
    this.busy = false;
    this.emit();
  }

  stop(): void {
    cancelAiRetry(this);
    this.controller?.abort();
    this.run?.cancel();
  }

  /** Send the question whose answer was cut off again. */
  async retry(): Promise<void> {
    const { again } = this, last = this.messages.at(-1);
    if (this.busy || !again) return;
    // Started first when it is the one on this Mac that stopped. If that fails, sending the question says so.
    if (last?.error === LOCAL_AI_STOPPED && again.to === chosenAi(this.app)) {
      const { generation } = this, controller = this.controller = new AbortController();
      const show = (message: ChatMessage) => { this.messages = this.messages.map((other) => other.id === last.id ? message : other); this.emit(); };
      this.busy = true;
      show({ ...last, error: undefined, retryable: false, note: "Starting AI on this Mac…" });
      await Promise.race([startLocalAi().catch(() => undefined), new Promise((resolve) => controller.signal.addEventListener("abort", resolve))]);
      if (generation !== this.generation) return;
      this.busy = false;
      this.controller = null;
      show(last);
      // Picking another provider meanwhile is no request to send the question there.
      if (controller.signal.aborted || again.to !== chosenAi(this.app)) return;
    }
    if (this.again === again && !this.busy) again.send();
  }

  /** The label of the scene holding the caret, for quick actions. */
  currentScene(): string {
    const script = this.app.session.script();
    const context = buildScriptContext(script, this.app.editor?.currentParagraphId() ?? null, 1e9);
    return context.current ?? "the current scene";
  }

  async quick(kind: keyof typeof QUICK_ACTIONS, options: SendOptions = {}): Promise<void> {
    if (kind === "continuity" && !this.busy) {
      const generation = this.generation;
      const status = await desktop.invoke<AiStatus>(AI_CHANNELS.status).catch(() => null);
      // A document switch while status was loading clears the chat; the action belonged to the old one.
      if (generation !== this.generation) return;
      if (status && !judgesWholeScript(status.active.provider)) {
        this.messages = [...this.messages, { id: this.nextId++, role: "assistant", text: "",
          error: "Checking continuity across the script needs ChatGPT or an API key. Choose one in Settings > AI.",
          setupRequired: true }];
        this.emit();
        return;
      }
    }
    const scene = this.currentScene();
    return this.send(kind === "continuity" ? QUICK_ACTIONS.continuity() : QUICK_ACTIONS[kind](scene), options);
  }

  async send(text: string, options: SendOptions = {}): Promise<void> {
    const question = text.trim();
    if (!question || this.busy) return;
    cancelAiRetry(this);
    this.again = null;
    const generation = this.generation, to = chosenAi(this.app);
    const controller = new AbortController();
    this.controller = controller;
    const history: AiMessage[] = this.messages.filter((m, i) => !m.error && m.text && !this.messages[i + 1]?.error).map((m) => ({ role: m.role, content: m.text }));
    this.messages = [...this.messages, { id: this.nextId++, role: "user", text: question }];
    const reply: ChatMessage = { id: this.nextId++, role: "assistant", text: "", streaming: true };
    this.messages = [...this.messages, reply];
    this.busy = true;
    this.emit();
    const update = (change: Partial<ChatMessage>) => {
      if (generation !== this.generation) return;
      Object.assign(reply, change);
      this.messages = [...this.messages];
      this.emit();
    };
    try {
      const status = await desktop.invoke<AiStatus>(AI_CHANNELS.status);
      if (generation !== this.generation) return;
      const script = this.app.session.script();
      reply.scenes = sceneNames(script);
      const context = buildScriptContext(script, this.app.editor?.currentParagraphId() ?? null, status.active.contextChars);
      const selection = options.selection ? selectionOf(this.app) : "";
      const useBacklot = !!options.backlot && !!this.app.setting<string>(AI_SETTINGS.backlotPath, "");
      if (controller.signal.aborted) throw new AiClientError("cancelled", "Cancelled.");
      const messages: AiMessage[] = [...history, { role: "user", content: question }];
      const fallback = { tier: "smart" as const, provider: status.active.provider,
        system: assistantSystem({ context, ...(selection ? { selection } : {}) }), messages, maxTokens: 2000, backlot: useBacklot };
      const contextNote = context.truncated ? `${context.included} of ${context.total} scenes sent, nearest the cursor` : "whole script sent";
      let model = "";
      if (this.app.setting<boolean>(AI_SETTINGS.wholeScript, true) && supportsTools(status.active.provider)) {
        update({ steps: [], proposals: [], toolAnswer: true });
        const answer = await runAgent({
          request: { ...fallback, system: assistantSystem({ context, selection, agent: true }), backlot: false },
          fallback, signal: controller.signal,
          resultBudget: Math.min(120_000, Math.max(4000, status.active.contextChars - 12_000)),
          context: {
            // The model names scenes by number, so the numbers hold still until it has answered.
            script: () => script,
            identities: () => readStoredCast(this.app.session.doc).characters.map((character) => ({
              id: character.id, displayName: character.name, aliases: character.aliases, cueIds: character.cueIds?.length ? character.cueIds : [character.id],
            })),
            ...(useBacklot ? { productionData: () => desktop.invoke<ProductionData>(AI_CHANNELS.productionData) } : {}),
          },
          onStep: (line) => update({ steps: [...reply.steps ?? [], line] }),
          onProposal: (proposal) => update({ proposals: [...reply.proposals ?? [], proposal] }),
          // Only the finished answer can say whether the lookup worked.
          onStarted: (started) => { model = started.model; update({ note: model }); },
          onDelta: (delta) => update({ text: reply.text + delta }),
        });
        update({ text: answer.text, streaming: false, proposals: answer.proposals,
          toolAnswer: answer.note !== FALLBACK_NOTE,
          note: [answer.model ?? model, ...(answer.note ? [answer.note] : ["Script lookup"]), ...(answer.coverage ? [answer.coverage] : []),
            ...(answer.note === FALLBACK_NOTE ? [contextNote, ...(useBacklot ? ["Backlot data"] : [])] : [])].filter(Boolean).join(" · ") });
      } else {
        this.run = runAiTurn(fallback, (delta) => update({ text: reply.text + delta }));
        const active = this.run;
        const started = active.started.then((started) => {
          model = started.model;
          if (!controller.signal.aborted) update({ note: [started.model, contextNote, ...(useBacklot ? ["Backlot data"] : [])].join(" · ") });
        });
        const [answer] = await Promise.all([active.done, started]);
        if (controller.signal.aborted) throw new AiClientError("cancelled", "Cancelled.");
        update({ text: answer.text, streaming: false,
          note: [answer.model ?? model, contextNote, ...(useBacklot ? ["Backlot data"] : [])].filter(Boolean).join(" · ") });
      }
    } catch (error) {
      const cancelled = error instanceof AiClientError && error.code === "cancelled";
      const setupRequired = needsAiSetup(error);
      const retryable = !cancelled && error instanceof AiClientError && error.code === "unreachable";
      const again = () => {
        if (generation !== this.generation || this.busy) return;
        this.messages = this.messages.filter((m) => m.id !== reply.id && m.id !== reply.id - 1);
        void this.send(question, options);
      };
      if (generation === this.generation) {
        if (setupRequired) retryWhenAiReady(this, again);
        if (retryable) this.again = { send: again, to };
      }
      update({ streaming: false, setupRequired, ...(retryable ? { retryable } : {}), ...(cancelled ? { note: "Stopped" } : { error: errorMessage(error) }) });
    } finally {
      if (generation === this.generation) {
        this.run = null;
        this.controller = null;
        this.busy = false;
        this.emit();
      }
    }
  }
}

function selectionOf(app: App): string {
  const selection = app.editor?.getSelection();
  if (!selection) return "";
  return selectedText(app.session.script(), selection.anchor, selection.head);
}
