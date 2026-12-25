// Characters in a scene without a line, in Final Draft's terms. Final Draft keeps a CharacterArcBeat in the scene
// heading's SceneProperties for everyone in the scene, and it is empty until the writer describes the character's arc
// there. One for a character with no cue in the scene is what its Navigator lists as a non-speaking character. Checked
// against the tutorial script that comes with Final Draft 13.
import type { FdxParagraphExtras, Paragraph, XmlNode } from "./model.ts";
import { cueCharacter, characterName } from "./reports.ts";
import { MAX_NAME, MAX_SILENT_CAST } from "./shapes.ts";
import { attr, textOf } from "./xml.ts";

/**
 * Private attribute on a heading's SceneProperties: a JSON list of the characters its action names who are not in the
 * scene. Final Draft has no such thing, and ignores the attribute. The field silentCast holds it once a file is read.
 */
export const NOT_IN_SCENE_ATTR = "ColdOpenNotInScene";

const isNode = (child: XmlNode | string): child is XmlNode => typeof child !== "string";
const childrenNamed = (node: XmlNode | undefined, name: string) => (node?.children ?? []).filter(isNode).filter((child) => child.name === name);
const propertiesOf = (fdx: FdxParagraphExtras | undefined) => fdx?.before?.find((node) => node.name === "SceneProperties");
const arcBeats = (fdx: FdxParagraphExtras | undefined) => childrenNamed(propertiesOf(fdx), "SceneArcBeats").flatMap((list) => childrenNamed(list, "CharacterArcBeat"));
const nameOf = (beat: XmlNode) => characterName(attr(beat, "Name") ?? "");
const hasWords = (node: XmlNode): boolean => node.children.some((child) => isNode(child) ? child.name === "Text" ? !!textOf(child).trim() : hasWords(child) : false);

/** Who has an arc described on a heading. Final Draft keeps those words, so a file always has these names in the scene. */
export const describedIn = (fdx: FdxParagraphExtras | undefined): string[] => arcBeats(fdx).filter(hasWords).map(nameOf).filter(Boolean);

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

/** Takes the names out of the private attribute. Anyone can edit a file, so a value of another shape names nobody. */
function takeAbsent(properties: XmlNode | undefined): string[] {
  const value = properties && attr(properties, NOT_IN_SCENE_ATTR);
  if (value === undefined) return [];
  properties!.attrs = properties!.attrs.filter(([key]) => key !== NOT_IN_SCENE_ATTR);
  let names: unknown;
  try { names = JSON.parse(value); } catch { return []; }
  if (!Array.isArray(names)) return [];
  return names.slice(0, MAX_SILENT_CAST).flatMap((name) => typeof name === "string" && name.length <= MAX_NAME && characterName(name) || []);
}

/**
 * Note on each heading who the file has in the scene without a cue, and who it says is not there. A heading with
 * either always gets the field.
 */
export function readSilentCast(paragraphs: readonly Paragraph[]): void {
  for (const [heading, speakers] of speakersByHeading(paragraphs)) {
    const beats = arcBeats(heading.fdx).filter(nameOf), absent = takeAbsent(propertiesOf(heading.fdx));
    if (!beats.length && !absent.length) continue;
    // An empty beat for someone absent was added after Cold Open wrote the file. One with words may only be kept for them.
    const said = [...beats.map((beat): [string, boolean] => [nameOf(beat), true]), ...absent.map((name): [string, boolean] => [name, false]),
      ...beats.filter((beat) => !hasWords(beat)).map((beat): [string, boolean] => [nameOf(beat), true])];
    heading.silentCast = Object.fromEntries(said.filter(([name]) => !speakers.has(name)));
  }
}

function newArcBeat(name: string): XmlNode {
  const attrs: [string, string][] = [["Alignment", "Left"], ["FirstIndent", "0.00"], ["Leading", "Regular"], ["LeftIndent", "0.00"],
    ["RightIndent", "1.39"], ["SpaceBefore", "0"], ["Spacing", "1"], ["StartsNewPage", "No"]];
  return { name: "CharacterArcBeat", attrs: [["Name", name]], children: [{ name: "Paragraph", attrs, children: [] }] };
}

/**
 * The paragraphs with each heading's arc beats matching who is in the scene: one added for each silent character who
 * has none, and empty ones dropped for characters who are no longer there. One with words in it is always kept. Those
 * said not to be there go in the private attribute, with any of their other names (`castNames`) that keeps a beat.
 */
export function writeSilentCast(paragraphs: readonly Paragraph[], castNames: Readonly<Record<string, string>> = {}): Paragraph[] {
  const speakers = speakersByHeading(paragraphs), main = (name: string) => Object.hasOwn(castNames, name) ? castNames[name]! : name;
  return paragraphs.map((paragraph) => {
    if (paragraph.type !== "sceneHeading") return paragraph;
    const stale = propertiesOf(paragraph.fdx)?.attrs.some(([key]) => key === NOT_IN_SCENE_ATTR);
    // A version without the field can leave the attribute behind on a heading. The scene says nothing about its cast then.
    if (!paragraph.silentCast && !stale) return paragraph;
    const silentCast = paragraph.silentCast ?? {};
    const beats = paragraph.silentCast ? arcBeats(paragraph.fdx) : [], has = new Set(beats.map(nameOf)), speaking = speakers.get(paragraph)!;
    const missing = Object.keys(silentCast).filter((name) => silentCast[name] && !speaking.has(name) && !has.has(name)).sort();
    const gone = new Set(beats.filter((beat) => nameOf(beat) && !speaking.has(nameOf(beat)) && !silentCast[nameOf(beat)] && !hasWords(beat)));
    const away = new Set(Object.keys(silentCast).filter((name) => !silentCast[name]).map(main));
    const kept = beats.filter((beat) => !gone.has(beat)).map(nameOf).filter((name) => name && !Object.hasOwn(silentCast, name) && away.has(main(name)));
    const absent = [...new Set([...Object.keys(silentCast).filter((name) => !silentCast[name]), ...kept])].filter((name) => !speaking.has(name)).sort();
    if (!missing.length && !gone.size && !absent.length && !stale) return paragraph;
    const fdx: FdxParagraphExtras = { ...paragraph.fdx, before: [...paragraph.fdx?.before ?? []] };
    const old = propertiesOf(fdx), properties: XmlNode = old ? { ...old, children: [...old.children] } : { name: "SceneProperties", attrs: [["Title", ""]], children: [] };
    if (old) fdx.before![fdx.before!.indexOf(old)] = properties;
    else fdx.before!.unshift(properties);
    properties.attrs = properties.attrs.filter(([key]) => key !== NOT_IN_SCENE_ATTR);
    if (absent.length) properties.attrs.push([NOT_IN_SCENE_ATTR, JSON.stringify(absent)]);
    const added = missing.map(newArcBeat), lists = properties.children.filter((child) => isNode(child) && child.name === "SceneArcBeats") as XmlNode[];
    if (lists.length) {
      properties.children = properties.children.map((child) => isNode(child) && child.name === "SceneArcBeats"
        ? { ...child, children: [...child.children.filter((beat) => !isNode(beat) || !gone.has(beat)), ...(child === lists[0] ? added : [])] } : child);
    } else if (added.length) {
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
