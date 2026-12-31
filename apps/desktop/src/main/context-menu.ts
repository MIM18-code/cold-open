// The menu a right-click opens on text: Cut, Copy, Paste and Select All, as in other Mac apps. A page that answers the
// click itself (a name in Characters, a proofreading mark) cancels it, and then this never hears of it.
import { type BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";

export function attachContextMenu(window: BrowserWindow): void {
  const contents = window.webContents;
  contents.on("context-menu", (_event, { isEditable, selectionText, editFlags }) => {
    const copy: MenuItemConstructorOptions = { label: "Copy", enabled: editFlags.canCopy, click: () => contents.copy() };
    // These send the page the same events as the Edit menu, so the script editor's own cut and paste run.
    const items = isEditable ? [
      { label: "Cut", enabled: editFlags.canCut, click: () => contents.cut() },
      copy,
      { label: "Paste", enabled: editFlags.canPaste, click: () => contents.paste() },
      { type: "separator" as const },
      { label: "Select All", enabled: editFlags.canSelectAll, click: () => contents.selectAll() },
    ] : selectionText.trim() ? [copy] : [];
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
}
