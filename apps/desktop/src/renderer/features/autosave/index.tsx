import { useSyncExternalStore } from "react";
import { app, type Feature } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { isDesktop } from "../../core/platform.ts";
import { autosaveNative } from "../file/index.tsx";
import type { DocumentSession } from "../../core/session.ts";
interface State {
    busy: boolean;
    error: string;
    at: number;
}
const empty: State = { busy: false, error: "", at: 0 }, states = new WeakMap<DocumentSession, State>(), listeners = new Set<() => void>();
function update(s: DocumentSession, value: State) { states.set(s, value); for (const fn of listeners)
    fn(); }
const conflict = "This file changed outside Cold Open, so autosave paused. Choose Review file conflict… to save a copy or reload the file.";
const incomplete = "Autosave is paused because some co-writer changes haven’t arrived. To save the script without them, choose Save.";
function autosaveError(e: unknown): string {
    const message = errorMessage(e);
    return message.includes("FILE_CHANGED:") ? conflict : message;
}
async function run() { const s = app.session, previous = states.get(s) ?? empty; if (previous.busy)
    return; update(s, { ...previous, busy: true }); try {
    const saved = await autosaveNative();
    update(s, { busy: false, error: saved === "paused" ? incomplete : "", at: saved === true ? Date.now() : previous.at });
}
catch (e) {
    update(s, { ...previous, busy: false, error: autosaveError(e) });
} }
function Status() { const s = useSession(), state = useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => states.get(s) ?? empty); return state.error ? <button className="button" title={state.error} onClick={() => app.openModal("workspace.settings", { section: "autosave" })}>{state.error === conflict || state.error === incomplete ? "Autosave paused · review" : "Autosave failed · review"}</button> : null; }
function Settings() {
  const [enabled, setEnabled] = useSetting("file.nativeAutosave", false);
  const s = useSession();
  const { format, path, dirty, readOnly } = useSessionState();
  const state = useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => states.get(s) ?? empty);
  if (!isDesktop) return <p>Autosave and recovery copies are available in Cold Open on Mac. Choose File &gt; Save to download your work.</p>;
  const needsCopy = format !== "screenplay" || !path;
  return <div>
    <label className="check"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /><span>Save changes every 30 seconds<small>For Cold Open files that have been saved once. Final Draft and Fountain files are saved when you choose Save.</small></span></label>
    <p>After a crash, unsaved work is under File &gt; Recover Unsaved Scripts…</p>
    {state.at > 0 && !needsCopy && <p>Last autosave · {new Date(state.at).toLocaleTimeString()}</p>}
    {state.error && <p role="alert">{state.error}</p>}
    {needsCopy ? <button className="button" disabled={readOnly || state.busy} onClick={() => void app.runCommand("file.saveAs")}>
      {path ? "Save a Cold Open copy…" : "Save script…"}
    </button> : <>
      <button className="button" disabled={state.busy || readOnly || !dirty} onClick={() => void run()}>{state.error ? "Retry autosave" : "Save changes now"}</button>
      {state.error === conflict ? <button className="button" disabled={readOnly || state.busy} onClick={() => void app.runCommand("file.save")}>Review file conflict…</button>
        : state.error && <button className="button" disabled={readOnly || state.busy} onClick={() => void app.runCommand("file.saveAs")}>Save a copy…</button>}
    </>}
  </div>;
}
const feature: Feature = { id: "native-autosave", settings: [{ id: "autosave", title: "Autosave", order: 19, component: Settings }], status: [{ id: "autosave.status", order: 2, component: Status }], activate(a) { // Only a file conflict needs a decision first. A disk that was full or asleep may be fine by the next try.
        const timer = setInterval(() => { const state = states.get(a.session); if (a.setting("file.nativeAutosave", false) && state?.error !== conflict && !state?.busy)
        void run(); }, 30000);
        // A save by hand that leaves the script clean has dealt with whatever paused autosave, so it starts again.
        const watch = (s: DocumentSession) => s.onState(() => { const state = states.get(s); if (state?.error && !s.dirty)
            update(s, { ...state, error: "" }); });
        let offState = watch(a.session);
        const offSession = a.onSession((s) => { offState(); offState = watch(s); });
        return () => { clearInterval(timer); offState(); offSession(); }; } };
export default feature;
