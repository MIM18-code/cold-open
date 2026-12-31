// The order of each application menu. The main process builds the menus from it, and the shortcut list follows it.
import { MENUS, type MenuName } from "./api.ts";

/**
 * Explicit group order per application menu. Each inner array is one section separated from its neighbors
 * by a divider; groups in the same section stay in the listed order with no divider between them. Any
 * command in a group not listed here appends after the listed sections, grouped stably by its own group.
 */
export const MENU_SECTIONS: Record<MenuName, readonly (readonly string[])[]> = {
  File: [
    ["new", "files", "template", "open"],
    ["save"],
    ["export-pdf", "export-primary", "export"],
    ["title-page", "print"],
    ["collab"],
    ["reveal"],
  ],
  Edit: [
    ["undo"],
    ["paste-modes"],
    ["selection"],
    ["find"],
    ["review"],
    ["ai"],
  ],
  Format: [
    ["elements"],
    ["more-elements"],
    ["marks"],
    ["draft"],
    ["layout"],
  ],
  View: [
    ["views", "planning"],
    ["sidebars"],
    ["panels-left"],
    ["panels-right"],
    ["workspace-presets"],
    ["writing"],
    ["zoom"],
    ["production"],
    ["navigate", "locations"],
    ["focus"],
    ["tabs"],
  ],
  Script: [
    ["navigate"],
    ["numbering"],
    ["structure"],
    ["dialogue"],
    ["characters"],
  ],
  Production: [
    ["revisions"],
    ["locking"],
    ["conflicts"],
  ],
  Tools: [
    ["palette"],
    ["reports"],
    ["rewrite"],
    ["dialogue"],
    ["proofread"],
    ["listen"],
    ["dictation"],
    ["ai"],
    ["production"],
    ["settings"],
  ],
  Help: [
    ["guide"],
    ["shortcuts", "errors"],
  ],
};

/** Groups that open from one item: useful to have, too many to list in the menu itself. */
export const SUBMENUS: Partial<Record<MenuName, Record<string, string>>> = {
  View: { "panels-left": "Left Sidebar", "panels-right": "Right Sidebar", "workspace-presets": "Window Layout", focus: "Move To", zoom: "Zoom" },
  Format: { "more-elements": "More Elements" },
};

/** Partition and stably sort commands for one menu into ordered sections (separators go between sections). */
export function orderMenuSections<T extends { group?: string }>(menu: MenuName, list: readonly T[]): T[][] {
  const layout = MENU_SECTIONS[menu];
  const lookup = new Map<string, { section: number; rank: number }>();
  layout.forEach((groups, section) => groups.forEach((group, rank) => lookup.set(group, { section, rank })));
  const known: { command: T; rank: number; index: number }[][] = layout.map(() => []);
  const unknown = new Map<string, T[]>();
  list.forEach((command, index) => {
    const slot = command.group ? lookup.get(command.group) : undefined;
    if (slot) {
      known[slot.section]!.push({ command, rank: slot.rank, index });
      return;
    }
    const key = command.group ?? "";
    let bucket = unknown.get(key);
    if (!bucket) { bucket = []; unknown.set(key, bucket); }
    bucket.push(command);
  });
  const sections: T[][] = [];
  for (const entries of known) {
    if (!entries.length) continue;
    entries.sort((a, b) => a.rank - b.rank || a.index - b.index);
    sections.push(entries.map((entry) => entry.command));
  }
  for (const bucket of unknown.values()) sections.push(bucket);
  return sections;
}

/** Commands in the order the menus list them, with the ones no menu lists last. */
export function inMenuOrder<T extends { menu?: MenuName; group?: string }>(commands: readonly T[]): T[] {
  return [...MENUS.flatMap((menu) => orderMenuSections(menu, commands.filter((command) => command.menu === menu)).flat()), ...commands.filter((command) => !command.menu)];
}
