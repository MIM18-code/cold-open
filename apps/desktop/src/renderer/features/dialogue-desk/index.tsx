import { lazy, Suspense, useEffect, useRef } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";
import { onEscape } from "../../core/escape.ts";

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

/** Steps back out of what Escape would leave first (an open speech, a search). False lets Escape close the window. */
export type EscapeStep = { current: ((target: EventTarget | null) => boolean) | null };

function DialogueDeskLoader({ props }: ModalProps<{ character?: string } | undefined>) {
  const escape: EscapeStep = useRef(null);
  useEffect(() => onEscape((target) => escape.current?.(target) ?? false), []);
  return <Suspense fallback={null}><DialogueDesk initial={props?.character} escape={escape} /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "dialogue-desk",
  commands: [{ id: "dialogue.review", label: "Edit Character Dialogue…", menu: "Tools", group: "dialogue", run: (a) => { a.flushPending(); a.openModal("dialogue.review"); } }],
  modals: [{ id: "dialogue.review", title: "Edit Character Dialogue", width: 880, component: DialogueDeskLoader }],
};

export default feature;
