import { useEffect, useRef } from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useApp } from "../../core/hooks.ts";
function Activity({ close }: ModalProps) {
  const entries = useApp((a) => a.activity), empty = !entries.length;
  const closeButton = useRef<HTMLButtonElement>(null);
  // Return closes the dialog. It never clears errors nobody has read.
  useEffect(() => closeButton.current?.focus(), [empty]);
  return (
    <div className="roadmap-dialog">
      {entries.map((e) => (
        <article key={e.id}>
          <small>
            {new Date(e.at).toLocaleString()} · {e.count} occurrence{e.count === 1 ? "" : "s"}
          </small>
          <pre tabIndex={0} style={{ whiteSpace: "pre-wrap" }}>
            {e.message}
          </pre>
        </article>
      ))}
      {empty && <p>No recent errors.</p>}
      <div className="modal-actions">
        {!empty && <button className="button" onClick={() => app.clearActivity()}>
          Clear recent errors
        </button>}
        <button className="button" onClick={() => app.openModal("workspace.settings")}>
          Settings…
        </button>
        <button ref={closeButton} className="button" onClick={close}>
          Close
        </button>
      </div>
    </div>
  );
}
function Indicator() {
  const count = useApp((a) => a.activity.length);
  return count ? (
    <button className="button" onClick={() => app.openModal("activity.history")}>
      {count} recent error{count === 1 ? "" : "s"}
    </button>
  ) : null;
}
const feature: Feature = {
  id: "activity",
  commands: [
    { id: "activity.open", label: "Recent Errors…", menu: "Help", group: "errors", run: (a) => a.openModal("activity.history") },
  ],
  modals: [{ id: "activity.history", title: "Recent Errors", width: 720, component: Activity }],
  status: [{ id: "activity.status", order: 98, component: Indicator }],
};
export default feature;
