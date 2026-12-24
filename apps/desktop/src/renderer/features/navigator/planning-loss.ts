// What a planning view shows that the open file's format cannot hold. No app or DOM imports, so unit tests run it in Node.
import { plainText, structurePoints, type Paragraph, type ScreenplayDoc } from "@screenplay/engine";

import { namesInUse, otherNames } from "../characters/names.ts";
import { records } from "../rewrite/records.ts";

/**
 * The planning material a save in this format would drop, as words for a sentence. Final Draft keeps only the
 * synopsis right after a scene heading (its index card summary); Fountain keeps sections and every synopsis.
 */
export function planningLoss(doc: ScreenplayDoc, paragraphs: readonly Paragraph[], format: string): string[] {
  if (format !== "fdx" && format !== "fountain") return [];
  const lost: string[] = [];
  if (format === "fdx") {
    if (paragraphs.some((p) => p.type === "section")) lost.push("sections");
    const stray = (p: Paragraph, i: number) => p.type === "synopsis" && paragraphs[i - 1]?.type !== "sceneHeading" && !!plainText(p.runs).trim();
    if (paragraphs.some(stray)) lost.push("extra synopses");
  }
  if (structurePoints(doc).length) lost.push("structure points");
  if (records(doc, "beat").length) lost.push("beats");
  // Final Draft lists characters without a line in a scene, but it cannot say that someone its action names is not there.
  const said = paragraphs.flatMap((p) => p.type === "sceneHeading" ? Object.values(p.silentCast ?? {}) : []);
  if (format === "fountain" && said.includes(true)) lost.push("silent appearances");
  if (said.includes(false)) lost.push("names marked as not in a scene");
  if (namesInUse(otherNames(doc, paragraphs), paragraphs).length) lost.push("joined names");
  return lost;
}

/** "sections", "sections and beats", "sections, structure points and beats". */
export function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
