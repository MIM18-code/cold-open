import { lazy, Suspense } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";
import { FocusModalBody } from "../../shell/FocusModalBody.tsx";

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
  panels: [{ id: "backlot.productionChanges", title: "Production Changes", side: "right", order: 85, component: ProductionPanelLoader }],
  commands: [{ id: "backlot.handoff", label: "Review Draft in Backlot…", menu: "File", group: "export", enabled: (a) => !a.session.readOnly, run: (a) => a.openModal("backlot.handoff") }],
  modals: [{ id: "backlot.handoff", title: "Review Draft in Backlot", width: 900, component: BridgeLoader }],
};

export default feature;
