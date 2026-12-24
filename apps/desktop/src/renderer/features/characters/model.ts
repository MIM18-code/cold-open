// The Characters panel without React: its rows, where every speech is, the next and previous speech of a
// character, and the page highlights. Names come from the engine's report functions, so a character here is the
// same character Reports lists.
import {
  characterPresence, characterReport, cueCharacter, goesBy, scenesOf, speechesOf, type CharacterRow, type OtherNames, type Paragraph, type ScenePresence, type Script,
} from "@screenplay/engine";

import type { Decoration } from "../../core/editor-bridge.ts";

export type CharacterSort = "speeches" | "appearance" | "name";
export const SORTS: readonly { id: CharacterSort; label: string }[] = [
  { id: "speeches", label: "By speeches" },
  { id: "appearance", label: "By entrance" },
  { id: "name", label: "By name" },
];

const NO_NAMES: OtherNames = new Map();

/** Every character, in order of first appearance. Pages are left out: laying out the script would slow typing. */
export const characterRows = (script: Script, names?: OtherNames): CharacterRow[] => characterReport(script, null, names);

const byName = (a: CharacterRow, b: CharacterRow) => a.name.localeCompare(b.name, undefined, { numeric: true });

/** The other names of one character. */
export const namesOf = (names: OtherNames, name: string): string[] => [...names].flatMap(([other, main]) => main === name ? [other] : []).sort();

/** The rows as listed: filtered, in the chosen order, with characters who never speak after everyone who does. */
export function listRows(rows: readonly CharacterRow[], sort: CharacterSort, query: string, names: OtherNames = NO_NAMES): CharacterRow[] {
  const words = query.toUpperCase().split(/\s+/).filter(Boolean);
  const shown = rows.filter((row) => [row.name, ...namesOf(names, row.name)].some((name) => words.every((word) => name.includes(word))));
  if (sort === "name") shown.sort(byName);
  // Array sort is stable, so equal counts stay in order of first appearance.
  else if (sort === "speeches") shown.sort((a, b) => b.speeches - a.speeches || b.scenes - a.scenes);
  return [...shown.filter((row) => row.speaking), ...shown.filter((row) => !row.speaking)];
}

export interface SpeechIndex {
  /** Every paragraph's place in the script. */
  order: ReadonlyMap<string, number>;
  /** Cue paragraph IDs per character, in script order. */
  cues: ReadonlyMap<string, readonly string[]>;
  /** For each line of a speech, cue included: who speaks and which of their speeches it is, from 0. */
  lines: ReadonlyMap<string, { name: string; speech: number }>;
}

const SPOKEN = new Set<Paragraph["type"]>(["character", "dialogue", "parenthetical", "lyrics"]);
const indexes = new WeakMap<readonly Paragraph[], { names: OtherNames; index: SpeechIndex }>();

/** Where every speech is, under the name its character goes by. Worked out once per list of paragraphs and names. */
export function speechIndex(paragraphs: readonly Paragraph[], names: OtherNames = NO_NAMES): SpeechIndex {
  const known = indexes.get(paragraphs);
  if (known?.names === names) return known.index;
  const cues = new Map<string, string[]>();
  const lines = new Map<string, { name: string; speech: number }>();
  for (const { cue, paragraphs: spoken } of speechesOf(paragraphs)) {
    const name = goesBy(names, cueCharacter(cue));
    if (!name) continue;
    let own = cues.get(name);
    if (!own) cues.set(name, (own = []));
    const line = { name, speech: own.length };
    own.push(cue.id);
    for (const paragraph of spoken) if (SPOKEN.has(paragraph.type)) lines.set(paragraph.id, line);
  }
  const index = { order: new Map(paragraphs.map((p, i) => [p.id, i])), cues, lines };
  indexes.set(paragraphs, { names, index });
  return index;
}

/**
 * The cue of a character's next (1) or previous (-1) speech from a paragraph, wrapping round at the ends of the
 * script. From inside one of their speeches, previous is the speech before it, not the top of the same one.
 */
export function stepSpeech(index: SpeechIndex, name: string, from: string | null, direction: 1 | -1): string | null {
  const cues = index.cues.get(name);
  if (!cues?.length) return null;
  const at = from === null ? undefined : index.order.get(from);
  if (at === undefined) return (direction === 1 ? cues[0] : cues.at(-1)) ?? null;
  const here = index.lines.get(from!);
  if (direction === -1 && here?.name === name) return cues.at(here.speech - 1)!;
  const ahead = cues.findIndex((id) => index.order.get(id)! > at);
  if (direction === 1) return cues[Math.max(0, ahead)]!;
  return cues.at((ahead < 0 ? cues.length : ahead) - 1)!;
}

/**
 * The name a character goes by now. A renamed character has no cue left under the old name, and the cues they had
 * all carry the new one. Otherwise the name stands, also when every cue is gone: Undo can bring them back.
 */
export function followName(index: SpeechIndex, name: string, cues: readonly string[]): string {
  if (index.cues.has(name)) return name;
  const now = new Set(cues.flatMap((id) => index.lines.get(id)?.name ?? []));
  return now.size === 1 ? [...now][0]! : name;
}

export interface RollScene {
  sceneId: string;
  headingId: string;
  number: string;
  heading: string;
  /** Why the character counts as being in the scene, or null when they do not. */
  how: ScenePresence["how"] | null;
  /** Its action names them, whatever has been said about the scene since. */
  named: boolean;
}

/** Every scene, and whether a character is in it. */
export function sceneRoll(script: Script, name: string, names?: OtherNames): RollScene[] {
  const presence = (from: Script) => new Map(characterPresence(from, names, [name]).find((row) => row.name === name)?.scenes.map((scene) => [scene.sceneId, scene.how]));
  const now = presence(script), unsaid = presence({ ...script, paragraphs: script.paragraphs.map(({ silentCast: _said, ...paragraph }) => paragraph) });
  return scenesOf(script.paragraphs).map((scene, index) => ({
    sceneId: scene.sceneId, headingId: scene.headingId, number: scene.number?.trim() || String(index + 1), heading: scene.heading,
    how: now.get(scene.sceneId) ?? null, named: unsaid.get(scene.sceneId) === "named",
  }));
}

/** How many highlight colors there are (characters.css). */
export const HUES = 6;

/** The first color no highlighted character has, or the least used one when all are taken. */
export function freeHue(used: Iterable<number>): number {
  const counts = Array.from({ length: HUES }, () => 0);
  for (const hue of used) counts[hue]!++;
  return counts.indexOf(Math.min(...counts));
}

/** Tints for every cue and line the highlighted characters speak. */
export function highlightMarks(index: SpeechIndex, hues: ReadonlyMap<string, number>): Decoration[] {
  const marks: Decoration[] = [];
  if (!hues.size) return marks;
  for (const [paragraphId, { name }] of index.lines) {
    const hue = hues.get(name);
    if (hue !== undefined) marks.push({ paragraphId, className: `characters-lines characters-hue-${hue}` });
  }
  return marks;
}
