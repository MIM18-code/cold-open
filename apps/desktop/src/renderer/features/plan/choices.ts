// Both the planning view's header and the right sidebar use this list. Keep the choice on this Mac.
import type { App } from "../../core/app.ts";

export const PLAN_VIEW = "workspace.planView";
export const plans = ["cards", "outline", "beats", "storyboard"] as const;

export function showBesideScript(app: App, view: string) {
  void app.setSetting(PLAN_VIEW, view);
  app.togglePanel("plan", true);
}
