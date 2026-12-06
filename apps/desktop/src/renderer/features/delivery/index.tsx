import { lazy, Suspense, useEffect } from "react";
import type { Feature } from "../../core/app.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";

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

function DeliveryModalLoader() {
  return <Suspense fallback={null}><DeliveryModal /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "delivery",
  commands: [{
    id: "delivery.open",
    label: "Delivery PDF, Watermarks and Actor Sides…",
    menu: "File",
    group: "export",
    run: (a) => {
      a.flushPending();
      resolveSceneNumbersForDelivery(a.session);
      a.openModal("delivery.main");
    },
  }],
  modals: [{ id: "delivery.main", title: "Preview delivery PDF / sides", width: "wide", component: DeliveryModalLoader }],
};

export default feature;
