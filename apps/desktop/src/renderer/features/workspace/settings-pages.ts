import type { SettingsSectionDef } from "../../core/app.ts";

/** The pages of the Settings window and the sections on each, in order. A section not listed here joins General. */
const PAGES: { id: string; title: string; sections: string[] }[] = [
  { id: "general", title: "General", sections: ["appearance", "readability", "workspaceMemory", "updates"] },
  { id: "writing", title: "Writing", sections: ["editor", "writing", "personal"] },
  { id: "shortcuts", title: "Shortcuts", sections: ["shortcuts"] },
  { id: "words", title: "Spelling & SmartType", sections: ["proofread", "smarttype"] },
  { id: "files", title: "Saving & History", sections: ["autosave", "history"] },
  { id: "printing", title: "Printing", sections: ["printing"] },
  { id: "ai", title: "AI", sections: ["ai", "format-draft", "modelManager"] },
  { id: "speech", title: "Dictation & Voices", sections: ["dictation", "localFeatures"] },
  { id: "collab", title: "Co-writing", sections: ["collab"] },
];

export interface SettingsPage { id: string; title: string; sections: SettingsSectionDef[] }

export function settingsPages(sections: readonly SettingsSectionDef[]): SettingsPage[] {
  const listed = new Set(PAGES.flatMap((page) => page.sections));
  return PAGES.map((page, index) => ({
    id: page.id, title: page.title,
    sections: [
      ...page.sections.flatMap((id) => sections.filter((section) => section.id === id)),
      ...(index === 0 ? sections.filter((section) => !listed.has(section.id)) : []),
    ],
  })).filter((page) => page.sections.length);
}

/** Settings opens at a page, or at a section, which opens the page that holds it. */
export function pageFor(pages: readonly SettingsPage[], id: string | undefined): SettingsPage | undefined {
  return pages.find((page) => page.sections.some((section) => section.id === id)) ?? pages.find((page) => page.id === id) ?? pages[0];
}
