// Checks on values the page hands to the main process. The page is the app's own interface, but a page that has
// been tampered with can send anything, so what it sends is read as data.
import { MENUS, type MenuCommand, type MenuName } from "../shared/api.ts";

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
    ["proofread"],
    ["listen"],
    ["dictation"],
    ["ai"],
    ["production"],
    ["settings"],
    ["help"],
  ],
};

/** Partition and stably sort commands for one menu into ordered sections (separators go between sections). */
export function orderMenuSections(menu: MenuName, list: readonly MenuCommand[]): MenuCommand[][] {
  const layout = MENU_SECTIONS[menu];
  const lookup = new Map<string, { section: number; rank: number }>();
  layout.forEach((groups, section) => groups.forEach((group, rank) => lookup.set(group, { section, rank })));
  const known: { command: MenuCommand; rank: number; index: number }[][] = layout.map(() => []);
  const unknown = new Map<string, MenuCommand[]>();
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
  const sections: MenuCommand[][] = [];
  for (const entries of known) {
    if (!entries.length) continue;
    entries.sort((a, b) => a.rank - b.rank || a.index - b.index);
    sections.push(entries.map((entry) => entry.command));
  }
  for (const bucket of unknown.values()) sections.push(bucket);
  return sections;
}

/** An address the system browser may open: http or https with a host. */
export function isWebUrl(url: unknown): url is string {
  // The "//" is required of the text itself: the URL parser accepts "https:example.com" and supplies it.
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
  try { return !!new URL(url).hostname; } catch { return false; }
}

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** The menu commands in what the page sent, with anything malformed left out. */
export function menuCommands(value: unknown): MenuCommand[] {
  if (!Array.isArray(value)) return [];
  const out: MenuCommand[] = [];
  for (const entry of value.slice(0, 2000)) {
    if (!entry || typeof entry !== "object") continue;
    const { id, label, menu, accelerator, group, enabled, checked } = entry as Record<string, unknown>;
    if (!text(id, 200) || !text(label, 200) || !(MENUS as readonly unknown[]).includes(menu)) continue;
    out.push({
      id, label, menu: menu as MenuCommand["menu"],
      ...(text(accelerator, 100) ? { accelerator } : {}),
      ...(text(group, 100) ? { group } : {}),
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      ...(typeof checked === "boolean" ? { checked } : {}),
    });
  }
  return out;
}

/** Fixed failed-open message built solely from the file name main knows for the window. */
export function openFailedMessage(fileName: string): string {
  return `Couldn't open ${fileName}. It may be damaged, or not a script Cold Open can read.`;
}

export interface ErrorWindowCandidate {
  id: number;
  focused: boolean;
  opening: boolean;
  closing: boolean;
}

/** Pick a settled window to show a failed-open error in, skipping the sender and any window still opening or closing. */
export function pickErrorRecipient(
  senderId: number,
  windows: readonly ErrorWindowCandidate[],
  openerId?: number,
): number | null {
  const settled = windows.filter((w) => w.id !== senderId && !w.opening && !w.closing);
  return (openerId !== undefined ? settled.find((w) => w.id === openerId) : undefined)?.id
    ?? settled.find((w) => w.focused)?.id
    ?? settled[0]?.id
    ?? null;
}
