import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { CHANNELS } from "../../../shared/api.ts";
import { AI_CHANNELS, AI_SETTINGS, CHATGPT_USAGE_URL, judgesWholeScript, PROVIDER_LABELS, type AiStatus, WHOLE_SCRIPT_NEEDS } from "../../../shared/channels/ai.ts";
import { app } from "../../core/app.ts";
import { useApp, useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import { hasSelection as selectionExists } from "../format-draft/target.ts";
import { applySuggestion } from "./apply.ts";
import { type ChatMessage, Chat } from "./chat.ts";
import { parseMarkdown, type Span } from "./markdown.ts";
import { splitAnswer, type Suggestion } from "./suggestions.ts";
import { openAiSetup, withAi } from "./setup.ts";

let chat: Chat | null = null;
export function getChat(): Chat {
  return (chat ??= new Chat(app));
}

function useChat(): Chat {
  const current = getChat();
  useSyncExternalStore(current.subscribe, current.getVersion);
  return current;
}

function Inline({ spans }: { spans: Span[] }) {
  return <>{spans.map((span, i) => span.code ? <code key={i}>{span.text}</code>
    : span.bold ? <strong key={i}>{span.text}</strong> : span.italic ? <em key={i}>{span.text}</em> : <Fragment key={i}>{span.text}</Fragment>)}</>;
}

function Markdown({ text }: { text: string }) {
  return <>{parseMarkdown(text).map((block, i) => {
    if (block.type === "heading") return <p key={i} className="assistant-heading"><Inline spans={block.spans} /></p>;
    if (block.type === "paragraph") return <p key={i}><Inline spans={block.spans} /></p>;
    if (block.type === "list") {
      const items = block.items.map((item, j) => <li key={j}><Inline spans={item} /></li>);
      return block.ordered ? <ol key={i} start={block.start}>{items}</ol> : <ul key={i}>{items}</ul>;
    }
    if (block.type === "code") return <pre key={i} className="assistant-code">{block.text}</pre>;
    return (
      <div key={i} className="assistant-table"><table>
        <thead><tr>{block.header.map((cell, j) => <th key={j}><Inline spans={cell} /></th>)}</tr></thead>
        <tbody>{block.rows.map((row, r) => <tr key={r}>{row.map((cell, j) => <td key={j}><Inline spans={cell} /></td>)}</tr>)}</tbody>
      </table></div>
    );
  })}</>;
}

function SuggestionCard({ suggestion }: { suggestion: Suggestion }) {
  const [state, setState] = useState<"idle" | "applied" | string>("idle");
  const { readOnly } = useSessionState();
  const apply = () => {
    const result = applySuggestion(app, suggestion);
    if ("error" in result) return setState(result.error);
    setState("applied");
    // The button is spent, and the change is in the script.
    app.editor?.focus();
  };
  const problem = state !== "idle" && state !== "applied" ? state : null;
  return (
    <div className="assistant-suggestion">
      <div className="assistant-suggestion-label">{suggestion.cut === "speech" ? "Cut speech" : suggestion.cut === "paragraph" ? "Cut paragraph" : "Suggested change"}{suggestion.scene ? `, scene ${suggestion.scene}` : ""}</div>
      <div className="assistant-diff"><del>{suggestion.find}</del>{suggestion.cut ? null : <ins>{suggestion.replace}</ins>}</div>
      {suggestion.why ? <div className="assistant-why">{suggestion.why}</div> : null}
      <div className="assistant-suggestion-actions">
        <button className="button" disabled={state === "applied" || readOnly} title={readOnly ? "This script is read-only." : undefined} onClick={apply}>{state === "applied" ? "Applied" : "Apply"}</button>
        {problem ? <span className="assistant-problem">{problem}</span> : null}
      </div>
    </div>
  );
}

function Message({ message, retry }: { message: ChatMessage; retry?: () => void }) {
  if (message.role === "user") return <div className="assistant-message assistant-user">{message.text}</div>;
  const pieces = message.toolAnswer ? [{ type: "text" as const, text: message.text }] : splitAnswer(message.text, message.scenes);
  const steps = message.steps?.map((line, index) => <div key={index}>{line}</div>);
  return (
    <div className="assistant-message assistant-reply">
      {steps?.length ? message.streaming
        ? <div className="assistant-steps">{steps}</div>
        : <details className="assistant-steps"><summary>Script lookup</summary>{steps}</details> : null}
      {pieces.map((piece, i) => piece.type === "text"
        ? <div key={i} className="assistant-text"><Markdown text={piece.text} /></div>
        : <SuggestionCard key={i} suggestion={piece.suggestion} />)}
      {message.proposals?.map((suggestion, index) => <SuggestionCard key={`proposal-${index}`} suggestion={suggestion} />)}
      {message.streaming && !message.text ? <div className="assistant-wait">Thinking</div> : null}
      {message.error ? <div className="assistant-error">{message.error}{message.setupRequired && <button className="button" onClick={openAiSetup}>Set up AI…</button>}
        {message.retryable && retry && <button className="button" onClick={retry}>Try again</button>}</div> : null}
      {message.note ? <div className="assistant-note">{message.note}</div> : null}
    </div>
  );
}

// The side panel remounts when the writer switches tabs, so the unsent question lives outside the component.
let questionDraft = "";
// The last answer, so opening the panel again does not first draw it as if AI were ready.
let lastStatus: AiStatus | null = null;
let questionBox: HTMLTextAreaElement | null = null;
const holdQuestionBox = (box: HTMLTextAreaElement | null) => { questionBox = box; };

/** Once the panel has drawn: the writer chose Ask About the Script, so what they type next is the question. */
export function focusQuestion(): void {
  requestAnimationFrame(() => questionBox?.focus());
}

/** How close to the end of the conversation counts as following it, in pixels. */
const FOLLOWING = 40;

export function AssistantPanel() {
  const current = useChat();
  const backlotPath = useApp((a) => a.setting<string>(AI_SETTINGS.backlotPath, ""));
  // Moving the selection does not update the app, so follow the editor's own selection events.
  const editor = useApp((a) => a.editor);
  const onSelection = useCallback((onChange: () => void) => editor?.onSelectionChange(onChange) ?? (() => undefined), [editor]);
  const hasSelection = useSyncExternalStore(onSelection, () => selectionExists(editor?.getSelection()));
  const [text, setTextState] = useState(questionDraft);
  const setText = (value: string) => { questionDraft = value; setTextState(value); };
  const [useBacklot, setUseBacklot] = useState(true);
  const [useSelection, setUseSelection] = useState(true);
  const [status, setStatus] = useState<AiStatus | null>(lastStatus);
  const end = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // As the writer last left the scroll position, so text that has just made the log longer does not count.
  const following = useRef(true);
  const asked = current.messages.findLast((message) => message.role === "user")?.id;
  const lastAsked = useRef(asked);

  // Refetch when the provider changes, setup closes, or a sign-in or key changes, so the panel follows it.
  const [provider] = useSetting<string>(AI_SETTINGS.provider, "");
  const modal = useApp((a) => a.ui.modal?.id);
  useEffect(() => {
    let active = true;
    const refresh = () => void desktop.invoke<AiStatus>(AI_CHANNELS.status).then((next) => { if (active) setStatus(lastStatus = next); }, () => undefined);
    refresh();
    const off = desktop.on(AI_CHANNELS.statusChanged, refresh);
    return () => { active = false; off(); };
  }, [current.messages.length, provider, modal]);
  // The braces matter: an effect that returns a value makes React call it as a cleanup and crash the panel.
  useEffect(() => {
    if (asked !== lastAsked.current) following.current = true;
    lastAsked.current = asked;
    if (following.current) end.current?.scrollIntoView?.({ block: "end" });
  }, [current.version]);
  // Stop, Ask and the scene buttons turn off once pressed. The question box takes the keyboard before it is lost.
  useLayoutEffect(() => {
    const held = document.activeElement;
    if (held instanceof HTMLButtonElement && held.disabled && root.current?.contains(held)) questionBox?.focus();
  });

  const options = { backlot: useBacklot && !!backlotPath, selection: useSelection && hasSelection };
  const submit = () => {
    if (!text.trim() || current.busy) return;
    void withAi(() => {
      if (current.busy) return;
      void current.send(text, options);
      // Anything typed since stays.
      if (questionDraft === text) setText("");
    }, undefined, current);
  };
  const quick = (kind: "notes" | "summarize" | "continuity") => void withAi(() => void current.quick(kind, options), undefined, current);
  const active = status?.active;
  const ready = status?.providers.find((p) => p.provider === active?.provider)?.ready;
  const notReady = !!status && !ready;

  return (
    <div className="assistant" ref={root}>
      {!notReady || current.messages.length ? <div className="assistant-head panel-header">
        {notReady ? <span /> : <span title="Change the provider in Settings > AI">
          {active ? `${PROVIDER_LABELS[active.provider]}${active.model ? `, ${active.model}` : ""}` : "Ask"}
        </span>}
        {current.messages.length ? <button className="icon-button" onClick={async () => {
          const response = await messageBox({ type: "warning", message: "Clear this conversation?", detail: "Every message in the conversation is removed.", buttons: ["Keep", "Clear"], defaultId: 0, cancelId: 0 });
          if (response === 1) { current.clear(); questionBox?.focus(); }
        }}>Clear</button> : null}
      </div> : null}
      {active?.provider === "chatgpt" && ready ? <div className="assistant-plan">
        <span>Using ChatGPT plan</span>
        <button className="link-button" onClick={() => void desktop.invoke(CHANNELS.openExternal, CHATGPT_USAGE_URL)}>Manage usage</button>
      </div> : null}
      {!notReady && <div className="assistant-actions">
        <button className="button" disabled={current.busy} onClick={() => quick("notes")}>Notes on this scene</button>
        <button className="button" disabled={current.busy} onClick={() => quick("summarize")}>Summarize this scene</button>
        {active && !judgesWholeScript(active.provider)
          ? <div><button className="button" disabled aria-describedby="assistant-needs">Find continuity issues</button><span id="assistant-needs" className="assistant-needs">{WHOLE_SCRIPT_NEEDS}</span> <button className="link-button" onClick={() => app.openModal("workspace.settings", { section: "ai" })}>Set up…</button></div>
          : <button className="button" disabled={current.busy} onClick={() => quick("continuity")}>Find continuity issues</button>}
      </div>}
      <div className="assistant-log" role="log" aria-live="polite" onScroll={(event) => {
        const log = event.currentTarget;
        following.current = log.scrollHeight - log.scrollTop - log.clientHeight <= FOLLOWING;
      }}>
        {current.messages.map((message) => <Message key={message.id} message={message}
          {...(message === current.messages.at(-1) && !current.busy ? { retry: () => { void current.retry(); questionBox?.focus(); } } : {})} />)}
        {notReady && !current.messages.at(-1)?.setupRequired &&
          <div><button className="button primary" onClick={openAiSetup}>Set up AI…</button></div>}
        <div ref={end} />
      </div>
      <div className="assistant-compose">
        {backlotPath || hasSelection ? (
          <div className="assistant-includes">
            {backlotPath ? <label><input type="checkbox" checked={useBacklot} onChange={(e) => setUseBacklot(e.target.checked)} /> Backlot data</label> : null}
            {hasSelection ? <label><input type="checkbox" checked={useSelection} onChange={(e) => setUseSelection(e.target.checked)} /> Selection</label> : null}
          </div>
        ) : null}
        <textarea ref={holdQuestionBox}
          aria-label="Ask about the script" value={text} rows={3} placeholder={backlotPath ? "Which scenes need the stunt coordinator?" : active && judgesWholeScript(active.provider) ? "Ask about a scene, character, or continuity…" : "Ask about a scene or character…"}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) (event.preventDefault(), submit());
          }}
        />
        <div className="assistant-send">
          {current.busy ? <button className="button" onClick={() => current.stop()}>Stop</button> : <button className="button primary" disabled={!text.trim()} onClick={submit}>Ask</button>}
        </div>
      </div>
    </div>
  );
}
