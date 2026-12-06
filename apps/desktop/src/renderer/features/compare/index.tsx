// Tools > Compare Drafts: pick an earlier draft (.screenplay, .fdx or .fountain) and see what changed in the open script,
// grouped by scene. Optionally mark the changes in the script editor.
import { lazy, Suspense, useEffect } from "react";
import type { Feature } from "../../core/app.ts";
import { clearHighlights, clearLastResult, forgetDetachedEditor, highlighted } from "./state.ts";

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

const CompareModal = lazy(() => import("./modal.tsx"));

function CompareModalLoader() {
  return <Suspense fallback={null}><CompareModal /><FocusModalBody /></Suspense>;
}

const feature: Feature = {
  id: "compare",
  commands: [
    { id: "compare.open", label: "Compare Drafts…", menu: "Tools", group: "reports", run: (a) => a.openModal("compare.main") },
    { id: "compare.clear", label: "Clear Compare Highlights", menu: "Tools", group: "reports", enabled: highlighted, run: () => clearHighlights() },
  ],
  modals: [{ id: "compare.main", title: "Compare Drafts", width: "wide", component: CompareModalLoader }],
  activate(a) {
    // Highlights belong to the document they were made for.
    const offSession = a.onSession(() => {
      clearLastResult();
      if (highlighted()) clearHighlights();
    });
    // Forget an editor that is gone, rather than keep it alive.
    const offEditor = a.subscribe(() => { forgetDetachedEditor(); });
    return () => { offSession(); offEditor(); };
  },
};

export default feature;
