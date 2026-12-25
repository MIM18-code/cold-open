import { useEffect } from "react";

export const MODAL_FOCUSABLE = ':is(input,textarea,select,button):not([disabled]):not([type="hidden"])';

/** Goes after a lazy modal inside its Suspense: the shell picks a dialog's first focus before the body has loaded. */
export function FocusModalBody() {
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
