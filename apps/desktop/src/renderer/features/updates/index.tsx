// "Update available": a quiet status bar item, its dialog, and the setting. The main process does the checking.
import { useEffect, useState, useSyncExternalStore } from "react";

import { AUTOMATIC_UPDATES, HOMEBREW_UPGRADE, UPDATES, type UpdateCheckResult, type UpdateNotice, type UpdateState } from "../../../shared/channels/updates.ts";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { useSetting } from "../../core/hooks.ts";
import { desktop, messageBox } from "../../core/platform.ts";
import "./updates.css";

let state: UpdateState = { current: "", update: null };
const listeners = new Set<() => void>();
const setState = (next: UpdateState) => { state = next; for (const listener of listeners) listener(); };
const useUpdateState = () => useSyncExternalStore((onChange) => { listeners.add(onChange); return () => listeners.delete(onChange); }, () => state);

async function checkNow(): Promise<void> {
  const result = await desktop.invoke<UpdateCheckResult>(UPDATES.check);
  if (result.status === "available") app.openModal("updates.available", result);
  else if (result.status === "current") {
    await messageBox({ type: "info", message: "You’re up to date.", detail: `Cold Open ${result.current} is the newest version.`, buttons: ["OK"] });
  } else {
    await messageBox({ type: "warning", message: "Couldn’t check for updates.", detail: "Check your internet connection and try again.", buttons: ["OK"] });
  }
}

function UpdateStatus() {
  const { current, update } = useUpdateState();
  const [automatic] = useSetting(AUTOMATIC_UPDATES, true);
  if (!update || !automatic) return null;
  return <button title={`Cold Open ${update.label}`} onClick={() => app.openModal("updates.available", { current, update })}>Update available</button>;
}

function UpdateDialog({ close, props }: ModalProps<UpdateState | undefined>) {
  const known = useUpdateState();
  // What was found when the dialog opened: skipping the version clears the shared state while it is still up.
  const [{ current, update }] = useState(props ?? known);
  const [copied, setCopied] = useState(false);
  if (!update) return <p>Cold Open {current} is the newest version found.</p>;
  const download = async () => { await desktop.invoke(UPDATES.openDownload); close(); };
  const copy = async () => {
    await navigator.clipboard.writeText(HOMEBREW_UPGRADE);
    setCopied(true);
  };
  return <div className="updates-dialog">
    <p className="updates-version">Cold Open {update.label} is available. You have {current}.</p>
    {update.title ? <p>{update.title}</p> : null}
    {update.homebrew ? <>
      <p id="updates-homebrew">Update with Homebrew by running this in Terminal:</p>
      <div className="updates-command">
        <code aria-labelledby="updates-homebrew">{HOMEBREW_UPGRADE}</code>
        <button type="button" className="button" onClick={() => void copy().catch(() => app.toast("Couldn’t copy. Select the command and press ⌘C.", "error"))}>{copied ? "Copied" : "Copy"}</button>
      </div>
      <span className="visually-hidden" role="status">{copied ? "Copied" : ""}</span>
    </> : null}
    <div className="modal-actions">
      <button type="button" className="button updates-skip" onClick={() => void desktop.invoke(UPDATES.skip, update.version).then(close)}>Skip this version</button>
      <button type="button" className="button" onClick={close}>Later</button>
      <button type="button" className={`button ${update.homebrew ? "" : "primary"}`} autoFocus={!update.homebrew} onClick={() => void download()}>Download</button>
    </div>
  </div>;
}

function UpdateSettings() {
  const { current } = useUpdateState();
  const [automatic, setAutomatic] = useSetting(AUTOMATIC_UPDATES, true);
  const [checking, setChecking] = useState(false);
  useEffect(() => { void refresh(); }, []);
  return <div>
    <label className="field"><span><input type="checkbox" checked={automatic} onChange={(e) => setAutomatic(e.target.checked)} /> Check for updates automatically</span></label>
    <p>You have Cold Open {current}.</p>
    <button className="button" disabled={checking} onClick={() => { setChecking(true); void checkNow().finally(() => setChecking(false)); }}>{checking ? "Checking…" : "Check now"}</button>
  </div>;
}

const refresh = () => desktop.invoke<UpdateState>(UPDATES.state).then(setState, () => undefined);

// Releases are for the Mac. The Mac's own menu item sits under About (main/index.ts), so this command has no menu.
const feature: Feature = desktop.platform !== "darwin" ? { id: "updates" } : {
  id: "updates",
  commands: [{ id: "updates.check", label: "Check for Updates…", run: checkNow }],
  modals: [{ id: "updates.available", title: "Update Available", width: 460, component: UpdateDialog }],
  status: [{ id: "updates", order: 97, component: UpdateStatus }],
  settings: [{ id: "updates", title: "Updates", order: 61, component: UpdateSettings }],
  activate() {
    void refresh();
    return desktop.on(UPDATES.changed, (update) => setState({ ...state, update: update as UpdateNotice | null }));
  },
};
export default feature;
