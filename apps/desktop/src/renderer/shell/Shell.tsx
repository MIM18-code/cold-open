// The document chrome stays separate from the writing tools, so a visual redesign can reuse either.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { app, type Command } from "../core/app.ts";
import { errorMessage } from "../core/errors.ts";
import { takeEscape } from "../core/escape.ts";
import { useApp, useSession, useSessionState, useSessionValue, useSetting } from "../core/hooks.ts";
import { desktop } from "../core/platform.ts";
import { fileName } from "../core/session.ts";
import { CHANNELS } from "../../shared/api.ts";
import { formatAccelerator as formatAcceleratorForPlatform } from "../../shared/accelerator.ts";
import { inMenuOrder } from "../../shared/menu-order.ts";
import { find } from "../features/editor/find.ts";
import { backupNote, useRecoveryHealth } from "../features/file/recovery-health.ts";

// macOS draws its native tab bar over the top of the page while a window shows document tabs; styles.css makes room.
desktop.on(CHANNELS.nativeTabBar, (visible) => document.documentElement.toggleAttribute("data-native-tab-bar", visible === true));
import { ErrorBoundary } from "./ErrorBoundary.tsx";
import { MODAL_FOCUSABLE } from "./FocusModalBody.tsx";
import { useHeldFocus } from "./held-focus.ts";
import { Chevron, MenuButton } from "./MenuButton.tsx";
import { PanelPicker } from "./PanelPicker.tsx";
import { PanelTabs } from "./PanelTabs.tsx";
import { PageRoomContext } from "./PageRoomContext.ts";
import { MIN_PLAN_WIDTH, needsSceneCollapse, planWidthLimit } from "./page-room.ts";
import { inScenePlan, SCENES_BESIDE_PLAN } from "./scenes-sidebar.ts";
import { keepFocus, keepFocusFromButtons, runFromButton } from "./script-focus.ts";

export function Shell({ titleBar }: { titleBar?: ReactNode }) {
  const views = useApp((a) => a.views);
  const view = useApp((a) => a.ui.view);
  const focus = useApp((a) => !!a.ui.focusMode);
  const blocked = useApp((a) => !!a.ui.modal || a.ui.paletteOpen);
  const left = useApp((a) => a.ui.leftPanel);
  const right = useApp((a) => a.ui.rightPanel);
  const panels = useApp((a) => a.panels);
  const body = useRef<HTMLDivElement>(null);
  const [bodyWidth, setBodyWidth] = useState(window.innerWidth);
  const [leftWidth, setLeftWidth] = useState(240);
  const [rightWidth, setRightWidth] = useState(332);
  const [pageRoom, setPageRoom] = useState(0);
  const leftByHand = useApp((a) => !!a.ui.leftByHand);
  const planLimit = planWidthLimit(bodyWidth, pageRoom);
  const narrow = view === "script" && needsSceneCollapse(
    bodyWidth, Math.min(leftWidth, bodyWidth * 0.34), right ? Math.min(rightWidth, right === "plan" ? planLimit : bodyWidth * 0.34) : 0, pageRoom,
  );
  const [planScenes, setPlanScenes] = useSetting(SCENES_BESIDE_PLAN, false);
  const listsScenes = inScenePlan({ leftPanel: left, view });
  const collapsed = !!left && ((narrow && !leftByHand) || (listsScenes && !planScenes));
  useEffect(() => {
    const observer = new ResizeObserver(() => setBodyWidth(body.current!.clientWidth));
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => app.setLeftNarrow(narrow), [narrow]);
  const toggleScenes = () => {
    app.setFocusMode(false);
    if (listsScenes) {
      void setPlanScenes(focus || !planScenes);
      return;
    }
    app.togglePanel(left ?? panels.find((panel) => panel.side === "left")?.id ?? "", collapsed || !left || focus);
  };
  const active = views.find((v) => v.id === view) ?? views[0];
  const ActiveView = active?.component;
  return (
    <div className="shell" data-focus={focus}>
      <div className="shell-workspace" inert={blocked}>
        {titleBar ?? <TitleBar leftVisible={!!left && !collapsed && !focus} toggleScenes={toggleScenes} />}
        <WritingBar />
        <div className="shell-body" ref={body}>
          <SidePanel side="left" collapsed={collapsed} onWidthChange={setLeftWidth} />
          <main className="shell-main" id="main-view" aria-label={active?.title}>
            <PageRoomContext.Provider value={setPageRoom}>
              {ActiveView ? <ErrorBoundary key={active.id} name={active.title}><ActiveView /></ErrorBoundary>
                : <div className="shell-empty">No views are installed.</div>}
            </PageRoomContext.Provider>
          </main>
          <SidePanel side="right" planLimit={planLimit} onWidthChange={setRightWidth} />
        </div>
        <StatusBar />
      </div>
      <ModalHost />
      <CommandPalette />
      <Toasts />
      <div id="announcer" className="visually-hidden" role="status" />
    </div>
  );
}

function TitleBar({ leftVisible, toggleScenes }: { leftVisible: boolean; toggleScenes: () => void }) {
  const { name, dirty, partialSave, readOnly, path, opening, format } = useSessionState();
  const backup = useRecoveryHealth(useSession().id);
  const source = format === "fdx" ? "FDX" : format === "fountain" ? "Fountain" : "";
  const saved = partialSave ? "Text saved" : "Saved";
  // A narrow window shows only the first part.
  const [save, saveRest] = !path ? ["Save", " script…"] : dirty ? ["Save", source ? ` to ${source}` : " changes"] : [saved, source && ` · ${source}`];
  const saveHelp = [
    withShortcut(!path ? "Choose a name and location for this draft" : `Save changes to ${fileName(path)}`, "file.save"),
    source && "Choose File > Save As… to make a separate Cold Open copy",
    dirty && backup.state === "saved" && backupNote(backup.at),
  ].filter(Boolean).join(". ");
  const panels = useApp((a) => a.panels);
  const right = useApp((a) => a.ui.rightPanel);
  const focus = useApp((a) => !!a.ui.focusMode);
  return (
    <header className="titlebar">
      <div className="titlebar-left">
        <button className={`icon-button ${leftVisible ? "on" : ""}`} aria-label="Toggle left sidebar"
          aria-pressed={leftVisible} title={withShortcut("Scenes and navigation", "workspace.leftSidebar")} onMouseDown={keepFocus} onClick={toggleScenes}>
          <SidebarIcon side="left" />
        </button>
        <span className="titlebar-name" title={name}>{name}</span>
        {dirty ? <span className="titlebar-dot" title="Unsaved changes">•</span> : null}
        {readOnly ? <span className="titlebar-state">{opening ? "Opening…" : "Read-only"}</span> :
          <button className="save-state" data-pending={dirty || !path} data-backup={backup.state} title={saveHelp}
            onMouseDown={keepFocus} onClick={(event) => void runFromButton(event.currentTarget, "file.save")}>{save}<span className="save-rest">{saveRest}</span></button>}
      </div>
      <WritingNavigation />
      <div className="titlebar-right">
        <button
          aria-pressed={right === "tableRead" && !focus}
          className={`icon-button header-tool ${right === "tableRead" && !focus ? "on" : ""}`}
          onMouseDown={keepFocus} onClick={() => void app.runCommand("tableRead.open")}
          title={withShortcut("Table Read", "tableRead.open")}
        >Table Read</button>
        <button className="icon-button header-tool" onMouseDown={keepFocus} onClick={() => void app.runCommand("reports.open")} title="Script reports and exports" data-tool="reports">Reports</button>
        <button className="icon-button command-trigger" title={`Command Palette (${formatAccelerator("CmdOrCtrl+K")})`} aria-label={`Command Palette ${formatAccelerator("CmdOrCtrl+K")}`} onMouseDown={keepFocus} onClick={() => app.setPalette(true)}>
          <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.75" cy="6.75" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M10.4 10.4L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
        <button className="icon-button" aria-label="Settings" title={withShortcut("Settings", "workspace.settings")} onMouseDown={keepFocus} onClick={() => app.openModal("workspace.settings")}><GearIcon /></button>
        <span className="titlebar-sep" aria-hidden="true" />
        <button className={`icon-button ${right && !focus ? "on" : ""}`} aria-label="Toggle right sidebar" aria-pressed={!!right && !focus} title={withShortcut("Right sidebar", "workspace.rightSidebar")}
          onMouseDown={keepFocus} onClick={() => { app.setFocusMode(false); app.togglePanel(right ?? panels.find((p) => p.side === "right")?.id ?? ""); }}>
          <SidebarIcon side="right" />
        </button>
      </div>
    </header>
  );
}

const PLAN_VIEW_DESCRIPTIONS: Record<string, string> = {
  cards: "Arrange scenes as index cards",
  outline: "Edit sections, scenes and synopses as a list",
  storyMap: "See every scene to scale, with structure points",
  beats: "Collect story beats on a board or in a list and link them to scenes",
  storyboard: "Draw or import shots, link them to scenes and print a storyboard",
};

function useCompact(): boolean {
  // Large interface text makes the row of views wider.
  const compact = `(max-width: ${useApp((a) => a.setting("appearance.uiSize", "normal")) === "large" ? 1270 : 1180}px)`;
  const subscribe = useCallback((listener: () => void) => {
    const query = window.matchMedia(compact);
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  }, [compact]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(compact).matches);
}

/** Every view one click away, or Brainstorm, Write and a Plan menu when the window is too narrow for the row. */
function WritingNavigation() {
  const views = useApp((a) => a.views), current = useApp((a) => a.ui.view);
  const compact = useCompact();
  const plan = views.filter((v) => v.id !== "script" && v.id !== "brainstorm");
  const planning = plan.find((v) => v.id === current);
  // The view that opens takes the keyboard, not the button that opened it.
  const show = (id: string) => { if (id !== current) (document.activeElement as HTMLElement | null)?.blur(); app.setView(id); };
  const tab = (id: string, label: string, title?: string) => <button key={id} type="button" className={`view-tab ${current === id ? "on" : ""}`}
    aria-current={current === id ? "page" : undefined} title={title}
    onMouseDown={current === id ? keepFocus : undefined}
    onClick={() => id === "script" ? void app.runCommand("writing.focusScript") : show(id)}>{label}</button>;
  return <nav className="writing-navigation" aria-label="Writing workspace">
    {views.some((v) => v.id === "brainstorm") && tab("brainstorm", "Brainstorm", "Type or dictate loose ideas as notes")}
    {tab("script", "Write")}
    {compact
      ? <MenuButton className={`view-tab plan-trigger ${planning ? "on" : ""}`} menuLabel="Planning views"
          groups={[{ items: plan.map((v) => ({ id: v.id, label: v.title, hint: PLAN_VIEW_DESCRIPTIONS[v.id], checked: v.id === current, run: () => show(v.id) })) }]}>
          {planning?.title ?? "Plan"}<Chevron />
        </MenuButton>
      : plan.map((v) => tab(v.id, v.title, PLAN_VIEW_DESCRIPTIONS[v.id]))}
  </nav>;
}

function WritingBar() {
  const toolbar = useApp((a) => a.toolbarItems);
  // The tools stay mounted in every view (some of them draw over the page); the row itself shows only when it has any.
  return <div className="writingbar" role="toolbar" aria-label="Writing tools">
    {toolbar.map((item) => <ErrorBoundary key={item.id} name={item.id}><item.component /></ErrorBoundary>)}
  </div>;
}

function GearIcon() {
  // Eight teeth around a ring, drawn as strokes so it matches the other title bar icons.
  return <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
    <circle cx="8" cy="8" r="4.6" /><circle cx="8" cy="8" r="1.6" />
    {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => <path key={angle} d="M8 3.4V1.4" strokeWidth="2" transform={`rotate(${angle} 8 8)`} />)}
  </svg>;
}

function SidebarIcon({ side }: { side: "left" | "right" }) {
  return <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true">
    <rect x="0.75" y="0.75" width="14.5" height="12.5" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <rect x={side === "left" ? 2.5 : 10} y="2.5" width="3.5" height="9" rx="1" fill="currentColor" />
  </svg>;
}

function SidePanel({ side, collapsed = false, planLimit, onWidthChange }: {
  planLimit?: number;
  side: "left" | "right";
  collapsed?: boolean;
  onWidthChange: (width: number) => void;
}) {
  const panels = useApp((a) => a.panels.filter((p) => p.side === side));
  const current = useApp((a) => side === "left" ? a.ui.leftPanel : a.ui.rightPanel);
  const plan = current === "plan" && planLimit !== undefined;
  const min = plan ? MIN_PLAN_WIDTH : 180, max = plan ? planLimit : 460;
  const initial = plan ? 420 : side === "left" ? 240 : 332;
  const [stored, setStored] = useSetting<number>(`workspace.${plan ? "plan" : side}Width`, initial);
  // Keep the writer's preferred width across temporary window constraints.
  const [preferred, setPreferred] = useState(stored);
  const width = Math.max(min, Math.min(max, Number(preferred) || initial));
  const drag = useRef<{ x: number; width: number } | null>(null);
  useEffect(() => { onWidthChange(width); }, [width, onWidthChange]);
  useLayoutEffect(() => { drag.current = null; setPreferred(stored); }, [stored, plan]);
  const resize = (value: number, save = false) => {
    const next = Math.max(min, Math.min(max, value));
    if (width === next) return;
    setPreferred(next);
    if (save) setStored(next);
  };
  const panel = panels.find((p) => p.id === current);
  const alone = useSessionValue((session) => panel?.standsAlone?.(session) ?? false);
  if (!panel) return null;
  const Panel = panel.component;
  return <aside hidden={collapsed} className={`sidepanel sidepanel-${side}`} aria-label={`${side} sidebar`} style={{ width: plan ? width : `min(${width}px, 34vw)` }}>
    <div className={`panel-resize panel-resize-${side}`} role="separator" aria-label={`Resize ${side} sidebar`} aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
      onDoubleClick={() => { setPreferred(initial); setStored(initial); }}
      onKeyDown={(e) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) { e.preventDefault(); resize(e.key === "Home" ? min : e.key === "End" ? max : width + (e.key === "ArrowRight" ? 12 : -12) * (side === "left" ? 1 : -1), true); } }}
      onPointerDown={(e) => { if (e.button !== 0) return; drag.current = { x: e.clientX, width }; e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault(); }}
      onPointerMove={(e) => { if (drag.current) resize(drag.current.width + (e.clientX - drag.current.x) * (side === "left" ? 1 : -1)); }}
      onPointerUp={(e) => { if (!drag.current) return; drag.current = null; setStored(preferred); e.currentTarget.releasePointerCapture(e.pointerId); }}
      onPointerCancel={() => { drag.current = null; setPreferred(stored); }} />
    {alone ? null : side === "right" ? <PanelPicker panels={panels} current={panel} />
      : panels.length > 1 ? <PanelTabs panels={panels} current={panel.id} side={side} />
        : <div className="sidepanel-title">{panel.title}</div>}
    <div className="sidepanel-body" id={`panel-${side}`} role={alone ? undefined : "tabpanel"} aria-label={alone ? undefined : panel.title}><ErrorBoundary key={panel.id} name={panel.title}><Panel /></ErrorBoundary></div>
  </aside>;
}

function StatusBar() {
  const items = useApp((a) => a.statusItems);
  return <footer className="statusbar" onMouseDown={keepFocusFromButtons}>{items.map((item) => (
    <div className="statusbar-item" key={item.id}>
      <ErrorBoundary name={item.id}><item.component /></ErrorBoundary>
    </div>
  ))}</footer>;
}

/** Keep Tab inside a dialog; background chrome is inert while it is open. */
function useDialogFocus(ref: RefObject<HTMLDivElement | null>, open: boolean, close: () => void, screen?: number) {
  const onClose = useRef(close); onClose.current = close;
  // Noted while rendering, because an autoFocus field in the dialog takes the focus before any effect runs.
  const previous = useRef<Element | null>(null), wasOpen = useRef(false);
  if (open !== wasOpen.current) { wasOpen.current = open; if (open) previous.current = document.activeElement; }
  // `screen` changes when one dialog takes the place of another.
  useLayoutEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      if (at !== ref.current && ref.current?.contains(at)) return;
      // The header's Close button comes first in the DOM; landing there means Return or Space dismisses the dialog.
      (ref.current?.querySelector<HTMLElement>(`.modal-body ${MODAL_FOCUSABLE}`) ?? ref.current?.querySelector<HTMLElement>(MODAL_FOCUSABLE))?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, ref, screen]);
  useLayoutEffect(() => {
    if (!open) return;
    const from = previous.current as HTMLElement | null;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.isComposing) return;
        event.preventDefault(); event.stopPropagation();
        if (!takeEscape(event.target)) onClose.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href],[tabindex="0"]') ?? []).filter((e) => e.getClientRects().length > 0);
      const first = items[0], last = items.at(-1);
      if (!first) { event.preventDefault(); ref.current?.focus(); return; }
      if (event.shiftKey && (document.activeElement === first || !ref.current?.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !ref.current?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    const dialog = ref.current;
    return () => {
      window.removeEventListener("keydown", onKey, true);
      requestAnimationFrame(() => {
        // Put focus back only if it fell out with the dialog. A command run from the dialog (Find from the palette)
        // may already have focused its own field, and pulling focus back would send typing into the script.
        const now = document.activeElement;
        if (now && now !== document.body && !dialog?.contains(now)) return;
        if (from?.isConnected && !from.closest("[inert], .editor-pm")) from.focus();
        // The script had it, or the control that did is gone.
        if (!document.activeElement || document.activeElement === document.body) app.editor?.focus();
      });
    };
  }, [open, ref]);
}

/** Close on a click that both starts and ends on the backdrop, so dragging a text selection out of a field keeps the dialog. */
function useBackdropDismiss(close: () => void) {
  const pressed = useRef(false);
  return {
    onMouseDown: (event: ReactMouseEvent) => { pressed.current = event.target === event.currentTarget; },
    onClick: (event: ReactMouseEvent) => { if (pressed.current && event.target === event.currentTarget) close(); pressed.current = false; },
  };
}

function ModalHost() {
  const modal = useApp((a) => a.ui.modal);
  const defs = useApp((a) => a.modals);
  const def = modal && defs.find((m) => m.id === modal.id);
  const ref = useRef<HTMLDivElement>(null);
  const dismissRef = useRef<(() => void) | null>(null);
  // An answer from a native prompt can arrive after a different dialog opened.
  const close = () => { if (app.ui.modal === modal) app.closeModal(); };
  const requestClose = () => (dismissRef.current ?? close)();
  useDialogFocus(ref, !!def, requestClose, modal?.key);
  useHeldFocus(ref, { open: !!def, dialog: true, screen: modal?.key });
  const dismiss = useBackdropDismiss(requestClose);
  if (!modal || !def) return null;
  const Body = def.component;
  const title = typeof def.title === "function" ? def.title(modal.props) : def.title;
  const style = def.width === "wide" ? { width: "min(1200px, calc(100vw - 48px))" } : { width: `min(${def.width ?? 560}px, calc(100vw - 48px))` };
  return <div className="modal-backdrop" {...dismiss}>
    <div ref={ref} className="modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} style={style}>
      <div className="modal-header"><h2>{title}</h2><button className="icon-button" aria-label="Close" onClick={requestClose}>×</button></div>
      <div className="modal-body"><ErrorBoundary key={modal.id} name={title}><Body key={modal.key} close={close} dismissRef={dismissRef} props={modal.props} /></ErrorBoundary></div>
    </div>
  </div>;
}

const nothingToDo: Record<string, string> = {
  "editor.undo": "Nothing to undo.",
  "editor.redo": "Nothing to redo.",
  "locations.back": "No earlier location to go back to.",
  "locations.forward": "No later location to go forward to.",
  "tableRead.stop": "Table Read is not playing.",
  "tableRead.toggle": "Table Read is not playing.",
};
function unavailableReason(command: Command): string {
  if (app.session.opening) return `${fileName(app.session.opening)} is still opening.`;
  if (app.session.readOnly) return "This script is read-only.";
  if (nothingToDo[command.id]) return nothingToDo[command.id]!;
  if (!app.editor || app.ui.view !== "script") return "Open the Write view first.";
  if (command.id === "editor.findNext" || command.id === "editor.findPrevious") return "Use Find first.";
  if (command.id === "draftFormat.run") return "Close any active text field or wait for formatting to finish.";
  if (command.id === "scenes.rewrite") return "Place the cursor in a scene that hasn't been omitted.";
  return "Not available right now.";
}
// Menu names describe the result. These additional search terms describe the task that led the writer here.
const commandTerms: Record<string, string> = {
  "file.open": "import script screenplay final draft fdx fountain",
  "file.importEditor": "import screenplay script highland fade in fadein celtx osf open screenplay format",
  "file.saveAs": "save a copy duplicate screenplay master cold open",
  "file.exportFdx": "save as final draft",
  "file.exportFountain": "save as fountain",
  "print.exportPdf": "save as pdf make print script screenplay",
  "delivery.sides": "make export sides for actor character scene pdf booklet",
  "reports.sides": "make editable scene sides final draft",
  "backlot.handoff": "send to backlot connect production schedule shoot day handoff",
  "phone.open": "pair iphone connect phone",
  "reference.open": "side by side split compare read reference script",
  "rhymes.find": "rhyme rhyming dictionary lyrics song poem music",
  "personal.wordGoal": "writing goal target sprint session progress count timer words",
  "scenes.rewrite": "blank page pop out fresh start replace scene",
  "tableRead.open": "listen voices show panel sidebar",
  "localFeatures.open": "listen",
};

/** Mounted afresh each time, so the last search is never still in the field when typing starts. */
function CommandPalette() {
  return useApp((a) => a.ui.paletteOpen) ? <PaletteDialog /> : null;
}

function PaletteDialog() {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [hint, setHint] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Snapshot availability before palette input takes focus; commands continue to be rechecked on execution.
  // Unlike the old palette, disabled actions stay searchable and explain why they cannot run.
  const commands = useMemo(() => {
    const shown = app.commands.filter((c) => !c.hidden);
    // A panel with a command of the same name (Table Read) is listed once.
    const twice = (c: Command) => c.id.startsWith("panel.") && shown.some((other) => other !== c && other.label === c.label);
    return inMenuOrder(shown.filter((c) => !twice(c))).map((command) => ({ command, available: !command.enabled || command.enabled(app) }));
  }, []);
  const matches = useMemo(() => {
    const wanted = query.trim().toLowerCase(), words = wanted.split(/\s+/);
    // A command named by what was typed comes before one found by its menu or a search term.
    const rank = ({ command }: (typeof commands)[number]) => {
      const label = command.label.toLowerCase();
      return label === wanted ? -1 : label.startsWith(wanted) ? 0 : words.every((word) => label.includes(word)) ? 1 : 2;
    };
    return commands.filter(({ command }) => {
      const name = `${command.menu ?? ""} ${command.label} ${command.id.startsWith("panel.") ? "show panel sidebar" : ""}`.toLowerCase();
      // Search terms match from the start of a word: "print" is not in "sprint".
      const terms = ` ${commandTerms[command.id] ?? ""}`;
      return words.every((word) => name.includes(word) || terms.includes(` ${word}`));
    }).sort((a, b) => rank(a) - rank(b));
  }, [commands, query]);
  const selected = Math.min(index, Math.max(0, matches.length - 1));
  useDialogFocus(ref, true, () => app.setPalette(false));
  const dismiss = useBackdropDismiss(() => app.setPalette(false));
  // Before the next key can land in the script. useDialogFocus has noted where the caret was.
  useLayoutEffect(() => input.current?.focus(), []);
  useEffect(() => { list.current?.children[selected]?.scrollIntoView({ block: "nearest" }); }, [selected]);
  const choose = (item: (typeof matches)[number] | undefined) => {
    if (!item) return;
    if (!item.available) { setHint(unavailableReason(item.command)); return; }
    app.setPalette(false);
    requestAnimationFrame(() => { app.editor?.focus(); void app.runCommand(item.command.id); });
  };
  // The magnifying glass also reads as a search of the script, so a word no command knows can be looked for there.
  const words = matches.length || app.session.opening ? "" : query.trim();
  const findInScript = () => {
    app.setPalette(false);
    app.setView("script");
    requestAnimationFrame(() => { find.show(false); find.update({ query: words, scope: "all" }); });
  };
  return <div className="modal-backdrop palette-backdrop" {...dismiss}>
    <div ref={ref} className="palette" role="dialog" aria-modal="true" aria-label="Command Palette">
      <input ref={input} value={query} placeholder="Type a command" aria-label="Command" role="combobox" aria-expanded="true" aria-controls="command-options" aria-activedescendant={matches.length || words ? `command-${selected}` : undefined} autoComplete="off"
        onChange={(event) => { setQuery(event.target.value); setIndex(0); setHint(""); }} onKeyDown={(event) => {
          if (event.isDefaultPrevented() || event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown") { event.preventDefault(); setIndex(Math.min(selected + 1, Math.max(0, matches.length - 1))); }
          else if (event.key === "ArrowUp") { event.preventDefault(); setIndex(Math.max(selected - 1, 0)); }
          else if (event.key === "Enter") { event.preventDefault(); if (words) findInScript(); else choose(matches[selected]); }
        }} />
      <ul ref={list} id="command-options" role="listbox" aria-label="Commands">
        {matches.map((item, i) => <li id={`command-${i}`} role="option" aria-selected={i === selected} aria-disabled={!item.available} key={item.command.id}
          className={`${i === selected ? "on" : ""} ${!item.available ? "palette-unavailable" : ""}`}
          onMouseEnter={() => setIndex(i)} onMouseDown={(event) => { event.preventDefault(); choose(item); }}>
          <span>{item.command.menu ? <span className="palette-menu">{item.command.id === "workspace.settings" && desktop.platform === "darwin" ? "Cold Open" : item.command.menu} ›</span> : null}{item.command.label}{!item.available ? " · unavailable" : ""}</span>
          {item.command.accelerator ? <kbd>{formatAccelerator(item.command.accelerator)}</kbd> : null}
        </li>)}
        {words ? <li id="command-0" role="option" aria-selected className="on" onMouseDown={(event) => { event.preventDefault(); findInScript(); }}>
          <span>Find “{words}” in script</span>
        </li> : !matches.length && <li className="palette-none" role="presentation">No matching command</li>}
      </ul>
      {hint && <p className="palette-reason" role="status">{hint}</p>}
    </div>
  </div>;
}

export function formatAccelerator(accelerator: string): string {
  const mac = desktop.platform === "darwin" || (desktop.platform === "browser" && typeof navigator !== "undefined" && navigator.platform.startsWith("Mac"));
  return formatAcceleratorForPlatform(accelerator, mac);
}
function Toasts() {
  const toasts = useApp((a) => a.ui.toasts.filter((toast) => !a.toastWaits(toast)));
  // Where the keyboard was before it came to a message, and where it goes back to when the message has been answered.
  const from = useRef<Element | null>(null);
  const answer = (button: HTMLElement, id: number, run?: () => unknown) => {
    const held = document.activeElement === button;
    app.dismissToast(id);
    void (async () => run?.())().catch((error) => app.toast(errorMessage(error), "error"));
    if (held) requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      if (from.current instanceof HTMLElement && from.current.isConnected && !from.current.closest(".editor-pm")) from.current.focus();
      if (!document.activeElement || document.activeElement === document.body) app.editor?.focus();
    });
  };
  const release = (event: { currentTarget: HTMLElement }, id: number) => { if (!event.currentTarget.matches(":hover, :focus-within")) app.holdToast(id, false); };
  const notices = toasts.filter((toast) => toast.kind !== "error"), errors = toasts.filter((toast) => toast.kind === "error");
  const item = (toast: (typeof toasts)[number]) => <div key={toast.id} className={`toast toast-${toast.kind}`}
    onMouseDown={keepFocus} onMouseEnter={() => app.holdToast(toast.id, true)} onMouseLeave={(event) => release(event, toast.id)}
    onFocus={(event) => { app.holdToast(toast.id, true); if (!(event.relatedTarget as Element | null)?.closest(".toast")) from.current = event.relatedTarget as Element | null; }}
    onBlur={(event) => release(event, toast.id)}>
    <span className="toast-message">{toast.message}</span>
    {toast.action && <button className="toast-action" onClick={(event) => answer(event.currentTarget, toast.id, toast.action!.run)}>{toast.action.label}</button>}
    <button className="toast-close" aria-label={toast.action?.close?.label ?? "Dismiss message"} title={toast.action?.close?.label ?? "Dismiss"}
      onClick={(event) => answer(event.currentTarget, toast.id, toast.action?.close?.run)}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    </button>
  </div>;
  // Errors interrupt the screen reader; other messages wait for a pause. Both stacks share the same spot on screen.
  return <div className="toasts">
    <div className="toast-stack" aria-live="assertive">{errors.map(item)}</div>
    <div className="toast-stack" aria-live="polite">{notices.map(item)}</div>
  </div>;
}

function withShortcut(label: string, commandId: string): string {
  const accelerator = app.commands.find((command) => command.id === commandId)?.accelerator;
  return accelerator ? `${label} (${formatAccelerator(accelerator)})` : label;
}
