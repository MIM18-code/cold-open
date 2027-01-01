import { FINDING_KINDS, FINDING_KIND_LABELS, type Finding, plainText } from "@screenplay/engine";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { AI_CHANNELS, AI_SETTINGS, type AiStatus, judgesWholeScript } from "../../../shared/channels/ai.ts";
import { app } from "../../core/app.ts";
import { useSessionState, useSetting } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { useHeldRow } from "../../shell/held-focus.ts";
import { keepFocus } from "../../shell/script-focus.ts";
import { destinationName, isLoopbackAddress } from "../assistant/provider.ts";
import { activeReady } from "../assistant/setup-state.ts";
import { openAiSetup, withAi } from "../assistant/setup.ts";
import { type AiScope, type ProofreadStore, describeFix, GRAMMAR_MISSING } from "./store.ts";

// What AI found goes first: it is what the writer just asked for, and the rest was there before.
const GROUPS = [...FINDING_KINDS].sort((a, b) => Number(b === "ai") - Number(a === "ai"));

/** Which AI the check uses and what it looks for. Empty until one is set up. */
function ActiveAi({ running }: { running: boolean }) {
  const [provider] = useSetting<string>(AI_SETTINGS.provider, "ollama"), [endpoint] = useSetting<string>(AI_SETTINGS.ollamaEndpoint, "");
  const [status, setStatus] = useState<AiStatus | null>(null);
  useEffect(() => {
    let current = true;
    const read = () => void desktop.invoke<AiStatus>(AI_CHANNELS.status).then((next) => { if (current) setStatus(next); }, () => undefined);
    read();
    const off = desktop.on(AI_CHANNELS.statusChanged, read);
    return () => { current = false; off(); };
  }, [provider, endpoint, running]);
  if (!status || !activeReady(status)) return null;
  const active = status.active.provider, name = active === "ollama" && isLoopbackAddress(endpoint) ? "AI on this Mac" : destinationName(active, endpoint);
  return <div className="proofread-ai-active">
    {name}: spelling{judgesWholeScript(active) ? ", grammar and continuity" : " and grammar"} <button className="link-button" onClick={() => app.openModal("workspace.settings", { section: "ai" })}>Change</button>
  </div>;
}

/** The flagged text with a little around it. */
function Snippet({ finding, store }: { finding: Finding; store: ProofreadStore }) {
  const paragraph = store.paragraphs.get(finding.paragraphId);
  if (!paragraph) return null;
  const text = plainText(paragraph.runs);
  const start = Math.max(0, finding.from - 24);
  const end = Math.min(text.length, finding.to + 24);
  return (
    <div className="proofread-snippet">
      {start > 0 ? "…" : ""}{text.slice(start, finding.from)}<mark>{text.slice(finding.from, finding.to) || "·"}</mark>{text.slice(finding.to, end)}{end < text.length ? "…" : ""}
    </div>
  );
}

function Item({ finding, store, readOnly }: { finding: Finding; store: ProofreadStore; readOnly: boolean }) {
  const selected = store.selectedId === finding.id;
  const fix = finding.replacement, same = finding.kind === "spelling" ? store.sameWord(finding).length : 1;
  // A read-only script takes no fixes; Ignore and Learn still work, in this window only.
  const locked = readOnly ? { disabled: true, title: "This script is read-only." } : {};
  return (
    <li className={`proofread-item ${selected ? "on" : ""}`} data-kind={finding.kind} onClick={() => store.reveal(finding)}>
      <div className="proofread-message">{finding.message}</div>
      <Snippet finding={finding} store={store} />
      <div className="proofread-actions" onMouseDown={keepFocus} onClick={(event) => event.stopPropagation()}>
        {fix !== undefined ? <button className="button primary" data-action="accept" {...locked} onClick={() => store.accept(finding)}>Accept{fix.length <= 18 ? `: ${describeFix(fix)}` : ""}</button> : null}
        {finding.alternatives?.slice(1, 4).map((option) => (
          <button key={option} className="button" {...locked} onClick={() => store.accept(finding, option)}>{option}</button>
        ))}
        {same > 1 && fix !== undefined ? <button className="button" data-action="accept-all" {...locked} onClick={() => store.acceptAll(finding)}>Change all {same}</button> : null}
        {finding.kind === "spelling" ? <button className="button" data-action="learn" onClick={() => store.learn(finding)}>Learn</button> : null}
        <button className="button" aria-label={`Show in script: ${finding.message}`} onClick={() => store.reveal(finding)}>Show</button>
        <button className="button" data-action="ignore" onClick={() => store.ignore(finding)}>Ignore</button>
        {same > 1 ? <button className="button" data-action="ignore-all" onClick={() => store.ignoreWord(finding)}>Ignore all</button> : null}
      </div>
    </li>
  );
}

export function ProofreadPanel({ store }: { store: ProofreadStore }) {
  useSyncExternalStore(store.subscribe, store.getVersion);
  const { readOnly } = useSessionState();
  const [limits, setLimits] = useState<Record<string, number>>({});
  const groups = GROUPS.map((kind) => ({ kind, items: store.findings.filter((finding) => finding.kind === kind) })).filter((group) => group.items.length);
  const { ai } = store;
  // Accepting or ignoring a suggestion takes away the button that had the keyboard: go on to the same one in the next.
  const panel = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (ai.kept) list.current?.scrollTo({ top: 0 }); }, [ai]);
  const held = useHeldRow(panel, ".proofread-item", (item, was) => item?.querySelector<HTMLElement>(`[data-action="${was.dataset.action}"]:enabled`)
    ?? item?.querySelector<HTMLElement>("button:enabled") ?? panel.current?.querySelector<HTMLElement>(":is(button, select):enabled"), [store.findings]);
  return (
    <div className="proofread" ref={panel} {...held}>
      {(store.findings.length > 0 || store.ignoredCount > 0) && <div className="proofread-summary panel-header">
        {store.findings.length > 0 && <span>{store.findings.length} suggestion{store.findings.length === 1 ? "" : "s"}</span>}
        {store.ignoredCount > 0 && <button className="icon-button" title="Show ignored suggestions again" onClick={() => store.restoreIgnored()}>Restore ignored ({store.ignoredCount})</button>}
      </div>}
      {store.formatReview ? <div className="proofread-ai-row">
        <span>{store.formatReview.included ? "Included text" : "Script format"}</span>
        <button className="button" onClick={() => store.showAll()}>All suggestions</button>
      </div> : <div className="proofread-ai-row">
        {ai.running
          ? <button className="button" onClick={() => store.cancelAi()}>Stop</button>
          : <button className="button" onClick={() => void withAi(() => void store.checkWithAi(store.aiScope))}>Check with AI</button>}
        <select aria-label="What to check" value={store.aiScope} disabled={ai.running} onChange={(event) => store.setAiScope(event.target.value as AiScope)}>
          <option value="scene">This scene</option>
          <option value="script">Whole script</option>
        </select>
        <span className="proofread-ai-status" role="status">
          {ai.running ? ai.progress : ai.kept === undefined ? "" : `${ai.kept ? `${ai.kept} from AI` : "No AI suggestions"}${ai.unchecked ? `. ${ai.unchecked} line${ai.unchecked === 1 ? "" : "s"} couldn't be checked.` : ""}`}
        </span>
        {!ai.running && ai.error && <div className="proofread-error"><p role="status">{ai.error}</p>
          {ai.stopped ? <button className="button" onClick={() => void store.restartAi()}>Restart AI</button>
            : ai.setupRequired && <button className="button" onClick={openAiSetup}>Set up AI…</button>}</div>}
        <ActiveAi running={ai.running} />
      </div>}
      <div className="proofread-list" ref={list}>
        {groups.length === 0 && (store.formatReview || (!ai.running && !ai.error)) ?
          <div className="empty-note">{store.formatReview ? "No formatting issues to review." : !store.checked || !store.grammarChecked && !store.grammarMissing && store.checksGrammar ? "Checking…" : store.grammarMissing ? GRAMMAR_MISSING : "No suggestions to review."}</div> : null}
        {groups.map((group) => (
          <section key={group.kind}>
            <h3>{FINDING_KIND_LABELS[group.kind]} <span>{group.items.length}</span></h3>
            <ul>{group.items.filter((finding, i) => i < (limits[group.kind] ?? 40) || finding.id === store.selectedId).map((finding) => <Item key={finding.id} finding={finding} store={store} readOnly={readOnly} />)}</ul>
            {group.items.length > (limits[group.kind] ?? 40) && <button className="button" onClick={() => setLimits({ ...limits, [group.kind]: (limits[group.kind] ?? 40) + 40 })}>Show 40 more ({group.items.length - (limits[group.kind] ?? 40)} remaining)</button>}
          </section>
        ))}
      </div>
    </div>
  );
}
