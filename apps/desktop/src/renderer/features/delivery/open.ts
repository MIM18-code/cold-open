import { backlotChanges, productionSnapshot, type Script } from "@screenplay/engine";
import { sessionBaseline } from "../backlot/baseline.ts";
import { currentPagination } from "../print/live.ts";
import type { App } from "../../core/app.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";

/** `character` preselects a speaking character and the scenes they speak in. */
export type SidesSelection = { sides: string[]; character?: string };
export function daySidesHelp(app: App, script: Script) {
  const last = sessionBaseline(app.session);
  if (!last) return ""; // Not a script that goes to Backlot.
  const help = "For shoot-day sides, check the approved draft in Backlot, then open Call sheets and choose Make sides.";
  const changes = backlotChanges(last, productionSnapshot(script, currentPagination(app, script)));
  return changes.scenes.length ? "This script differs from the last draft sent to Backlot. " + help : help;
}

/** An empty selection still opens the actor picker. No selection opens the full screenplay. */
export function openDelivery(app: App, selection?: SidesSelection) {
  app.flushPending();
  resolveSceneNumbersForDelivery(app.session);
  app.openModal("delivery.main", selection);
}
