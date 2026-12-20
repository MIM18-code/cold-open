import { type ScreenplayDoc, structurePoints } from "@screenplay/engine";
import { dialogueAlts } from "./alternate-dialogue.ts";
import { RECORD_PREFIX } from "../rewrite/records.ts";
import { CHANGE, TRACKING } from "../track-changes/model.ts";
/**
 * Native project records are intentionally not screenplay paragraphs. Name them before an exchange save. The local
 * history ID is not listed: every native save writes one, and an exchange copy has no use for it.
 */
export function nativeOnlyFeatures(doc: ScreenplayDoc, format: "fdx" | "fountain" = "fountain"): string[] {
  const out = new Set<string>();
  const exchanged = new Set<string>();
  if (format === "fdx") {
    for (const group of dialogueAlts(doc).values()) for (const item of group) {
      exchanged.add(RECORD_PREFIX + item.id);
      if (item.author || item.title && item.title !== "Alternate dialogue") out.add("Names and authors of alternate dialogue");
    }
  }
  for (const [key, value] of doc.meta.entries()) {
    if (exchanged.has(key)) continue;
    if (key.startsWith(CHANGE) || key === TRACKING && value === true) out.add("Track Changes and review history");
    else if (key.startsWith(RECORD_PREFIX) && value) {
      const kind = (value as { kind?: string }).kind;
      out.add(kind === "note" ? "Anchored notes and replies" : kind === "alternative" ? "Alternate dialogue / action" : kind === "cut" ? "Saved Cuts" : kind === "beat" ? "Unassigned planning beats" : "Bookmarks");
    } else if (key.startsWith("workbench.canvas.")) out.add("Beat canvas positions and links");
    else if (key === "tableRead.cast.v1" && value) out.add("Table-read voice assignments");
    else if (value && (key.startsWith("tableRead.cast.v2.character.")
      || key.startsWith("tableRead.cast.v3.character."))) out.add("Table-read voice assignments");
    else if (key === "tableRead.pronunciations.v1" && Array.isArray(value) && value.length) out.add("Project pronunciations");
    else if (key === "editor.smartType.v1" && value) out.add("Custom SmartType lists");
  }
  // A deleted point can leave a stray field behind after a merge; only points that still exist count.
  if (structurePoints(doc).length) out.add("Structure points");
  return [...out].sort();
}
