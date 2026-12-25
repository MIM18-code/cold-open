// Two names for one character. The answer lives with the Table Read cast, which already keeps other names for a
// voice, so the reader, the reports, the panel and the planning views all count the same people.
import {
  CAST_FIELD_PREFIX, RENAME_TYPES, castIdentities, characterReport, cueCharacter, describedIn, findMentions, goesBy, introductionMatches, isOmitted, longerNames, normalizeCharacterName,
  omittedParagraphs, otherNames, renamedMentions, renameSilentCast, setSilentCast, spokenText, type CharacterIdentity, type Paragraph, type ScreenplayDoc, type Script,
} from "@screenplay/engine";

import { castForScript } from "../table-read/cast-parse.ts";
import { aliasKey, dropCues, dropNames, ignoreAlias, mergeStoredCharacters, readStoredCast, storedCharacters, writeCast, type CastSession, type StoredCharacter } from "../table-read/cast-store.ts";

/** What readStoredCast reads back of a character's other names. */
const MAX_NAMES = 20;

export { namesInUse, otherNames } from "@screenplay/engine";

export interface NamesSession extends CastSession {
  script(): Script;
  readonly undo: { stopCapturing(): void };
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

/** The names the writer has said are someone other than whoever has this one. */
export function apartFrom(doc: ScreenplayDoc, name: string): string[] {
  const own = new Map(castIdentities(doc, doc.paragraphs()).map((person) => [person.id, [person.displayName, ...person.aliases]]));
  return readStoredCast(doc).ignoredAliases.flatMap((key) => {
    const [id, other] = JSON.parse(key) as [string, string], names = own.get(id) ?? [];
    return names.includes(name) ? [other] : other === name ? names : [];
  });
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
  const people = castIdentities(doc, script.paragraphs);
  const find = (wanted: string) => people.find((person) => person.displayName === wanted);
  const saved = (person: CharacterIdentity) => stored.characters.find(({ id }) => id === person.id);
  // A saved name can have been typed over since. The join is between the names the script has now.
  const row = (person: CharacterIdentity): StoredCharacter => ({
    ...saved(person) ?? cast.find(({ id }) => id === person.id) ?? { id: person.id, aliases: [...person.aliases], cueIds: [...person.cueIds], locked: false, voices: {} },
    name: person.displayName,
  });
  const kept = find(main), joined = find(other);
  if (kept && kept === joined || main === other) return main;
  if (new Set([other, ...kept?.aliases ?? [], ...joined?.aliases ?? []]).size > MAX_NAMES) throw new Error(`${main} already has ${MAX_NAMES} other names.`);
  session.undo.stopCapturing();
  session.edit(() => {
    writeCast(session, { characters: [kept, joined].filter((person) => person && saved(person) && normalizeCharacterName(saved(person)!.name) !== person.displayName).map((person) => row(person!)) });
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

/** Put the other names a file came with in the cast, as if they had been joined here. */
export function keepCastNames(session: CastSession, castNames: Readonly<Record<string, string>>): void {
  const people = new Map(castIdentities(session.doc, session.doc.paragraphs()).map((person) => [person.displayName, person]));
  const rows = new Map<string, StoredCharacter & { cueIds: string[] }>();
  for (const [other, name] of Object.entries(castNames)) {
    const person = people.get(name);
    const row = rows.get(name) ?? { id: person?.id ?? crypto.randomUUID(), name, aliases: [], cueIds: [...person?.cueIds ?? []], locked: false, voices: {} };
    rows.set(name, row);
    if (row.aliases.length >= MAX_NAMES) continue;
    row.aliases.push(other);
    row.cueIds.push(...people.get(other)?.cueIds ?? []);
  }
  writeCast(session, { characters: [...rows.values()] });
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
    // Their lines leave with them, or the kept character's voice would follow those once its own line is gone.
    const lines = doc.paragraphs().filter((p) => p.type === "character" && leaving.has(cueCharacter(p))).map((p) => p.id);
    for (const { id } of owners) {
      dropNames(doc, id, leaving);
      dropCues(doc, id, lines);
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

/**
 * Bring back the character a join put away under this name. Returns the other names it had. A rename puts characters
 * away too, so with several of the name it is the one with most of the lines that have the name now.
 */
function restoreJoined(doc: ScreenplayDoc, name: string): string[] {
  const lines = new Set(doc.paragraphs().flatMap((p) => p.type === "character" && cueCharacter(p) === name ? [p.id] : []));
  let found: { key: string; row: StoredCharacter; lines: number } | undefined;
  for (const key of [...doc.meta.keys()]) {
    if (!key.startsWith(CAST_FIELD_PREFIX) || doc.meta.get(key) !== true) continue;
    let pair: unknown;
    try { pair = JSON.parse(key.slice(CAST_FIELD_PREFIX.length)); } catch { continue; }
    if (!Array.isArray(pair) || pair[1] !== "deleted" || typeof pair[0] !== "string") continue;
    doc.meta.set(key, false);
    const row = rowOf(doc, pair[0]);
    doc.meta.set(key, true);
    if (!row || normalizeCharacterName(row.name) !== name) continue;
    const has = (row.cueIds ?? []).filter((id) => lines.has(id)).length;
    if (!found || has > found.lines) found = { key, row, lines: has };
  }
  if (!found) return [];
  doc.meta.set(found.key, false);
  return found.row.aliases.map(normalizeCharacterName);
}

/** Every name a heading's marks and arc notes have. */
const marked = (p: Paragraph): string[] => [...Object.keys(p.silentCast ?? {}), ...describedIn(p.fdx)];
const changedIn = (text: string, from: string, next: string, others: readonly string[]) => renamedMentions(text, from, next, others).reverse()
  .reduce((out, { from: start, to: end }) => out.slice(0, start) + next + out.slice(end), text);

/** How many omitted scenes have the name. They keep it through a rename. */
export function omittedWith(script: Script, name: string): number {
  return script.paragraphs.filter((p) => isOmitted(p) && omittedParagraphs(p).some((inside) => inside.type === "character" ? cueCharacter(inside) === name
    : marked(inside).includes(name) || RENAME_TYPES.has(inside.type) && findMentions(spokenText(inside), name).length > 0)).length;
}

/** The characters whose longer name this rename turns into the new one, so that they become one person with it: YOUNG WOMAN when WOMAN becomes Young Mother. */
export function renameMerges(doc: ScreenplayDoc, script: Script, from: string, to: string): string[] {
  const next = to.trim().replace(/\s+/g, " ").toUpperCase(), names = otherNames(doc, script.paragraphs), others = [...longerNames(script.paragraphs, from, names), ...apartFrom(doc, from)];
  if (!next || next === from) return [];
  return characterReport(script, null).map(({ name }) => name).filter((name) => name !== from && name !== next && goesBy(names, name) !== goesBy(names, from) && changedIn(name, from, next, others) === next);
}

/**
 * Rename Character is about to change a name in the script. Names that contain it change with it (DANA REYES becomes
 * ROSE REYES) where the rename changes them in the script, and so do silent characters' own rows and what the scenes say
 * about them. Another name that changed is let go, as a main name is. Call it inside the rename's edit.
 */
export function renameOtherNames(session: NamesSession, from: string, to: string): void {
  const { doc } = session, next = to.toUpperCase(), paragraphs = doc.paragraphs();
  const joined = otherNames(doc, paragraphs), same = new Set([goesBy(joined, from), goesBy(joined, next)]);
  const others = [...longerNames(paragraphs, from).filter((name) => !same.has(goesBy(joined, name))), ...apartFrom(doc, from)];
  const change = (text: string) => changedIn(text, from, next, others);
  const texts = paragraphs.filter((p) => RENAME_TYPES.has(p.type)).map(spokenText).map((before) => ({ before, after: change(before) }));
  // OLD MAN stays when MAN is renamed and the script has him only as "an old man", in a heading or nowhere: nothing says
  // he is the same person.
  const renamed = (name: string) => {
    const changed = change(name);
    return changed === name || name === from || texts.some(({ before, after }) => before !== after
      && findMentions(before.toUpperCase(), name).length && findMentions(after.toUpperCase(), changed).length) ? changed : name;
  };
  const cuesIn = (list: readonly Paragraph[]) => new Set(list.flatMap((p) => p.type === "character" ? [cueCharacter(p)] : []));
  const cues = cuesIn(paragraphs), omitted = paragraphs.flatMap(omittedParagraphs), omittedCues = cuesIn(omitted);
  // Someone goes on having a name that the script still has after the rename, or that an omitted scene has.
  const has = (list: readonly string[], name: string) => list.some((text) => findMentions(text, name).length);
  const textsAfter = texts.map(({ after }) => after), omittedTexts = omitted.filter((p) => RENAME_TYPES.has(p.type)).map(spokenText);
  const omittedMarks = new Set(omitted.flatMap(marked));
  const stays = (name: string) => omittedCues.has(name) || omittedMarks.has(name) || has(omittedTexts, name) || name !== from && (cues.has(name) || has(textsAfter, name));
  const people = castIdentities(doc, paragraphs);
  const isSomeoneElse = (name: string, id: string) => people.some((person) => person.id !== id && [person.displayName, ...person.aliases].includes(name));
  // Names the cast still leads somewhere: a scene that has one of them needs no change.
  const known = new Set<string>();
  const rows = readStoredCast(doc).characters;
  for (const row of rows) {
    if (!row.aliases.length) continue;
    // The cast's own rename handles a name with cues.
    const name = cues.has(normalizeCharacterName(row.name)) ? row.name : renamed(row.name);
    const changes = row.aliases.map((alias) => ({ alias, to: renamed(alias) })).filter(({ alias, to }) => to !== alias);
    const gone = new Set(changes.map(({ alias }) => alias).filter((alias) => !stays(alias)));
    // The new name is the renamed character's, whoever else had a name that now reads the same.
    const added = changes.map(({ to }) => to).filter((alias) => !isSomeoneElse(alias, row.id) && (alias !== next || same.has(normalizeCharacterName(row.name))));
    const aliases = [...new Set([...row.aliases.filter((alias) => !gone.has(alias)), ...added])].filter((alias) => alias !== name);
    if (aliases.length > MAX_NAMES) { for (const kept of [row.name, ...row.aliases]) known.add(normalizeCharacterName(kept)); continue; }
    const other = name === row.name ? undefined : rows.find(({ id, name: own }) => id !== row.id && normalizeCharacterName(own) === name);
    if (other) mergeStoredCharacters(session, row.id, other.id, [], aliases);
    else {
      if (name !== row.name || added.length) writeCast(session, { characters: [{ ...row, name, aliases }] });
      if (gone.size) dropNames(doc, row.id, gone);
    }
    for (const kept of [name, ...aliases]) known.add(normalizeCharacterName(kept));
  }
  for (const name of new Set(paragraphs.flatMap(marked))) {
    if (name === from || cues.has(name) || known.has(name)) continue;
    const changed = renamed(name);
    if (changed !== name) renameSilentCast(doc, name, changed);
  }
}
