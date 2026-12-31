// Cards and Outline are the scene list themselves, so the Scenes sidebar steps aside there unless asked for. In a window
// too narrow for the page beside it, the left sidebar steps aside in Write too.
import type { App } from "../core/app.ts";

export const SCENES_BESIDE_PLAN = "workspace.scenesBesidePlan";

type Ui = Pick<App["ui"], "leftPanel" | "view" | "leftNarrow" | "leftByHand">;
export const inScenePlan = (ui: Ui): boolean => ui.leftPanel === "navigator" && (ui.view === "cards" || ui.view === "outline");
export const scenesAside = (a: Pick<App, "ui" | "setting">): boolean =>
  (inScenePlan(a.ui) && !a.setting(SCENES_BESIDE_PLAN, false)) || (!!a.ui.leftPanel && !!a.ui.leftNarrow && !a.ui.leftByHand);

/** Show or hide the left sidebar from a command. A sidebar that stepped aside counts as hidden. */
export function toggleLeftPanel(a: App, id: string, show?: boolean): void {
  const reveal = show ?? (a.ui.leftPanel !== id || scenesAside(a));
  if (id === "navigator" && inScenePlan({ leftPanel: id, view: a.ui.view })) {
    if (reveal) a.togglePanel(id, true);
    void a.setSetting(SCENES_BESIDE_PLAN, reveal);
  } else a.togglePanel(id, reveal);
}
