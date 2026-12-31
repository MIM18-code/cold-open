// The right sidebar's header: the open panel's name, which opens a menu of every other panel, and a close button.
// A menu has room for full names and headings where a row of tabs showed three of a dozen.
import { app, type PanelDef } from "../core/app.ts";
import { Chevron, MenuButton } from "./MenuButton.tsx";
import { groupPanels } from "./panel-groups.ts";

export function PanelPicker({ panels, current }: { panels: PanelDef[]; current: PanelDef }) {
  return <div className="panel-picker">
    <MenuButton className="sidepanel-title panel-picker-title" menuLabel="Panels" title="Show another panel"
      label={`${current.title}, choose a panel`}
      groups={groupPanels(panels).map((group) => ({
        label: group.label,
        items: group.panels.map((panel) => ({
          id: panel.id, label: panel.title, checked: panel.id === current.id,
          run: () => { app.togglePanel(panel.id, true); panel.focus?.(); },
        })),
      }))}>
      <span>{current.title}</span><Chevron />
    </MenuButton>
    <button type="button" className="icon-button panel-close" aria-label={`Close ${current.title}`} title="Close the sidebar"
      onClick={() => { app.togglePanel(current.id, false); app.editor?.focus(); }}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    </button>
  </div>;
}
