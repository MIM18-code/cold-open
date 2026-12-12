import { lazy, Suspense, useEffect } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";
import { openDelivery, type SidesSelection } from "./open.ts";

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

const DeliveryModal = lazy(() => import("./modal.tsx"));

function DeliveryModalLoader({ props }: ModalProps<SidesSelection | undefined>) {
  return <Suspense fallback={null}><DeliveryModal selection={props} /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "delivery",
  commands: [{
    id: "delivery.open",
    label: "Delivery PDF with Watermarks…",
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
  modals: [{ id: "delivery.main", title: "Preview delivery PDF / sides", width: "wide", component: DeliveryModalLoader }],
};

export default feature;
