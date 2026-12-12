// Tools > Reports (characters, scenes, locations, statistics, each exportable as CSV) and File > Export Sides.
import { formatEighths, sceneReport, sidesScript, writeFdx, writeFountain } from "@screenplay/engine";
import * as React from "react";

import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useApp, useScript, useSession } from "../../core/hooks.ts";
import { daySidesHelp, openDelivery, type SidesSelection } from "../delivery/open.ts";
import { useCurrentPagination } from "../print/live.ts";
import { reportViews, saveText } from "./state.ts";
import "./sides.css";

const MODAL_FOCUSABLE = ':is(input,textarea,select,button):not([disabled]):not([type="hidden"])';
function FocusModalBody() {
  React.useEffect(() => {
    const dialog = document.querySelector<HTMLElement>(".modal");
    const body = dialog?.querySelector<HTMLElement>(".modal-body");
    if (!dialog || !body) return;
    const active = document.activeElement;
    if (active && body.contains(active)) return;
    if (!active || active === document.body || active === dialog || active.closest(".modal-header")) {
      body.querySelector<HTMLElement>(MODAL_FOCUSABLE)?.focus();
    }
  }, []);
  return null;
}

let LazyReportsModal: React.LazyExoticComponent<React.ComponentType> | null = null;
function ReportsModalLoader() {
  const Modal = (LazyReportsModal ??= React.lazy(() => import("./reports-modal.tsx")));
  return <React.Suspense fallback={null}><Modal /><FocusModalBody /></React.Suspense>;
}

function SidesModal({ close, props }: ModalProps<SidesSelection | undefined>) {
  const session = useSession();
  const script = useScript();
  const pagination = useCurrentPagination(script);
  const scenes = React.useMemo(() => sceneReport(script, pagination), [script, pagination]);
  const sidesHint = React.useMemo(() => daySidesHelp(app, script), [script]);
  const [chosen, setChosen] = React.useState<Set<string>>(() => new Set(props?.sides));
  const [format, setFormat] = React.useState<"fdx" | "fountain">("fdx");
  const toggle = (id: string) => setChosen((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const eighths = scenes.filter((s) => chosen.has(s.sceneId)).reduce((sum, s) => sum + s.eighths, 0);

  const [error, setError] = React.useState("");
  // A ref, not state, so a second click before the next render cannot open a second save dialog.
  const saving = React.useRef(false);
  const [busy, setBusy] = React.useState(false);

  const save = async () => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    // The writer can close this dialog and open another while the save dialog or a slow disk keeps us waiting.
    const opened = app.ui.modal;
    try {
      app.flushPending();
      const sides = sidesScript(session.script(), chosen);
      const warnings: string[] = [];
      const text = format === "fdx" ? writeFdx(sides, { warnings }) : writeFountain(sides);
      const label = format === "fdx" ? "Final Draft" : "Fountain";
      const path = await saveText("Export Sides", `${session.name} sides.${format}`, [{ name: label, extensions: [format] }], text);
      if (!path) return;
      app.toast(`Exported ${chosen.size} scene${chosen.size === 1 ? "" : "s"} to ${path.split("/").pop()}`, "success");
      if (app.ui.modal === opened) close();
    } catch (e) {
      setError(`Couldn't export the sides: ${errorMessage(e)}`);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return (
    <div>
      <p>Export editable scenes from the working draft <strong>{session.name}</strong>. {sidesHint}</p>
      <div className="reports-sides-bar">
        <button className="button" onClick={() => setChosen(new Set(scenes.map((s) => s.sceneId)))}>Select all</button>
        <button className="button" onClick={() => setChosen(new Set())}>Select none</button>
        <button className="button" disabled={busy} onClick={() => {
          try { openDelivery(app, { sides: [...chosen] }); }
          catch (e) { setError(errorMessage(e)); }
        }}>Preview actor PDF…</button>
        <span className="spacer" />
        <label className="field">
          <span>Format</span>
          <select value={format} onChange={(event) => setFormat(event.target.value as "fdx" | "fountain")}>
            <option value="fdx">Final Draft (.fdx)</option>
            <option value="fountain">Fountain (.fountain)</option>
          </select>
        </label>
      </div>
      <div className="reports-sides-list">
        {scenes.map((scene) => (
          <label key={scene.sceneId} className="reports-sides-row">
            <input type="checkbox" checked={chosen.has(scene.sceneId)} onChange={() => toggle(scene.sceneId)} aria-label={`Scene ${scene.number}`} />
            <span className="num">{scene.number}</span>
            <span>{scene.heading || "(empty heading)"}</span>
            <span className="len">{scene.length}</span>
          </label>
        ))}
        {!scenes.length ? <div className="empty-note">This script has no scenes.</div> : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
      <div className="modal-actions">
        <span style={{ marginRight: "auto", color: "var(--ink-2)" }}>
          {chosen.size} of {scenes.length} scenes selected{chosen.size ? `, about ${formatEighths(eighths)} page${eighths > 8 ? "s" : ""}` : ""}
        </span>
        <button className="button" onClick={close}>Cancel</button>
        <button className="button primary" disabled={!chosen.size || busy} onClick={() => void save()}>Export…</button>
      </div>
    </div>
  );
}

function ReturnToReport() {
  const s = useSession();
  useApp((a) => a.ui.modal);
  return reportViews.has(s) ? <button className="button" onClick={() => app.openModal("reports.main")}>Return to report</button> : null;
}

const feature: Feature = {
  id: "reports",
  status: [{ id: "reports.return", order: 85, component: ReturnToReport }],
  commands: [
    { id: "reports.open", label: "Reports…", menu: "Tools", group: "reports", run: (a) => { a.flushPending(); a.openModal("reports.main"); } },
    { id: "reports.sides", label: "Export Sides for Editing (.fdx / .fountain)…", menu: "File", group: "export", run: (a) => a.openModal("reports.sides") },
  ],
  modals: [
    { id: "reports.main", title: "Reports", width: "wide", component: ReportsModalLoader },
    { id: "reports.sides", title: "Export Sides", width: 640, component: SidesModal },
  ],
};

export default feature;
