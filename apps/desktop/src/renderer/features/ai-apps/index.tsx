// Explicitly share one live script with one local client. Nothing here is saved with the document or workspace.
import { formatEighths } from "@screenplay/engine";
import { useEffect, useRef, useState } from "react";
import type { Request } from "../../../main/ai-apps/tools.ts";
import { AI_APPS, type LinkState, type Reply } from "../../../shared/channels/ai-apps.ts";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useDocVersion, useSession, useSessionState } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { revealScene } from "../../core/reveal-scene.ts";
import { useHeldFocus } from "../../shell/held-focus.ts";
import { replaceInParagraph } from "../proofread/apply.ts";
import { useScenePlan } from "../outline/preview.ts";
import { moveBlock } from "../outline/move.ts";
import { collab } from "../collab/index.tsx";
import { answer, stillMatches, type MoveSuggestion, type Suggestion } from "./draft.ts";
import "./style.css";

let state: LinkState = "off";
let suggestion: Suggestion | MoveSuggestion | undefined;
let sharing: string | undefined;

function showError(error: unknown) { app.toast(errorMessage(error), "error"); }

async function start() {
  if (sharing || app.session.opening) return;
  const id = sharing = app.session.id;
  try {
    await desktop.invoke(AI_APPS.start, id);
    if (sharing === id && state === "off") state = "waiting";
  } catch (error) {
    if (sharing === id) sharing = undefined;
    showError(error);
  }
  app.emit();
}

function stop() {
  if (!sharing) return;
  sharing = undefined;
  state = "off";
  suggestion = undefined;
  app.emit();
  void desktop.invoke(AI_APPS.stop).catch(showError);
}

function activate() {
  app.onSession(stop);
  desktop.on(AI_APPS.state, (sessionId, value) => {
    if (sessionId !== sharing || sessionId !== app.session.id) return;
    state = value === "connected" ? "connected" : "waiting";
    app.emit();
  });
  desktop.on(AI_APPS.request, (sessionId, id, request) => {
    let reply: Reply;
    if (sessionId !== sharing || sessionId !== app.session.id || app.session.opening || state !== "connected") {
      reply = { error: "This script is no longer shared." };
    } else {
      try {
        reply = answer(app.session.script(), request as Request, {
          readOnly: app.session.readOnly, focus: revealScene,
          moveBlock: () => moveBlock(app.session, collab.state.participants.some(p => p.olderWriter)),
          propose(change) {
            if (suggestion) return false;
            suggestion = change;
            app.togglePanel("aiApps", true);
            return true;
          },
        });
      } catch { reply = { error: "Cold Open could not read this draft. Try again." }; }
    }
    void desktop.invoke(AI_APPS.reply, id, reply).catch(showError);
  });
}

function dismiss() { suggestion = undefined; app.emit(); }

function apply(change: Suggestion) {
  if (change !== suggestion || app.session.id !== sharing || app.session.readOnly || !app.flushPending() ||
      !stillMatches(app.session.script().paragraphs.find(p => p.id === change.paragraphId), change)) {
    app.toast("This line changed or cannot be edited. Ask for a new suggestion.", "error");
    return;
  }
  try {
    replaceInParagraph(app, change.paragraphId, 0, change.before.length, change.after);
    dismiss();
    revealScene(change.paragraphId);
  } catch (error) { showError(error); }
}

function ReviewMove({ change }: { change: MoveSuggestion }) {
  useDocVersion();
  const session = useSession();
  const script = session.script();
  const fresh = change.move.base === script;
  const { current, after, block, error, apply } = useScenePlan(script, fresh ? change.move : undefined);
  const status = !fresh ? "The draft changed. Dismiss this move and ask for a new one."
    : block || error || (change.move.script === script ? "These scenes are already there."
      : !current || !after ? "Checking page counts…" : "");
  return <section aria-label="Suggested scene move">
    <h3>Suggested scene move</h3>
    <p>{change.reason}</p>
    <h4>Move together in this order</h4>
    <ol>{change.headings.map((heading, i) => <li key={change.move.sceneIds[i]}>{heading}</li>)}</ol>
    <p>{change.before === null ? "To the end of the script" : `Before scene ${change.before}`}</p>
    {status ? <p role="status">{status}</p> : current?.map(act => {
      const next = after?.find(row => row.sectionId === act.sectionId)?.eighths ?? 0;
      return act.eighths === next ? null :
        <p key={act.sectionId ?? "top"}>{act.title} · {formatEighths(act.eighths)} → {formatEighths(next)} pages</p>;
    })}
    <div className="ai-apps-actions">
      <button className="button primary" disabled={!!status} onClick={() => {
        if (suggestion === change && session.id === sharing && apply("ai-apps")) dismiss();
      }}>Move scenes</button>
      <button className="button" onClick={dismiss}>Dismiss</button>
    </div>
  </section>;
}

function Review({ change }: { change: Suggestion }) {
  useDocVersion();
  const session = useSession();
  const { readOnly } = useSessionState();
  const current = session.doc.has(change.paragraphId) && stillMatches(session.doc.paragraph(change.paragraphId), change);
  return <section aria-label="Suggested edit">
    <h3>Suggested edit</h3>
    <p>{change.reason}</p>
    <h4>Original</h4><blockquote>{change.before || "(Empty line)"}</blockquote>
    <h4>Suggested</h4><blockquote>{change.after}</blockquote>
    {!current && <p role="status">The original line has changed. Ask for a new suggestion.</p>}
    <div className="ai-apps-actions">
      <button className="button primary" disabled={!current || readOnly} onClick={() => apply(change)}>Apply edit</button>
      <button className="button" onClick={dismiss}>Dismiss</button>
      {current && <button className="button" onClick={() => revealScene(change.paragraphId)}>Show line</button>}
    </div>
  </section>;
}

function Panel() {
  const session = useSessionState();
  const [link, change] = useApp(() => [state, suggestion] as const);
  const [config, setConfig] = useState("");
  useEffect(() => {
    void desktop.invoke(AI_APPS.config).then(spec =>
      setConfig(JSON.stringify({ mcpServers: { "cold-open": spec } }, null, 2))).catch(showError);
  }, []);
  const panel = useRef<HTMLDivElement>(null);
  useHeldFocus(panel);
  return <div className="ai-apps" ref={panel}>
    <section>
      <h3>{session.name}</h3>
      <p role="status">{link === "off" ? "Sharing is off." : link === "waiting" ? "Waiting for an AI app on this Mac." : "An AI app is connected."}</p>
      <p>An approved app can read unsaved screenplay text, show a line and suggest wording or scene moves. Its provider may receive the text. Notes and planning material stay private.</p>
      {link === "off"
        ? <button className="button primary" disabled={!!session.opening} onClick={() => void start()}>Share this script</button>
        : <button className="button" onClick={stop}>Stop sharing</button>}
      {link !== "off" && <p>Sharing ends when you close or switch scripts.</p>}
    </section>
    {change && ("move" in change ? <ReviewMove change={change} /> : <Review change={change} />)}
    <details>
      <summary>Connect an AI app</summary>
      <p>Add this server to your AI app’s MCP settings. Choose Share this script, ask the app to list the scenes, then confirm the request here.</p>
      <button className="button" disabled={!config} onClick={() => void navigator.clipboard.writeText(config)
        .then(() => app.toast("Copied AI app settings.")).catch(showError)}>Copy settings</button>
      <pre tabIndex={0} aria-label="AI app settings">{config}</pre>
    </details>
  </div>;
}

function Status() {
  const [link, pending] = useApp(() => [state, !!suggestion] as const);
  if (link === "off") return null;
  return <button className="icon-button" onClick={() => app.togglePanel("aiApps", true)} title="Manage AI app access">
    {pending ? "Review AI edit" : link === "connected" ? "AI app connected" : "Sharing with AI apps"}
  </button>;
}

const feature: Feature = desktop.platform !== "darwin" ? { id: "aiApps" } : {
  id: "aiApps",
  panels: [{ id: "aiApps", title: "AI Apps", side: "right", order: 65, component: Panel }],
  commands: [{ id: "aiApps.open", label: "AI Apps…", menu: "Tools", group: "ai", run: () => app.togglePanel("aiApps") }],
  status: [{ id: "aiApps", component: Status, order: 45 }],
  activate,
};
export default feature;
