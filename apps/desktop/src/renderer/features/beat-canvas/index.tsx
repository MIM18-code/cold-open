// Beats: story ideas that are not scenes yet, as cards on a free board or as a list. One view shows both; the
// writer's choice is remembered. The board used to be a view of its own, "beatCanvas", and still opens by that name.
import { lazy, Suspense } from "react";
import type { Feature } from "../../core/app.ts";
import { MODE_SETTING } from "./model.ts";
import "./roadmap.css";

const BeatsView = lazy(() => import("./view.tsx"));

function BeatsViewLoader() {
  return <Suspense fallback={null}><BeatsView /></Suspense>;
}

const feature: Feature = {
  id: "beat-canvas",
  views: [{
    id: "beats", title: "Beats", order: 40, component: BeatsViewLoader,
    aliases: {
      beatCanvas: {
        label: "Beats Board",
        open(a) {
          if (a.ui.focusMode) a.setFocusMode(false);
          void a.setSetting(MODE_SETTING, "board");
        },
      },
    },
  }],
};

export default feature;
