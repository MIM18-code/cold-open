import type { ElementType, ReportLayout } from "@screenplay/engine";
import { CHANNELS } from "../../../shared/api.ts";
import { app } from "../../core/app.ts";
import { desktop } from "../../core/platform.ts";
import { chooseDestination } from "../../core/save-sheet.ts";
import type { DocumentSession } from "../../core/session.ts";
import type { SortState } from "./sort.ts";

export type Tab = "characters" | "scenes" | "locations" | "statistics" | "dialogue" | "notes" | "elements" | "sceneCast" | "tagsScene" | "tagsTag";

export type ReportViewState = {
  tab: Tab;
  query: string;
  sort: SortState | null;
  character: string;
  monologues: boolean;
  element: ElementType;
  hidden?: Record<string, string[]>;
  widths?: Record<string, number>;
  layout?: ReportLayout;
  selected?: string;
};

export const reportViews = new WeakMap<DocumentSession, ReportViewState>();

export async function saveText(
  title: string,
  defaultPath: string,
  filters: { name: string; extensions: string[] }[],
  text: string,
): Promise<string | null> {
  const path = await chooseDestination(app.session, { title, defaultPath, filters });
  if (!path) return null;
  await desktop.invoke(CHANNELS.writeFile, path, text);
  return path;
}
