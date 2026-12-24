// Characters in a scene without a line, in Final Draft's terms. Final Draft keeps a CharacterArcBeat in the scene
// heading's SceneProperties for everyone in the scene, and it is empty until the writer describes the character's arc
// there. One for a character with no cue in the scene is what its Navigator lists as a non-speaking character. Checked
// against the tutorial script that comes with Final Draft 13.
import type { FdxParagraphExtras, Paragraph, XmlNode } from "./model.ts";
import { cueCharacter, characterName } from "./reports.ts";
import { attr, textOf } from "./xml.ts";

const isNode = (child: XmlNode | string): child is XmlNode => typeof child !== "string";
const childrenNamed = (node: XmlNode | undefined, name: string) => (node?.children ?? []).filter(isNode).filter((child) => child.name === name);
const propertiesOf = (fdx: FdxParagraphExtras | undefined) => fdx?.before?.find((node) => node.name === "SceneProperties");
const arcBeats = (fdx: FdxParagraphExtras | undefined) => childrenNamed(propertiesOf(fdx), "SceneArcBeats").flatMap((list) => childrenNamed(list, "CharacterArcBeat"));
const nameOf = (beat: XmlNode) => characterName(attr(beat, "Name") ?? "");
const hasWords = (node: XmlNode): boolean => node.children.some((child) => isNode(child) ? child.name === "Text" ? !!textOf(child).trim() : hasWords(child) : false);

/** Who has a cue in the scene each heading starts. */
function speakersByHeading(paragraphs: readonly Paragraph[]): Map<Paragraph, Set<string>> {
  const found = new Map<Paragraph, Set<string>>();
  let speakers: Set<string> | undefined;
  for (const paragraph of paragraphs) {
    if (paragraph.type === "sceneHeading") found.set(paragraph, speakers = new Set());
    else if (paragraph.type === "character") speakers?.add(cueCharacter(paragraph));
  }
  return found;
}

/** Note on each heading who Final Draft has in the scene without a cue. A heading with arc beats always gets the field. */
export function readSilentCast(paragraphs: readonly Paragraph[]): void {
  for (const [heading, speakers] of speakersByHeading(paragraphs)) {
    const names = arcBeats(heading.fdx).map(nameOf).filter(Boolean);
    if (names.length) heading.silentCast = Object.fromEntries(names.filter((name) => !speakers.has(name)).map((name) => [name, true]));
  }
}

function newArcBeat(name: string): XmlNode {
  const attrs: [string, string][] = [["Alignment", "Left"], ["FirstIndent", "0.00"], ["Leading", "Regular"], ["LeftIndent", "0.00"],
    ["RightIndent", "1.39"], ["SpaceBefore", "0"], ["Spacing", "1"], ["StartsNewPage", "No"]];
  return { name: "CharacterArcBeat", attrs: [["Name", name]], children: [{ name: "Paragraph", attrs, children: [] }] };
}

/**
 * The paragraphs with each heading's arc beats matching who is in the scene: one added for each silent character who
 * has none, and empty ones dropped for characters who are no longer there. One with words in it is always kept.
 */
export function writeSilentCast(paragraphs: readonly Paragraph[]): Paragraph[] {
  const speakers = speakersByHeading(paragraphs);
  return paragraphs.map((paragraph) => {
    const { silentCast } = paragraph;
    if (paragraph.type !== "sceneHeading" || !silentCast) return paragraph;
    const beats = arcBeats(paragraph.fdx), has = new Set(beats.map(nameOf)), speaking = speakers.get(paragraph)!;
    const missing = Object.keys(silentCast).filter((name) => silentCast[name] && !speaking.has(name) && !has.has(name)).sort();
    const gone = new Set(beats.filter((beat) => nameOf(beat) && !speaking.has(nameOf(beat)) && !silentCast[nameOf(beat)] && !hasWords(beat)));
    if (!missing.length && !gone.size) return paragraph;
    const fdx: FdxParagraphExtras = { ...paragraph.fdx, before: [...paragraph.fdx?.before ?? []] };
    const old = propertiesOf(fdx), properties: XmlNode = old ? { ...old, children: [...old.children] } : { name: "SceneProperties", attrs: [["Title", ""]], children: [] };
    if (old) fdx.before![fdx.before!.indexOf(old)] = properties;
    else fdx.before!.unshift(properties);
    const added = missing.map(newArcBeat), lists = properties.children.filter((child) => isNode(child) && child.name === "SceneArcBeats") as XmlNode[];
    if (lists.length) {
      properties.children = properties.children.map((child) => isNode(child) && child.name === "SceneArcBeats"
        ? { ...child, children: [...child.children.filter((beat) => !isNode(beat) || !gone.has(beat)), ...(child === lists[0] ? added : [])] } : child);
    } else {
      // Final Draft's order: Summary, SceneArcBeats, then the rest.
      const after = properties.children.findLastIndex((child) => isNode(child) && child.name === "Summary");
      properties.children.splice(after + 1, 0, { name: "SceneArcBeats", attrs: [], children: added });
    }
    return { ...paragraph, fdx };
  });
}

/** A heading's FDX data with a character's arc beat under their new name, or undefined when they have none. */
export function renamedArcBeats(fdx: FdxParagraphExtras, from: string, to: string): FdxParagraphExtras | undefined {
  if (!arcBeats(fdx).some((beat) => nameOf(beat) === from)) return undefined;
  const copy = structuredClone(fdx);
  for (const beat of arcBeats(copy)) if (nameOf(beat) === from) beat.attrs = beat.attrs.map(([key, value]) => [key, key === "Name" ? to : value]);
  return copy;
}
