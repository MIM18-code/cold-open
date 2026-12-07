import { lazy, Suspense, useEffect } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";

const MODAL_FOCUSABLE = ':is(input,textarea,select,button):not([disabled]):not([type="hidden"])';
function FocusModalBody() {
  useEffect(() => {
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

const ProductionPanel = lazy(() => import("./production-panel.tsx").then((m) => ({ default: m.ProductionPanel })));
const Bridge = lazy(() => import("./bridge-modal.tsx"));

function ProductionPanelLoader() {
  return <Suspense fallback={null}><ProductionPanel /></Suspense>;
}

function BridgeLoader(props: ModalProps) {
  return <Suspense fallback={null}><Bridge {...props} /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "backlot-handoff",
  panels: [{ id: "backlot.productionChanges", title: "Production changes", side: "right", order: 85, component: ProductionPanelLoader }],
  commands: [{ id: "backlot.handoff", label: "Review Draft in Backlot…", menu: "File", group: "export", enabled: (a) => !a.session.readOnly, run: (a) => a.openModal("backlot.handoff") }],
  modals: [{ id: "backlot.handoff", title: "Backlot production handoff", width: 900, component: BridgeLoader }],
};

export default feature;
