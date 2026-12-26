import type { PanelDef } from "../core/app.ts";

/** Headings for the panel menu, in the order they are used on a draft. A panel not listed here goes under "More". */
const GROUPS: [label: string, ids: string[]][] = [
  ["Write", ["rewrite", "reference", "plan", "rhymes", "dictation"]],
  ["Review", ["proofread", "trackChanges", "tableRead", "assistant"]],
  ["Production", ["breakdown", "backlot.productionChanges"]],
  ["Share", ["collab", "phone", "aiApps"]],
];

export function groupPanels(panels: readonly PanelDef[]): { label: string; panels: PanelDef[] }[] {
  const listed = new Set(GROUPS.flatMap(([, ids]) => ids));
  return [
    ...GROUPS.map(([label, ids]) => ({ label, panels: ids.flatMap((id) => panels.filter((panel) => panel.id === id)) })),
    { label: "More", panels: panels.filter((panel) => !listed.has(panel.id)) },
  ].filter((group) => group.panels.length);
}
