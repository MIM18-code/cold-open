import { lazy, Suspense } from "react";
import type { Feature } from "../../core/app.ts";
import "./roadmap.css";

const CanvasView = lazy(() => import("./view.tsx"));

function CanvasViewLoader() {
  return <Suspense fallback={null}><CanvasView /></Suspense>;
}

const feature: Feature = {
  id: "beat-canvas",
  views: [{ id: "beatCanvas", title: "Canvas", order: 45, component: CanvasViewLoader }],
  activate(a) {
    let lastView = a.ui.view;
    return a.subscribe(() => {
      const current = a.ui.view;
      if (current !== lastView) {
        lastView = current;
        if (current === "beatCanvas" && a.ui.focusMode) a.setFocusMode(false);
      }
    });
  },
};

export default feature;
