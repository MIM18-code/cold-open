import * as React from "react";
import { app, type Feature, type ModalProps } from "../../core/app.ts";
import { currentPlayback, getReader, runSessionReset } from "./runtime.ts";
import "./shared.css";

export { getReader };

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

let LazyReaderPanel: React.LazyExoticComponent<React.ComponentType> | null = null;
function ReaderPanelLoader() {
  const Panel = (LazyReaderPanel ??= React.lazy(() => import("./panel.tsx")));
  return <React.Suspense fallback={null}><Panel /></React.Suspense>;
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

const feature: Feature = {
  id: "tableRead",
  panels: [{ id: "tableRead", title: "Listen", side: "right", order: 10, component: ReaderPanelLoader }],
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
    { id: "tableRead.stop", label: "Stop Table Read", menu: "Tools", group: "listen", run: () => getReader().stop() },
    { id: "tableRead.toggle", label: "Pause / Resume Table Read", menu: "Tools", group: "listen", accelerator: "CmdOrCtrl+Shift+Space", enabled: () => getReader().active, run: () => { const p = getReader(); p.state === "paused" ? p.resume() : p.pause(); } },
  ],
  status: [{ id: "tableRead.status", order: 90, component: ReaderStatusItem }],
  activate(a) {
    let off = () => {};
    const watch = () => {
      off();
      const body = a.session.doc.body;
      const changed = () => currentPlayback()?.markEdited();
      body.observe(changed);
      off = () => body.unobserve(changed);
    };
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
