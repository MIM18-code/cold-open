// Two names for one character, as the writer answered: read from the stored cast, and carried by FDX files.
import { buildCharacterRegistry, normalizeCharacterName, type CharacterIdentity } from "./characters.ts";
import type { ScreenplayDoc } from "./doc.ts";
import type { Paragraph, Script } from "./model.ts";
import { cueCharacter, findMentions, type OtherNames } from "./reports.ts";
import { omittedParagraphs } from "./revisions.ts";
import { MAX_NAME } from "./shapes.ts";
import { describedIn } from "./silent-cast.ts";
import { readStoredCast, type StoredCharacter } from "./stored-cast.ts";

const NONE: OtherNames = new Map();
const kept = new WeakMap<ScreenplayDoc, { key: string; names: OtherNames }>();
const asScript = (paragraphs: readonly Paragraph[]): Script => ({ titlePage: [], paragraphs: [...paragraphs] });

/** Saved characters as buildCharacterRegistry takes them. Older rows stored only the first cue ID. */
export const asIdentities = (rows: readonly StoredCharacter[]): CharacterIdentity[] =>
  rows.map(({ id, name, aliases, cueIds }) => ({ id, displayName: name, aliases, cueIds: cueIds?.length ? cueIds : [id] }));

/** Everyone the cast knows, as the script names them now, then stored people with no cue in it. */
export function castIdentities(doc: ScreenplayDoc, paragraphs: readonly Paragraph[]): CharacterIdentity[] {
  const stored = asIdentities(readStoredCast(doc, () => false).characters);
  const { characters } = buildCharacterRegistry(asScript(paragraphs), stored);
  const here = new Set(characters.map(({ id }) => id));
  return [...characters, ...stored.filter(({ id }) => !here.has(id)).map((row) => ({
    ...row, displayName: normalizeCharacterName(row.displayName), aliases: row.aliases.map(normalizeCharacterName),
  }))];
}

/** Other names the writer gave characters. The same map comes back until one of them changes. */
export function otherNames(doc: ScreenplayDoc, paragraphs: readonly Paragraph[] = doc.paragraphs()): OtherNames {
  const stored = readStoredCast(doc, () => false).characters;
  if (!stored.some((row) => row.aliases.length)) return NONE;
  const people = castIdentities(doc, paragraphs), main = new Set(people.map((person) => person.displayName));
  const names = new Map<string, string>();
  for (const person of people) for (const alias of person.aliases) if (alias && !main.has(alias) && !names.has(alias)) names.set(alias, person.displayName);
  const key = JSON.stringify([...names]), last = kept.get(doc);
  if (last?.key === key) return last.names;
  kept.set(doc, { key, names });
  return names;
}

/** The other names that still stand in the script: in cues, in action, or on a heading as someone in its scene. An omitted scene counts, since it can be restored. A rename leaves its old name behind in the cast. */
export function namesInUse(names: OtherNames, paragraphs: readonly Paragraph[]): string[] {
  const left = new Set(names.keys());
  for (const paragraph of paragraphs.flatMap((p) => [p, ...omittedParagraphs(p)])) {
    if (!left.size) break;
    if (paragraph.type === "character") left.delete(cueCharacter(paragraph));
    else if (paragraph.type === "action" || paragraph.type === "general" || paragraph.type === "shot") {
      const text = paragraph.runs.map((run) => run.note ? "" : run.text).join("");
      for (const name of left) if (findMentions(text, name).length) left.delete(name);
    } else if (paragraph.type === "sceneHeading") for (const name of [...Object.keys(paragraph.silentCast ?? {}), ...describedIn(paragraph.fdx)]) left.delete(name);
  }
  return [...names.keys()].filter((name) => !left.has(name));
}

/** More other names than any script has, so a file cannot swamp the reports. */
const MAX_CAST_NAMES = 500;

/**
 * Other names from a file, which anyone can edit: names as the reports spell them, each leading straight to the main
 * one. A name that leads back to itself is left out. Undefined when none is left.
 */
export function asCastNames(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const clean = (name: unknown) => typeof name === "string" && name.length <= MAX_NAME ? normalizeCharacterName(name) : "";
  const names = new Map<string, string>();
  for (const [other, main] of Object.entries(value).slice(0, MAX_CAST_NAMES)) {
    const from = clean(other), to = clean(main);
    if (from && to && from !== to && !names.has(from)) names.set(from, to);
  }
  const found: [string, string][] = [];
  for (const [other, next] of names) {
    let main = next;
    // One step for each name at most: any more is a circle.
    for (let left = names.size; left && names.has(main); left--) main = names.get(main)!;
    if (!names.has(main)) found.push([other, main]);
  }
  return found.length ? Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1))) : undefined;
}

/** The script with the document's other names that stand in it, for a file that leaves the app. */
export function withCastNames(script: Script, doc: ScreenplayDoc): Script {
  const names = otherNames(doc), castNames = asCastNames(Object.fromEntries(namesInUse(names, script.paragraphs).map((name) => [name, names.get(name)])));
  return castNames ? { ...script, castNames } : script;
}
