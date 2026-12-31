import type { castChanges } from "@screenplay/engine";
import type { ImportOptions, PlanRow, ProductionReviewRow } from "../../../shared/channels/backlot.ts";

const eighths = (n: number) => { const whole = Math.floor(n / 8), rest = n % 8; return whole && rest ? `${whole} ${rest}/8` : whole ? `${whole}` : `${rest}/8`; };
const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const names = (value: unknown) => list(value).join(", ");
const sceneKey = (row: PlanRow) => row.sceneId || row.number;

/** Backlot's import plan in a writer's words, one group per kind of change, in the order a reviewer reads them. */
export function planGroups(plan: Record<string, unknown>, castMode: ImportOptions["castMode"]): { key: string; title: string; rows: string[]; counted?: boolean }[] {
  const titles: [string, string][] = [
    ["added", "New scenes"],
    ["removed", "Scenes missing from this draft (they stay active unless you omit them)"],
    ["omit", "Scenes to omit"],
    ["restored", "Omitted scenes coming back"],
    ["renumbered", "Renumbered scenes"],
    ["headingChanged", "Changed headings"],
    ["textChanged", "Scenes whose text changed"],
    ["pagesChanged", "Changed page counts"],
    ["castApplied", "Cast changes Backlot will make"],
    ["castAdded", "Scenes with new speaking cast"],
    ["castRemoved",
      castMode === "sync" ? "Cast the draft drops (Backlot removes them)" :
      castMode === "none" ? "Cast the draft no longer lists (kept, because cast assignments are left unchanged)" :
      "Cast the draft no longer lists (kept, because Cast updates only adds)"],
    ["castIgnored", "Names Backlot leaves out of the cast"],
    ["elementsRemoved", "Breakdown elements removed"],
    ["occurrencesChanged", "Breakdown elements that moved scenes"],
    ["synopsisMayBeStale", "Synopses that may be out of date"],
    ["matched", "Scenes matched to existing production scenes"],
    ["baselined", "Scenes recorded for the first time, so later sends can show text changes"],
    ["kept", "Unchanged scenes"],
  ];
  const entries = (key: string): PlanRow[] => Array.isArray(plan[key]) ? plan[key] : [];
  const added = new Set(entries("added").map(sceneKey));
  const additions = new Map(entries("castAdded").map(row => [sceneKey(row), list(row.castAdded)]));
  const removals = new Map(entries("castRemoved").map(row => [sceneKey(row), list(row.castRemoved)]));
  return titles.flatMap(([key, title]) => {
    let rows = entries(key);
    if (key === "castApplied") {
      // The additions and removals below already show these changes. Keep any extra
      // decisions, including cast from a mention and changes to a split scene.
      rows = rows.filter(row => list(row.castAdded).some(name => !additions.get(sceneKey(row))?.includes(name))
        || list(row.castRemoved).some(name => !removals.get(sceneKey(row))?.includes(name)));
    }
    if (!rows.length) return [];
    if (key === "castAdded") {
      const roles = new Set([...additions.values()].flat()), scenes = additions.size;
      const count = `${roles.size} ${roles.size === 1 ? "role" : "roles"} across ${scenes} ${scenes === 1 ? "scene" : "scenes"}`;
      const existing = rows.filter(row => !added.has(sceneKey(row)));
      return [{ key, title: count + (castMode === "none" ? " (cast left unchanged)" : ""), counted: true,
        rows: existing.length ? existing.map(row => describe(key, row)) : [[...roles].join(", ")] }];
    }
    return [{ key, title, rows: rows.map(row => describe(key, row)) }];
  });
}

function describe(key: string, row: PlanRow): string {
  const scene = [row.number, row.heading].filter(Boolean).join(" · ") || "Scene";
  const pages = row.pagesChanged as { from: number; to: number } | undefined;
  const detail =
    key === "headingChanged" && row.previousHeading ? `was ${row.previousHeading}` :
    key === "renumbered" && row.previousNumber ? `was ${row.previousNumber}` :
    key === "pagesChanged" && pages ? `${eighths(pages.from)} → ${eighths(pages.to)} pages` :
    key === "added" ? names(row.characterNames) || names(row.castAdded) :
    key === "castAdded" || key === "castApplied" || key === "castRemoved" ?
      [key !== "castRemoved" && names(row.castAdded) && `+ ${names(row.castAdded)}`,
        key !== "castAdded" && names(row.castRemoved) && `− ${names(row.castRemoved)}`].filter(Boolean).join("; ") :
    key === "castIgnored" ? names(row.ignoredNames) :
    key === "elementsRemoved" || key === "occurrencesChanged" ? names(row.elements) : "";
  return detail ? `${scene}: ${detail}` : scene;
}

/** Who came into a scene, left it or changed how they are in it, one line for each kind. */
export function castLines(changes: ReturnType<typeof castChanges>): string[] {
  const lines = new Map<string, string[]>();
  for (const { name, from, to } of changes) {
    const said =
      to === "speaks" ? from === "silent" ? "Characters who now have a line" : "Characters added" :
      to === "silent" ? from === "speaks" ? "Characters now without a line" : "Characters added without a line" :
      to === "absent" ? "Characters marked not in the scene" :
      from === "absent" ? "Characters no longer marked not in the scene" :
      from === "silent" ? "Characters without a line removed" : "Characters removed";
    lines.set(said, [...lines.get(said) ?? [], name]);
  }
  return [...lines].map(([said, names]) => `${said}: ${names.join(", ")}`);
}

const numbers = (list: string[]) => list.filter(Boolean).join(", ");

/**
 * Backlot's own review of the changed scenes (productionReview), for the handoff dialog. Issued days are named by the
 * numbers Backlot gives (issuedNumbers), so a split part on an issued day goes by its own number.
 */
export function productionReviewGroup(rows: ProductionReviewRow[]): { title: string; rows: string[] } {
  if (!rows.length) return { title: "Checked by Backlot: no changed scene is scheduled.", rows: [] };
  return { title: "Checked by Backlot: changed scenes that are scheduled or on a day with an issued call sheet", rows: rows.map(row => {
    const scene = [row.number, row.heading].filter(Boolean).join(" · ") || "Scene";
    const issued = numbers(row.issuedNumbers);
    const day = issued ? `${issued} ${row.issuedNumbers.filter(Boolean).length === 1 ? "is" : "are"} on a day with an issued call sheet` : row.issuedCallSheet ? "on a day with an issued call sheet" : "";
    const days = row.days?.map(d => d.label + (d.status === "issued" ? " · issued call sheet" : d.status === "draft" ? " · draft call sheet" : " · no call sheet"));
    if (days?.length) return [scene, ...days, ...(issued ? ["Issued for " + issued] : [])].join(" · ");
    return `${scene}: scheduled${day ? `; ${day}` : ""}`;
  }) };
}

/** Where the production panel's schedule flags came from (INTEROP.md 6). */
export const PRODUCTION_SOURCE_LABELS = {
  live: "Live from Backlot",
  service: "From Backlot on this Mac",
  file: "From the Backlot project file (update Backlot for live updates)",
  closed: "From the Backlot project file (Backlot isn’t running)",
} as const;

/** The label for a production-state reply that has flags. */
export function productionSourceLabel(result: { source: "service" } | { source: "file"; closed?: true }): string {
  return result.source === "file" && result.closed ? PRODUCTION_SOURCE_LABELS.closed : PRODUCTION_SOURCE_LABELS[result.source];
}

/** The panel's note when Backlot's live list was cut to fit the session's presence. */
export function partialListNote(shown: number, total: number | undefined): string {
  return total === undefined ? "Backlot sent part of the list." : `Backlot sent part of the list (${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} ${total === 1 ? "scene" : "scenes"}).`;
}

/** "as of 18:04", for flags kept from earlier in the session while Backlot is closed. */
export function asOf(time: Date): string {
  return `as of ${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}
