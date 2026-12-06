import { lazy, Suspense, useEffect } from "react";
import type { Feature } from "../../core/app.ts";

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

const DialogueDesk = lazy(() => import("./modal.tsx"));

function DialogueDeskLoader() {
  return <Suspense fallback={null}><DialogueDesk /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "dialogue-desk",
  commands: [{ id: "dialogue.review", label: "Edit Character Dialogue…", menu: "Tools", group: "rewrite", run: (a) => { a.flushPending(); a.openModal("dialogue.review"); } }],
  modals: [{ id: "dialogue.review", title: "Character dialogue review", width: 920, component: DialogueDeskLoader }],
};

export default feature;
