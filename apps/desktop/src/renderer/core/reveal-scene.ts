import { app } from "./app.ts";
import { requestReveal } from "./reveal.ts";

/**
 * Show a scene in the script view, switching to it first when another view is showing. There is no editor in the
 * other views: the one the switch mounts opens on the scene (reveal.ts).
 */
export function revealScene(paragraphId: string, offset?: number): void {
  if (!app.views.some((view) => view.id === "script")) return;
  if (!app.editor) requestReveal(app.session, { paragraphId, ...(offset === undefined ? {} : { offset }) });
  if (app.ui.view !== "script") app.setView("script");
  app.editor?.revealParagraph(paragraphId, offset === undefined ? { select: true } : { select: true, offset });
}
