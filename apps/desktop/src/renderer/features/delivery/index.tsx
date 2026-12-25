import { lazy, Suspense } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";
import { FocusModalBody } from "../../shell/FocusModalBody.tsx";
import { openDelivery, type SidesSelection } from "./open.ts";

const DeliveryModal = lazy(() => import("./modal.tsx"));

function DeliveryModalLoader({ props }: ModalProps<SidesSelection | undefined>) {
  return <Suspense fallback={null}><DeliveryModal selection={props} /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "delivery",
  commands: [{
    id: "delivery.open",
    label: "Watermarked PDF…",
    menu: "File",
    group: "export",
    run: (a) => openDelivery(a),
  }, {
    id: "delivery.sides",
    label: "Actor Sides PDF…",
    menu: "File",
    group: "export",
    run: (a) => openDelivery(a, { sides: [] }),
  }],
  modals: [{ id: "delivery.main", title: "Watermarked PDF and Sides", width: "wide", component: DeliveryModalLoader }],
};

export default feature;
