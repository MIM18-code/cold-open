// Proofreading: always on, suggestions only. The engine's checks and the macOS spelling and grammar checkers run a moment after
// the script changes; findings are underlined in the script and listed in the Proofread panel, where the writer
// accepts or ignores each one. "Check with AI" adds typo, grammar and continuity findings the same way.
import { FINDING_KINDS, FINDING_KIND_LABELS } from "@screenplay/engine";
import { useSyncExternalStore } from "react";

import { AI_SETTINGS } from "../../../shared/channels/ai.ts";
import { app, type Feature } from "../../core/app.ts";
import { useSetting } from "../../core/hooks.ts";
import { assertOpened } from "../../core/save-sheet.ts";
import { ErrorBoundary } from "../../shell/ErrorBoundary.tsx";
import { ProofreadPanel } from "./Panel.tsx";
import { withAi } from "../assistant/setup.ts";
import { proofreader } from "./format-check.ts";
import type { AiScope } from "./store.ts";
import "./proofread.css";

const getStore = () => proofreader(app);
const checkWithAi = (scope: AiScope) => {
  app.togglePanel("proofread", true);
  return withAi(() => void getStore().checkWithAi(scope));
};

function Panel() {
  return <ProofreadPanel store={getStore()} />;
}

function Status() {
  const current = getStore();
  useSyncExternalStore(current.subscribe, current.getVersion);
  const count = current.findings.length;
  return (
    <button className="icon-button" title="Show proofreading suggestions" onClick={() => app.togglePanel("proofread")}>
      {count ? `${count} to proofread` : "Proofread"}
    </button>
  );
}

function ProofreadToggle({ kind }: { kind: (typeof FINDING_KINDS)[number] }) {
  const [on, set] = useSetting<boolean>(AI_SETTINGS.proofreadKind(kind), true);
  return (
    <label className="check">
      <input type="checkbox" checked={on !== false} onChange={(e) => set(e.target.checked)} /><span>{FINDING_KIND_LABELS[kind]}</span>
    </label>
  );
}

export function ProofreadSettings() {
  return (
    <div className="proofread-settings">
      <p className="proofread-settings-hint">Check as you type</p>
      <div className="proofread-settings-checks">
        {FINDING_KINDS.filter((kind) => kind !== "ai").map((kind) => <ProofreadToggle key={kind} kind={kind} />)}
      </div>
    </div>
  );
}

function Settings() {
  return <ErrorBoundary name="Proofreading settings"><ProofreadSettings /></ErrorBoundary>;
}

const feature: Feature = {
  id: "proofread",
  panels: [{ id: "proofread", title: "Proofread", side: "right", order: 50, component: Panel }],
  status: [{ id: "proofread", order: 80, component: Status }],
  settings: [{ id: "proofread", title: "Proofreading", order: 30, component: Settings }],
  commands: [
    { id: "proofread.check", label: "Check Spelling and Grammar", menu: "Tools", group: "proofread", run: () => getStore().review() },
    { id: "proofread.format", label: "Check Script Format", menu: "Tools", group: "proofread", run: (a) => {
      assertOpened(a.session);
      a.flushPending();
      proofreader(a).reviewFormat();
    } },
    { id: "proofread.next", label: "Next Proofreading Suggestion", menu: "Tools", group: "proofread", accelerator: "CmdOrCtrl+;", run: () => getStore().next(1) },
    { id: "proofread.previous", label: "Previous Proofreading Suggestion", menu: "Tools", group: "proofread", run: () => getStore().next(-1) },
    { id: "proofread.checkScene", label: "Check Scene with AI", menu: "Tools", group: "proofread", run: () => checkWithAi("scene") },
    { id: "proofread.checkScript", label: "Check Script with AI", menu: "Tools", group: "proofread", run: () => checkWithAi("script") },
  ],
  activate: () => getStore().start(),
};

export default feature;
