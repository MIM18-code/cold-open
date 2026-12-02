/** Narrow, testable boundary around macOS's native document tabs. */
export interface TabWindow {
  isDestroyed(): boolean;
  addTabbedWindow(window: TabWindow): void;
  selectNextTab(): void;
  selectPreviousTab(): void;
  toggleTabBar(): void;
  mergeAllWindows(): void;
  moveTabToNewWindow(): void;
}
export type TabAction = "next" | "previous" | "toggle" | "merge" | "detach";
export function attachDocumentTab(platform: string, parent: TabWindow | null | undefined, child: TabWindow): boolean {
  if (platform !== "darwin" || !parent || parent === child || parent.isDestroyed() || child.isDestroyed()) return false;
  parent.addTabbedWindow(child);
  return true;
}
export function performTabAction(platform: string, window: TabWindow | null | undefined, action: unknown): void {
  if (platform !== "darwin" || !window || window.isDestroyed()) return;
  switch (action) {
    case "next": window.selectNextTab(); break;
    case "previous": window.selectPreviousTab(); break;
    case "toggle": window.toggleTabBar(); break;
    case "merge": window.mergeAllWindows(); break;
    case "detach": window.moveTabToNewWindow(); break;
    default: throw new Error("Unknown document tab action.");
  }
}

/** What AppKit says about a window's tabs, read by native/window-tabs. */
export interface NativeTabState { tabs: number; barVisible: boolean }

/**
 * AppKit's answer to "does this window show a tab bar?", from the native add-on in native/window-tabs, or undefined
 * when it can't load (another platform, or a development checkout that hasn't built it). It sees what TabGroups
 * can't: tabs dragged between windows by hand, and a Show Tab Bar choice restored from an earlier session.
 */
export function loadNativeTabState(path: string): ((window: { getNativeWindowHandle(): Buffer }) => NativeTabState | null) | undefined {
  try {
    const module = { exports: {} as { tabState?: (handle: Buffer) => NativeTabState | null } };
    process.dlopen(module, path);
    const read = module.exports.tabState;
    return read ? (window) => read(window.getNativeWindowHandle()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which windows share a native tab bar, so each window can leave room for it. macOS draws the bar over the top of the
 * page and Electron reports nothing about it, so when the native add-on can't load, this follows the app's own tab actions: a group shows its bar while
 * it holds two or more tabs. Show / Hide Tab Bar acts only on a window with one tab, and AppKit applies the choice
 * to every lone window, new ones included, so that choice is one flag for the app. A tab dragged between windows by
 * hand isn't seen. Nor is a choice AppKit restores from an earlier session: the app can't read it, so with one
 * restored, the tracker stays the opposite way round until the app restarts without it.
 */
export class TabGroups {
  private readonly groupOf = new Map<number, number>();
  private shownAlone = false;
  private nextGroup = 1;

  private readonly changed: (windows: number[]) => void;

  /** `changed` gets the windows whose bar may have appeared or gone. */
  constructor(changed: (windows: number[]) => void) { this.changed = changed; }

  add(window: number): void { this.groupOf.set(window, this.nextGroup++); }

  visible(window: number): boolean {
    const group = this.groupOf.get(window);
    return group !== undefined && (this.shownAlone || this.members(group).length > 1);
  }

  attach(parent: number, child: number): void {
    const group = this.groupOf.get(parent);
    if (group === undefined || !this.groupOf.has(child)) return;
    const old = this.groupOf.get(child)!;
    this.groupOf.set(child, group);
    this.changed([...this.members(group), ...this.members(old)]);
  }

  /** Merge All Windows: every window with the tabbing identifier joins one group. */
  merge(windows: number[]): void {
    const known = windows.filter((window) => this.groupOf.has(window));
    if (!known.length) return;
    const group = this.groupOf.get(known[0]!)!;
    for (const window of known) this.groupOf.set(window, group);
    this.changed(known);
  }

  /** Move Tab to New Window. */
  detach(window: number): void {
    const group = this.groupOf.get(window);
    if (group === undefined) return;
    this.groupOf.set(window, this.nextGroup++);
    this.changed([window, ...this.members(group)]);
  }

  /** Show / Hide Tab Bar, which does nothing to a window holding two or more tabs. */
  toggle(window: number): void {
    const group = this.groupOf.get(window);
    if (group === undefined || this.members(group).length !== 1) return;
    this.shownAlone = !this.shownAlone;
    this.changed([...this.groupOf.keys()]);
  }

  remove(window: number): void {
    const group = this.groupOf.get(window);
    if (group === undefined) return;
    this.groupOf.delete(window);
    this.changed(this.members(group));
  }

  private members(group: number): number[] {
    return [...this.groupOf].filter(([, g]) => g === group).map(([window]) => window);
  }
}
