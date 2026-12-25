import { lazy, Suspense, useEffect, useRef } from "react";
import type { Feature, ModalProps } from "../../core/app.ts";
import { onEscape } from "../../core/escape.ts";
import { FocusModalBody } from "../../shell/FocusModalBody.tsx";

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
