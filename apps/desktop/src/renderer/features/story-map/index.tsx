import { lazy, Suspense } from "react";
import type { App, Feature } from "../../core/app.ts";
import type { EditorBridge } from "../../core/editor-bridge.ts";
import { setLastCaret } from "./caret.ts";

const StoryMapView = lazy(() => import("./view.tsx"));

function StoryMapLoader() {
  return <Suspense fallback={null}><StoryMapView /></Suspense>;
}

function watchCaret(app: App): void {
  let editor: EditorBridge | null = null;
  let offSelection: (() => void) | undefined;
  const track = () => {
    if (app.editor === editor) return;
    offSelection?.();
    editor = app.editor;
    offSelection = undefined;
    if (!editor) return;
    const note = () => {
      const paragraphId = editor?.currentParagraphId();
      if (paragraphId) setLastCaret({ session: app.session, paragraphId });
    };
    note();
    offSelection = editor.onSelectionChange(note);
  };
  track();
  app.subscribe(track);
  app.onSession(() => { setLastCaret(null); });
}

const feature: Feature = {
  id: "story-map",
  views: [{ id: "storyMap", title: "Story Map", order: 3, component: StoryMapLoader }],
  activate: watchCaret,
};

export default feature;
