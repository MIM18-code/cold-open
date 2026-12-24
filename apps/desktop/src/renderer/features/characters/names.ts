// Two names for one character. The answer lives with the Table Read cast, which already keeps other names for a
// voice, so the reader, the reports, the panel and the planning views all count the same people.
import {
  buildCharacterRegistry, cueCharacter, findMentions, introductionMatches, normalizeCharacterName, goesBy, setSilentCast, type CharacterIdentity, type OtherNames, type Paragraph,
  type ScreenplayDoc, type Script,
} from "@screenplay/engine";

import { castForScript } from "../table-read/cast-parse.ts";
import { aliasKey, ignoreAlias, mergeStoredCharacters, readStoredCast, storedCharacters, writeCast, type CastSession, type StoredCharacter } from "../table-read/cast-store.ts";

// Where cast-store.ts keeps one field of a character. It has no way to take a name away again, so that is here.
const FIELD = "tableRead.cast.v3.character.", ROW = "tableRead.cast.v2.character.";
const fieldKey = (id: string, field: string) => `${FIELD}${JSON.stringify([id, field])}`;
/** What readStoredCast reads back of a character's other names. */
const MAX_NAMES = 20;

export interface NamesSession extends CastSession {
  script(): Script;
  readonly undo: { stopCapturing(): void };
}

const NONE: OtherNames = new Map();
const kept = new WeakMap<ScreenplayDoc, { key: string; names: OtherNames }>();
const asScript = (paragraphs: readonly Paragraph[]): Script => ({ titlePage: [], paragraphs: [...paragraphs] });

/** Everyone the cast knows, as the script names them now, then stored people with no cue in it. */
function identities(doc: ScreenplayDoc, paragraphs: readonly Paragraph[]): CharacterIdentity[] {
  const stored = readStoredCast(doc).characters.map(({ id, name, aliases, cueIds }) => ({ id, displayName: name, aliases, cueIds: cueIds?.length ? cueIds : [id] }));
  const { characters } = buildCharacterRegistry(asScript(paragraphs), stored);
  const here = new Set(characters.map(({ id }) => id));
  return [...characters, ...stored.filter(({ id }) => !here.has(id)).map((row) => ({
    ...row, displayName: normalizeCharacterName(row.displayName), aliases: row.aliases.map(normalizeCharacterName),
  }))];
}

/** Other names the writer gave characters. The same map comes back until one of them changes. */
export function otherNames(doc: ScreenplayDoc, paragraphs: readonly Paragraph[] = doc.paragraphs()): OtherNames {
  if (!readStoredCast(doc).characters.some((row) => row.aliases.length)) return NONE;
  const people = identities(doc, paragraphs), main = new Set(people.map((person) => person.displayName));
  const names = new Map<string, string>();
  for (const { displayName, aliases } of people) for (const alias of aliases) if (alias && !main.has(alias) && !names.has(alias)) names.set(alias, displayName);
  const key = JSON.stringify([...names]), last = kept.get(doc);
  if (last?.key === key) return last.names;
  kept.set(doc, { key, names });
  return names;
}

/** The other names that still stand in the script, in cues or in action. A rename leaves its old name behind in the cast. */
export function namesInUse(names: OtherNames, paragraphs: readonly Paragraph[]): string[] {
  const left = new Set(names.keys());
  for (const paragraph of paragraphs) {
    if (!left.size) break;
    if (paragraph.type === "character") left.delete(cueCharacter(paragraph));
    else if (paragraph.type === "action" || paragraph.type === "general" || paragraph.type === "shot") {
      const text = paragraph.runs.map((run) => run.note ? "" : run.text).join("");
      for (const name of left) if (findMentions(text, name).length) left.delete(name);
    } else if (paragraph.silentCast) for (const name of Object.keys(paragraph.silentCast)) left.delete(name);
  }
  return [...names.keys()].filter((name) => !left.has(name));
}

export interface NameQuestion {
  /** The name that would become another name for `into`. */
  name: string;
  into: string;
  /** The cast's ID for `into`, which an answer of "different people" is kept under. */
  characterId: string;
}

/** Pairs of names that may be one person and that the writer has not answered yet. */
export function nameQuestions(doc: ScreenplayDoc, script: Script): NameQuestion[] {
  const stored = readStoredCast(doc), { registry } = castForScript(script, stored), names = otherNames(doc, script.paragraphs);
  const ids = new Map(registry.characters.map((person) => [person.displayName, person.id])), shown = new Map(registry.characters.map((person) => [person.id, person.displayName]));
  const asked = [
    ...introductionMatches(script, names).flatMap(({ name, character }) => ids.has(character) ? [{ name, into: character, characterId: ids.get(character)! }] : []),
    ...registry.suggestions.map(({ characterId, name }) => ({ name, into: shown.get(characterId)!, characterId })),
  ];
  return asked.filter(({ characterId, name }) => !stored.ignoredAliases.includes(aliasKey(characterId, name)));
}

/** The names are two people. The question is not asked again, here or in Table Read. */
export function keepApart(session: NamesSession, question: NameQuestion): void {
  session.undo.stopCapturing();
  ignoreAlias(session, question.characterId, question.name);
  session.undo.stopCapturing();
}

/** Which of two names the character goes by once they are one: a name with cues over one without, else the one chosen. */
export function mainName(script: Script, name: string, into: string): string {
  const cues = new Set(script.paragraphs.flatMap((p) => p.type === "character" ? [cueCharacter(p)] : []));
  return cues.has(name) && !cues.has(into) ? name : into;
}

/** Say that two names are the same person, as one Undo. Returns the name they go by. The script's words stay as they are. */
export function joinNames(session: NamesSession, name: string, into: string): string {
  if (session.readOnly) throw new Error("This script is read-only.");
  const { doc } = session, script = session.script();
  const main = mainName(script, name, into), other = main === into ? name : into;
  const stored = readStoredCast(doc), cast = storedCharacters(castForScript(script, stored).state);
  const people = identities(doc, script.paragraphs);
  const find = (wanted: string) => people.find((person) => person.displayName === wanted);
  const row = (person: CharacterIdentity): StoredCharacter => stored.characters.find(({ id }) => id === person.id) ?? cast.find(({ id }) => id === person.id)
    ?? { id: person.id, name: person.displayName, aliases: [...person.aliases], cueIds: [...person.cueIds], locked: false, voices: {} };
  const kept = find(main), joined = find(other);
  if (kept && kept === joined || main === other) return main;
  if (new Set([other, ...kept?.aliases ?? [], ...joined?.aliases ?? []]).size > MAX_NAMES) throw new Error(`${main} already has ${MAX_NAMES} other names.`);
  session.undo.stopCapturing();
  session.edit(() => {
    if (kept && joined) mergeStoredCharacters(session, joined.id, kept.id, [row(joined), row(kept)]);
    else if (joined) writeCast(session, { characters: [{ ...row(joined), name: main, aliases: [...joined.aliases, other] }] });
    else {
      const into = kept ? row(kept) : { id: crypto.randomUUID(), name: main, aliases: [], cueIds: [], locked: false, voices: {} };
      writeCast(session, { characters: [{ ...into, aliases: [...into.aliases, other] }] });
    }
  });
  session.undo.stopCapturing();
  return main;
}

/** Take one name back out of a character, as one Undo. A character that was joined comes back with the voice it had. */
export function separateName(session: NamesSession, name: string): void {
  if (session.readOnly) throw new Error("This script is read-only.");
  const { doc } = session;
  const owners = readStoredCast(doc).characters.filter((row) => row.aliases.some((alias) => normalizeCharacterName(alias) === name));
  if (!owners.length) return;
  session.undo.stopCapturing();
  session.edit(() => {
    const back = restoreJoined(doc, name);
    const leaving = new Set([name, ...back]);
    for (const { id } of owners) {
      for (const alias of rowOf(doc, id)?.aliases ?? []) if (leaving.has(normalizeCharacterName(alias))) doc.meta.delete(fieldKey(id, `alias.${alias}`));
      // A name saved by an older version sits in the row itself.
      const row = rowOf(doc, id);
      if (row?.aliases.some((alias) => leaving.has(normalizeCharacterName(alias)))) {
        doc.meta.set(ROW + id, { ...row, cueIds: row.cueIds ?? [], aliases: row.aliases.filter((alias) => !leaving.has(normalizeCharacterName(alias))) });
      }
      ignoreAlias(session, id, name);
    }
  });
  session.undo.stopCapturing();
}

/**
 * Say whether a character without a line is in a scene, as one Undo. Leaving `there` out takes back whatever was said.
 * A scene can hold an answer under one of the character's other names, so those go first.
 */
export function setAppearance(session: NamesSession, sceneId: string, name: string, there: boolean | undefined): void {
  if (session.readOnly) throw new Error("This script is read-only.");
  const names = otherNames(session.doc);
  session.undo.stopCapturing();
  session.edit(() => {
    const heading = session.doc.paragraphs().find((p) => p.type === "sceneHeading" && (p.sceneId ?? p.id) === sceneId);
    for (const said of Object.keys(heading?.silentCast ?? {})) if (said !== name && goesBy(names, said) === name) setSilentCast(session.doc, sceneId, said, undefined);
    setSilentCast(session.doc, sceneId, name, there);
  });
  session.undo.stopCapturing();
}

const rowOf = (doc: ScreenplayDoc, id: string) => readStoredCast(doc).characters.find((row) => row.id === id);

/** Bring back the character a join put away under this name. Returns the other names it had. */
function restoreJoined(doc: ScreenplayDoc, name: string): string[] {
  for (const key of [...doc.meta.keys()]) {
    if (!key.startsWith(FIELD) || doc.meta.get(key) !== true) continue;
    let pair: unknown;
    try { pair = JSON.parse(key.slice(FIELD.length)); } catch { continue; }
    if (!Array.isArray(pair) || pair[1] !== "deleted" || typeof pair[0] !== "string") continue;
    doc.meta.set(key, false);
    const row = rowOf(doc, pair[0]);
    if (row && normalizeCharacterName(row.name) === name) return row.aliases.map(normalizeCharacterName);
    doc.meta.set(key, true);
  }
  return [];
}

/**
 * Rename Character is about to change a name in the script. Names that contain it change with it (DANA REYES becomes
 * ROSE REYES), and so do silent characters' own rows. Call it inside the rename's edit.
 */
export function renameOtherNames(session: NamesSession, from: string, to: string): void {
  const next = to.toUpperCase();
  const renamed = (name: string) => findMentions(name, from).filter((mention) => mention.style === "caps").reverse()
    .reduce((text, { from: start, to: end }) => text.slice(0, start) + next + text.slice(end), name);
  const cues = new Set(session.doc.paragraphs().flatMap((p) => p.type === "character" ? [cueCharacter(p)] : []));
  for (const row of readStoredCast(session.doc).characters) {
    if (!row.aliases.length || row.aliases.length >= MAX_NAMES) continue;
    // The cast's own rename handles a name with cues.
    const name = cues.has(normalizeCharacterName(row.name)) || cues.has(from) ? row.name : renamed(row.name);
    const aliases = [...new Set([...row.aliases, ...row.aliases.map(renamed), ...(name === row.name ? [] : [row.name])])].filter((alias) => alias !== name);
    if (name !== row.name || aliases.length !== row.aliases.length) writeCast(session, { characters: [{ ...row, name, aliases }] });
  }
}
