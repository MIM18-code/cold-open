// Window-level commands: the command palette, switching views, showing panels, appearance, and the Settings window.
import { useEffect, useRef, useState } from "react";

import { app, type Command, type Feature, type ModalProps } from "../../core/app.ts";
import { useApp, useSetting } from "../../core/hooks.ts";
import { scenesAside, toggleLeftPanel } from "../../shell/scenes-sidebar.ts";

import { pageFor, settingsPages } from "./settings-pages.ts";

export function applyTheme(theme: string) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

function AppearanceSettings() {
  const [theme, setTheme] = useSetting("appearance.theme", "system");
  return (
    <label className="field">
      <span>Theme</span>
      <select value={theme} onChange={(event) => (setTheme(event.target.value), applyTheme(event.target.value))}>
        <option value="system">Match the system</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}

function SettingsModal({ props }: ModalProps<{ section?: string } | undefined>) {
  const sections = useApp((a) => a.settingsSections);
  const pages = settingsPages(sections);
  const [current, setCurrent] = useState(() => pageFor(pages, props?.section)?.id);
  const page = pages.find((p) => p.id === current) ?? pages[0];
  const body = useRef<HTMLDivElement>(null);
  // The dialog would otherwise focus the first page's button, whichever page is open. Wait a frame, so the dialog has
  // noted where the caret was and can put it back.
  useEffect(() => {
    const frame = requestAnimationFrame(() => body.current?.parentElement?.querySelector<HTMLElement>("nav .on")?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    // A link to one section on a longer page lands on it.
    const target = props?.section ? body.current?.querySelector<HTMLElement>(`[data-section="${props.section}"]`) : null;
    if (!target?.previousElementSibling) return;
    // The sections above it can still be loading and grow. Hold the place until they settle or the reader moves.
    const land = () => target.scrollIntoView({ block: "start" });
    land();
    const observer = new ResizeObserver(land), page = body.current!;
    for (const section of page.children) if (section !== target) observer.observe(section);
    const stop = () => { observer.disconnect(); clearTimeout(timer); for (const type of ["wheel", "pointerdown", "keydown"]) page.removeEventListener(type, stop); };
    const timer = setTimeout(stop, 2000);
    for (const type of ["wheel", "pointerdown", "keydown"]) page.addEventListener(type, stop, { passive: true });
    return stop;
  }, [props?.section]);
  return (
    <div className="workspace-settings">
      <nav aria-label="Settings pages">
        {pages.map((p) => (
          <button key={p.id} type="button" className={p.id === page?.id ? "on" : ""} aria-current={p.id === page?.id ? "page" : undefined}
            onClick={() => { setCurrent(p.id); body.current?.scrollTo(0, 0); }}>{p.title}</button>
        ))}
      </nav>
      <div className="workspace-settings-page" ref={body}>
        {page?.sections.map((section) => {
          const Body = section.component;
          return <section key={section.id} data-section={section.id} aria-label={section.title}>
            {page.sections.length > 1 ? <h3 className="workspace-settings-heading">{section.title}</h3> : null}
            <Body />
          </section>;
        })}
      </div>
    </div>
  );
}

// View and panel commands are built from whatever features registered, so they are computed on demand.
const viewCommands = (): Command[] => {
  let slot = 0;
  // Cmd+1-9 belong to element types (as in Final Draft), so views use Ctrl+Cmd. An older id keeps its number, so
  // the views after it keep theirs too.
  const key = () => (++slot <= 9 ? { accelerator: `Ctrl+Cmd+${slot}` } : {});
  return app.views.flatMap((view): Command[] => [
    { id: `view.${view.id}`, label: view.title, menu: "View", group: "views", ...key(), checked: (a) => a.ui.view === view.id, run: (a) => a.setView(view.id) },
    ...Object.entries(view.aliases ?? {}).map(([id, { label }]): Command => ({ id: `view.${id}`, label, hidden: true, ...key(), run: (a) => a.setView(id) })),
  ]);
};
const dynamicCommands = (): Command[] => [
  ...viewCommands(),
  ...app.panels.map((panel): Command => ({
    id: `panel.${panel.id}`, label: panel.title, menu: "View", group: `panels-${panel.side}`,
    checked: (a) => (a.ui.leftPanel === panel.id && !scenesAside(a)) || a.ui.rightPanel === panel.id,
    // Ask opens with its question box ready, whichever command opens it.
    run: (a) => panel.id === "assistant" ? a.runCommand("assistant.open") : panel.side === "left" ? toggleLeftPanel(a, panel.id) : a.togglePanel(panel.id),
  })),
];

const feature: Feature = {
  id: "workspace",
  commands: [
    { id: "workspace.palette", label: "Command Palette…", menu: "Tools", group: "palette", accelerator: "CmdOrCtrl+K", hidden: true, inDialogs: true, enabled: (a) => !a.ui.modal,
      run: (a) => a.setPalette(!a.ui.paletteOpen) },
    { id: "workspace.palette2", label: "Command Palette", accelerator: "CmdOrCtrl+Shift+P", hidden: true, run: (a) => a.setPalette(!a.ui.paletteOpen) },
    { id: "workspace.settings", label: "Settings…", menu: "Tools", group: "settings", accelerator: "CmdOrCtrl+,", run: (a) => a.openModal("workspace.settings") },
    { id: "workspace.leftSidebar", label: "Toggle Left Sidebar", menu: "View", group: "sidebars", accelerator: "CmdOrCtrl+Alt+S",
      run: (a) => toggleLeftPanel(a, a.ui.leftPanel ?? a.panels.find((p) => p.side === "left")?.id ?? "") },
    { id: "workspace.rightSidebar", label: "Toggle Right Sidebar", menu: "View", group: "sidebars", accelerator: "CmdOrCtrl+Alt+R",
      run: (a) => a.togglePanel(a.ui.rightPanel ?? a.panels.find((p) => p.side === "right")?.id ?? "") },
  ],
  modals: [{ id: "workspace.settings", title: "Settings", width: 800, component: SettingsModal }],
  settings: [{ id: "appearance", title: "Appearance", order: 0, component: AppearanceSettings }],
  activate(a) {
    feature.commands!.push(...dynamicCommands());
    applyTheme(a.setting("appearance.theme", "system"));
  },
};

export default feature;
