import { lazy, Suspense } from "react";
import type { Feature } from "../../core/app.ts";
import { Sketch } from "./sketch.tsx";
import "./storyboard.css";

const Board = lazy(() => import("./view.tsx"));
function Storyboard() {
  return <Suspense fallback={null}><Board /></Suspense>;
}

const feature: Feature = {
  id: "storyboard",
  views: [{ id: "storyboard", title: "Storyboard", order: 60, component: Storyboard }],
  modals: [{ id: "storyboard.sketch", title: "Draw the shot", width: 800, component: Sketch }],
};
export default feature;
