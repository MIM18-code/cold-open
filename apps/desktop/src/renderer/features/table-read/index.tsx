import * as React from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { FocusModalBody } from "../../shell/FocusModalBody.tsx";
import { followCues } from "./cast-store.ts";
import { LookingForVoices } from "./looking.tsx";
import { currentPlayback, getReader, runSessionReset } from "./runtime.ts";
import { openVoiceSettings, useVoiceDownload } from "./voice-download.ts";
import "./shared.css";

export { getReader };

let LazyReaderPanel: React.LazyExoticComponent<React.ComponentType> | null = null;
function ReaderPanelLoader() {
  const Panel = (LazyReaderPanel ??= React.lazy(() => import("./panel.tsx")));
  return <React.Suspense fallback={<div className="reader-loading"><LookingForVoices /></div>}><Panel /></React.Suspense>;
}

let LazyVoiceDesign: React.LazyExoticComponent<React.ComponentType<ModalProps>> | null = null;
function VoiceDesignLoader(props: ModalProps) {
  const Modal = (LazyVoiceDesign ??= React.lazy(() => import("./voice-design.tsx").then((m) => ({ default: m.VoiceDesign }))));
  return <React.Suspense fallback={null}><Modal {...props} /><FocusModalBody /></React.Suspense>;
}

let LazyRestoreReview: React.LazyExoticComponent<React.ComponentType<ModalProps>> | null = null;
function RestoreReviewLoader(props: ModalProps) {
  const Modal = (LazyRestoreReview ??= React.lazy(() => import("./persistence.tsx").then((m) => ({ default: m.RestoreReview }))));
  return <React.Suspense fallback={null}><Modal {...props} /><FocusModalBody /></React.Suspense>;
}

function ReaderStatusItem() {
  const p = getReader();
  React.useSyncExternalStore(p.subscribe, p.snapshot);
  const stateLabel = p.state === "loading" ? "Loading" : p.state === "playing" ? "Playing" : "Paused";
  return p.active ? <button className="reader-status-button" onClick={() => { app.setFocusMode(false); app.togglePanel("tableRead", true); }}>● Table Read · {stateLabel}</button> : null;
}

function VoiceDownloadStatus() {
  const { busy, progress } = useVoiceDownload();
  const percent = progress?.totalBytes ? ` ${Math.floor(progress.completedBytes / progress.totalBytes * 100)}%` : "";
  return busy ? <button className="reader-status-button" onClick={openVoiceSettings}>Downloading voice…{percent}</button> : null;
}

const feature: Feature = {
  id: "tableRead",
  panels: [{ id: "tableRead", title: "Table Read", side: "right", order: 10, component: ReaderPanelLoader }],
  modals: [
    { id: "tableRead.voiceDesign", title: "Design a Voice", width: 520, component: VoiceDesignLoader },
    { id: "tableRead.restore", title: "Attach Table Read", width: 620, component: RestoreReviewLoader },
  ],
  commands: [
    { id: "tableRead.open", label: "Table Read", menu: "Tools", group: "listen", accelerator: "CmdOrCtrl+Shift+L", run: () => {
      if (app.ui.rightPanel === "tableRead" && !app.ui.focusMode) { app.togglePanel("tableRead"); return; }
      app.setFocusMode(false);
      app.setView("script");
      app.togglePanel("tableRead", true);
    } },
    { id: "tableRead.stop", label: "Stop Table Read", menu: "Tools", group: "listen", inDialogs: true, enabled: () => getReader().active, run: () => getReader().stop() },
    { id: "tableRead.toggle", label: "Pause / Resume Table Read", menu: "Tools", group: "listen", accelerator: "CmdOrCtrl+Shift+Space", inDialogs: true, enabled: () => getReader().active, run: () => { const p = getReader(); p.state === "paused" ? p.resume() : p.pause(); } },
  ],
  status: [{ id: "tableRead.status", order: 90, component: ReaderStatusItem }, { id: "tableRead.download", order: 91, component: VoiceDownloadStatus }],
  activate(a) {
    let off = () => {};
    const watch = () => {
      off();
      const body = a.session.doc.body;
      const changed = () => currentPlayback()?.markEdited();
      body.observe(changed);
      const unfollow = followCues(a.session);
      off = () => { body.unobserve(changed); unfollow(); };
    };
    let active = false;
    getReader().subscribe(() => { if (getReader().active !== active) { active = !active; a.refreshMenu(); } });
    window.addEventListener("beforeunload", () => currentPlayback()?.close());
    navigator.mediaDevices?.addEventListener("devicechange", () => currentPlayback()?.outputChanged());
    watch();
    a.onSession(() => {
      currentPlayback()?.replaceDocument();
      runSessionReset();
      watch();
    });
  },
};

export default feature;
