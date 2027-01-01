// The menu a right-click opens on text, as in other Mac apps: corrections for a misspelled word, Look Up, then Cut, Copy,
// Paste and Select All. A page that answers the click itself (a name in Characters, a proofreading mark) cancels it, and
// then this never hears of it.
import { type BrowserWindow, type ContextMenuParams, Menu, type MenuItemConstructorOptions } from "electron";

type MenuParams = Pick<ContextMenuParams, "isEditable" | "selectionText" | "editFlags" | "misspelledWord" | "dictionarySuggestions" | "formControlType">;
type Contents = Pick<Electron.WebContents, "cut" | "copy" | "paste" | "selectAll" | "replaceMisspelling" | "showDefinitionForSelection"> & { session: Pick<Electron.Session, "addWordToSpellCheckerDictionary"> };

export function textMenu(contents: Contents, { isEditable, selectionText, editFlags, misspelledWord, dictionarySuggestions, formControlType }: MenuParams): MenuItemConstructorOptions[] {
  const separator = { type: "separator" as const }, selected = selectionText.trim();
  const copy: MenuItemConstructorOptions = { label: "Copy", enabled: editFlags.canCopy, click: () => contents.copy() };
  // The Mac's dictionary and thesaurus.
  const lookUp: MenuItemConstructorOptions[] = selected && selected.length <= 60 && !/[\n\t]/.test(selected)
    ? [{ label: `Look Up “${selected}”`, click: () => contents.showDefinitionForSelection() }, separator] : [];
  if (!isEditable) return selected ? [...lookUp, copy] : [];
  // The script has marks and a menu of its own, which know the names in it.
  const spelling: MenuItemConstructorOptions[] = misspelledWord && formControlType !== "none" ? [
    ...(dictionarySuggestions.length ? dictionarySuggestions.slice(0, 5).map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) })) : [{ label: "No suggestions", enabled: false }]),
    separator, { label: "Learn Spelling", click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord) }, separator,
  ] : [];
  return [
    ...spelling, ...lookUp,
    // These send the page the same events as the Edit menu, so the script editor's own cut and paste run.
    { label: "Cut", enabled: editFlags.canCut, click: () => contents.cut() },
    copy,
    { label: "Paste", enabled: editFlags.canPaste, click: () => contents.paste() },
    separator,
    { label: "Select All", enabled: editFlags.canSelectAll, click: () => contents.selectAll() },
  ];
}

export function attachContextMenu(window: BrowserWindow): void {
  window.webContents.on("context-menu", (_event, params) => {
    const items = textMenu(window.webContents, params);
    if (items.length) Menu.buildFromTemplate(items).popup({ window });
  });
}
