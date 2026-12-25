// Tools > Compare Drafts: pick an earlier draft (.screenplay, .fdx or .fountain) and see what changed in the open script,
// grouped by scene. Optionally mark the changes in the script editor.
import { lazy, Suspense } from "react";
import type { Feature } from "../../core/app.ts";
import { FocusModalBody } from "../../shell/FocusModalBody.tsx";
import { clearHighlights, clearLastResult, forgetDetachedEditor, highlighted } from "./state.ts";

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
    a.onSession(() => {
      clearLastResult();
      if (highlighted()) clearHighlights();
    });
    // Forget an editor that is gone, rather than keep it alive.
    a.subscribe(() => { forgetDetachedEditor(); });
  },
};

export default feature;
