// The pure parts of the window: the panel menu's headings, Settings pages, scene rows and the Mac menu's submenus.
import assert from "node:assert/strict";
import { test } from "node:test";

import { MENU_SECTIONS, SUBMENUS } from "../src/main/page-input.ts";
import type { App, PanelDef, SettingsSectionDef } from "../src/renderer/core/app.ts";
import { headingLines } from "../src/renderer/features/navigator/structure-model.ts";
import { pageFor, settingsPages } from "../src/renderer/features/workspace/settings-pages.ts";
import { groupPanels } from "../src/renderer/shell/panel-groups.ts";
import { scenesAside, toggleLeftPanel } from "../src/renderer/shell/scenes-sidebar.ts";

test("every right panel appears once in the panel menu, and an unknown one goes under More", () => {
  const panels = ["phone", "proofread", "somethingNew", "rewrite", "breakdown"].map((id) => ({ id, title: id, side: "right" })) as unknown as PanelDef[];
  const groups = groupPanels(panels);
  assert.deepEqual(groups.map((group) => [group.label, group.panels.map((panel) => panel.id)]), [
    ["Write", ["rewrite"]], ["Review", ["proofread"]], ["Production", ["breakdown"]], ["Share", ["phone"]], ["More", ["somethingNew"]],
  ]);
});

test("Settings opens on the page that holds a section, and an unlisted section is on General", () => {
  const sections = ["ai", "smarttype", "proofread", "appearance", "futureSection"].map((id) => ({ id, title: id })) as unknown as SettingsSectionDef[];
  const pages = settingsPages(sections);
  assert.deepEqual(pages.map((page) => [page.id, page.sections.map((section) => section.id)]), [
    ["general", ["appearance", "futureSection"]], ["words", ["proofread", "smarttype"]], ["ai", ["ai"]],
  ]);
  assert.equal(pageFor(pages, "smarttype")?.id, "words");
  assert.equal(pageFor(pages, "words")?.id, "words");
  assert.equal(pageFor(pages, "gone")?.id, "general");
  assert.equal(pageFor(pages, undefined)?.id, "general");
});

test("a scene row leads with the place and keeps INT./EXT. and the time underneath", () => {
  const scene = (heading: string, setting: string, location: string, timeOfDay = "") => ({ heading, setting, location, timeOfDay }) as Parameters<typeof headingLines>[0];
  assert.deepEqual(headingLines(scene("INT. KITCHEN - NIGHT", "INT", "KITCHEN", "NIGHT")), { place: "KITCHEN", when: "INT · NIGHT" });
  // A hyphen inside the place stays with the place; only the time and what follows it moves down.
  assert.deepEqual(headingLines(scene("INT. MILL - OFFICE - DAY - FLASHBACK", "INT", "MILL - OFFICE - DAY - FLASHBACK")), { place: "MILL - OFFICE", when: "INT · DAY · FLASHBACK" });
  assert.deepEqual(headingLines(scene("INT. HALL", "INT", "HALL")), { place: "HALL", when: "INT" });
  assert.deepEqual(headingLines(scene("LATER", "", "")), { place: "LATER", when: "" });
  assert.deepEqual(headingLines(scene("", "", "")), { place: "Untitled scene", when: "" });
});

test("every submenu names a group its menu lays out", () => {
  for (const [menu, groups] of Object.entries(SUBMENUS)) {
    const known = MENU_SECTIONS[menu as keyof typeof MENU_SECTIONS].flat();
    for (const group of Object.keys(groups!)) assert.ok(known.includes(group), `${menu} > ${group}`);
  }
});

test("a command brings back the Scenes list that Cards and Outline put aside, and hides it again", () => {
  const settings: Record<string, unknown> = {};
  const a = {
    ui: { leftPanel: "navigator" as string | null, view: "cards" },
    setting: (key: string, fallback: unknown) => settings[key] ?? fallback,
    setSetting: async (key: string, value: unknown) => { settings[key] = value; },
    togglePanel(id: string, show?: boolean) { this.ui.leftPanel = show ?? this.ui.leftPanel !== id ? id : null; },
  };
  const app = a as unknown as App;
  assert.equal(scenesAside(app), true);
  toggleLeftPanel(app, "navigator");
  assert.equal(scenesAside(app), false);
  toggleLeftPanel(app, "navigator");
  assert.equal(scenesAside(app), true);
  assert.equal(a.ui.leftPanel, "navigator", "Write keeps its sidebar");
  toggleLeftPanel(app, "navigator", true);
  assert.equal(scenesAside(app), false);
  a.ui.view = "script";
  toggleLeftPanel(app, "navigator");
  assert.equal(a.ui.leftPanel, null);
  a.ui.view = "outline";
  toggleLeftPanel(app, "navigator", true);
  assert.deepEqual([a.ui.leftPanel, scenesAside(app)], ["navigator", false]);
});
