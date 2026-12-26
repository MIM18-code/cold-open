// Cast fields use separate meta keys so disconnected writers can edit the same role without replacing maps.
// Legacy rows stay live defaults, read on every call. A v3 field wins only where a writer set that exact key.
// The engine reads them (stored-cast.ts); this writes them.
import type * as Y from "yjs";
import {
  CAST_CHARACTER_PREFIX as ROW_PREFIX, CAST_FIELD_PREFIX as FIELD_PREFIX, CAST_IGNORED_PREFIX as IGNORED_PREFIX, CAST_NARRATOR_PREFIX as NARRATOR_PREFIX,
  asIdentities, buildCharacterRegistry, cleanVoice, cueCharacter, normalizeCharacterName, readStoredCast as readCast,
  type CastBinding, type Paragraph, type ScreenplayDoc, type Script, type StoredCast, type StoredCharacter,
} from "@screenplay/engine";

import { isReadEngine } from "../../../shared/channels/table-read.ts";
import { LOCAL_ORIGIN, type DocumentSession } from "../../core/session.ts";
import { castForScript, type CastState } from "./cast-parse.ts";

export { LEGACY_CAST_KEY, type StoredCast, type StoredCharacter } from "@screenplay/engine";

const fieldKey = (id: string, field: string) => `${FIELD_PREFIX}${JSON.stringify([id, field])}`;

/** The parts of a document session a cast write needs. Read-only sessions are refused, never mutated. */
export interface CastSession {
  readonly doc: ScreenplayDoc;
  readonly readOnly: boolean;
  edit<T>(change: () => T): T;
}

export interface CastWrite {
  narrator?: Readonly<Record<string, string>>;
  /** Only the named characters and voice keys are written; everything else is left to other writers. */
  characters?: readonly StoredCharacter[];
  ignoredAliases?: readonly string[];
}

export const aliasKey = (characterId: string, name: string) => JSON.stringify([characterId, name]);
const ignoredKey = (characterId: string, name: string) => `${IGNORED_PREFIX}${aliasKey(characterId, name)}`;

/** The stored cast with the voices of engines this version has. */
export const readStoredCast = (doc: ScreenplayDoc): StoredCast => readCast(doc, isReadEngine);

/** Listen for any nested cast change. Returns the unsubscribe function. */
export function observeCast(doc: ScreenplayDoc, notify: () => void): () => void {
  doc.meta.observeDeep(notify);
  return () => doc.meta.unobserveDeep(notify);
}

function writeCharacter(doc: ScreenplayDoc, character: StoredCharacter): void {
  const key = (field: string) => fieldKey(character.id, field);
  const previous = readStoredCast(doc).characters.find((row) => row.id === character.id);
  if (doc.meta.get(key("deleted")) === true) doc.meta.set(key("deleted"), false);
  // Identity lives in v3 too, so these fields never depend on a legacy row that a restore or an old peer may drop.
  if (character.name && (character.name !== previous?.name || !doc.meta.has(key("name")))) doc.meta.set(key("name"), character.name);
  if (character.locked !== (previous?.locked ?? false)) doc.meta.set(key("locked"), character.locked);
  for (const alias of character.aliases) {
    if (alias && alias !== character.name) doc.meta.set(key(`alias.${alias}`), true);
  }
  for (const id of character.cueIds ?? []) doc.meta.set(key(`cue.${id}`), true);
  for (const [engine, voice] of Object.entries(character.voices)) {
    if (isReadEngine(engine) && cleanVoice(voice) !== undefined && voice !== previous?.voices[engine]) {
      doc.meta.set(key(`voice.${engine}`), voice);
    }
  }
}

/** Take other names away from a saved character. Call it inside an edit. */
export function dropNames(doc: ScreenplayDoc, id: string, names: ReadonlySet<string>): void {
  const row = () => readStoredCast(doc).characters.find((row) => row.id === id);
  const isGone = (alias: string) => names.has(normalizeCharacterName(alias));
  for (const alias of row()?.aliases ?? []) if (isGone(alias)) doc.meta.delete(fieldKey(id, `alias.${alias}`));
  // A name saved by an older version sits in the row itself.
  const old = row();
  if (old?.aliases.some(isGone)) doc.meta.set(ROW_PREFIX + id, { ...old, cueIds: old.cueIds ?? [], aliases: old.aliases.filter((alias) => !isGone(alias)) });
}

/** Take cues off a saved character's list. Call it inside an edit. */
export function dropCues(doc: ScreenplayDoc, id: string, cueIds: readonly string[]): void {
  for (const cue of cueIds) doc.meta.delete(fieldKey(id, `cue.${cue}`));
}

/**
 * Write a patch. Read-only sessions return false without touching the document. Diffing per character and
 * per engine is what keeps two writers' edits to different characters: no write replaces the whole cast.
 */
export function writeCast(session: CastSession, write: CastWrite): boolean {
  if (session.readOnly) return false;
  session.edit(() => {
    if (write.narrator) {
      for (const [engine, voice] of Object.entries(write.narrator)) {
        if (isReadEngine(engine) && cleanVoice(voice) !== undefined) {
          session.doc.meta.set(`${NARRATOR_PREFIX}${engine}`, voice);
        }
      }
    }
    for (const character of write.characters ?? []) writeCharacter(session.doc, character);
    for (const key of write.ignoredAliases ?? []) {
      if (key.length <= 400) session.doc.meta.set(`${IGNORED_PREFIX}${key}`, true);
    }
  });
  return true;
}

/**
 * Rename Character is about to change every cue under `from` to `to` in `script`. The cast follows, so the lines
 * keep their voice. A saved character that has `from` gets `to` as its main name, or as an alias when `from` was
 * an alias. The old main name is let go: a character given that name later is someone else. When `to` is already a saved character the lines join it, and that character's present name is saved
 * so it keeps its ID and voice (a character with no cues left has a row with the name already). A joined name that becomes the name of someone with no saved row goes to them. A character renamed whole joins it too, with their other names. Characters are read as Table Read
 * shows them now, which covers a name the saved row does not spell yet. Call it inside the edit that changes the cues, so one undo takes back both.
 */
export function renameStoredName(doc: ScreenplayDoc, script: Script, from: string, to: string): void {
  const old = normalizeCharacterName(from), next = normalizeCharacterName(to);
  // A longer name would make the saved row unreadable.
  if (!old || !next || next.length > 160) return;
  const stored = readStoredCast(doc);
  const rows = new Map(stored.characters.map((row) => [row.id, row]));
  const characters = castForScript(script, stored).registry.characters;
  const has = (name: string) => characters.find((c) => c.displayName === name || c.aliases.includes(name));
  const source = has(old), target = has(next);
  if (!source) return;
  // Only names are written; cues and voices are already stored. A name too long to read back is not written.
  const save = (id: string, name: string, aliases: string[]) => {
    if (name.length <= 160) writeCharacter(doc, { id, name, aliases, cueIds: [], locked: rows.get(id)!.locked, voices: {} });
  };
  // A saved character with no cues left is not in the script's characters, but its row still has its name. One who is
  // there under another name was typed over a moment ago: they keep their row, and the freed name goes to this character.
  const here = new Set(characters.map(({ id }) => id));
  const other = target ? rows.get(target.id) : stored.characters.find((row) => row.id !== source.id && !here.has(row.id) && [row.name, ...row.aliases].some((own) => normalizeCharacterName(own) === next));
  const isSaved = rows.has(source.id), isMain = source.displayName === old;
  if (source === target) {
    // One of the character's own names becomes the main one.
    if (isSaved && isMain) save(source.id, next, source.aliases);
    return;
  }
  if (target && other) save(target.id, target.displayName, target.aliases);
  if (isSaved && isMain) {
    if (other) mergeStoredCharacters({ doc, readOnly: false, edit: (change) => change() }, source.id, other.id, [], source.aliases);
    else save(source.id, next, source.aliases);
  } else if (isSaved && !other && !target) save(source.id, source.displayName, [...source.aliases, next]);
}

/**
 * Saved characters as this version keeps them, given the script's cues. A version up to beta 43 did not follow cues, so a
 * row can list only lines that were typed over since, and name a character who has other lines. Both names had the voice
 * there, and both keep it here: the row goes with the lines it lists, and the old name gets a row of its own.
 */
export function splitTypedOver(cues: readonly Paragraph[], rows: readonly StoredCharacter[]): StoredCharacter[] {
  const people = buildCharacterRegistry({ titlePage: [], paragraphs: [...cues] }, asIdentities(rows)).characters, byId = new Map(people.map((person) => [person.id, person]));
  const saved = new Set(rows.map(({ id }) => id));
  return rows.flatMap((row) => {
    const old = normalizeCharacterName(row.name), name = byId.get(row.id)?.displayName ?? old;
    if (name === old) return [row];
    const other = people.find((person) => person.displayName === old && !saved.has(person.id));
    return [{ ...row, name }, ...other ? [{ ...row, id: other.id, name: old, aliases: [], cueIds: other.cueIds }] : []];
  });
}

/** A .screenplay file has just been read: give each name that splitTypedOver finds a row, while Undo knows nothing of the file yet. */
export function settleStoredCast(session: DocumentSession): void {
  const rows = readStoredCast(session.doc).characters;
  if (!rows.length) return;
  const settled = splitTypedOver(session.script().paragraphs.filter((p) => p.type === "character"), rows);
  if (settled.length > rows.length) writeCast(session, { characters: settled.filter((row) => !rows.includes(row)) });
}

/**
 * Keep the saved cast's cue lists true to the writer's edits. A row lists the cues its character had when it was saved,
 * and when all of those carry another name the character counts as renamed. So a character who loses a cue and still
 * has others gets those listed instead: the lost line goes to whoever it names now, and the voice stays. The change
 * joins the edit's undo step. Returns a function that stops.
 */
export function followCues(session: DocumentSession): () => void {
  const { doc } = session;
  const isCue = (p: Paragraph) => p.type === "character";
  let paragraphs = doc.paragraphs();
  const observer = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    const previous = paragraphs;
    paragraphs = doc.paragraphs();
    if (transaction.origin !== LOCAL_ORIGIN || session.isWholeDraft(transaction) || previous === paragraphs) return;
    const patch = doc.patchedRange(previous, paragraphs);
    if (patch) {
      let i = patch.from;
      while (i < patch.to && !isCue(previous[i]!) && !isCue(paragraphs[i]!)) i++;
      if (i === patch.to) return;
    }
    const before = previous.filter(isCue), cues = paragraphs.filter(isCue);
    if (before.length === cues.length && before.every((cue, i) => cue === cues[i])) return;
    // Rename Character has written the cast itself.
    if ([...transaction.changed.get(doc.meta as Y.AbstractType<any>) ?? []].some((key) => key?.startsWith(FIELD_PREFIX))) return;
    const rows = readStoredCast(doc).characters;
    if (!rows.length) return;
    const names = new Map(cues.map((cue) => [cue.id, cueCharacter(cue)])), old = new Set(before);
    // A space counts as typing too: GUARD is still GUARD on the way to GUARD 2.
    const typed = new Set(cues.filter((cue) => !old.has(cue)).map(({ id }) => id));
    const people = buildCharacterRegistry({ titlePage: [], paragraphs: before }, asIdentities(rows)).characters;
    const changed = rows.flatMap((row) => {
      const person = people.find(({ id }) => id === row.id);
      const left = person?.cueIds.filter((id) => [person.displayName, ...person.aliases].includes(names.get(id) ?? "")) ?? [];
      if (!person || !left.length) return [];
      // A name typed over their cues is saved once the writer goes on to another cue, so nobody else can take it. Until then
      // it can be half typed: JOHN is JO for a moment, who may have lines.
      const isRenamed = person.displayName !== normalizeCharacterName(row.name), listed = row.cueIds?.length ? row.cueIds : [row.id];
      if (isRenamed && listed.some((id) => typed.has(id)) && !listed.some((id) => !typed.has(id) && names.get(id) === person.displayName)) return [];
      return isRenamed || left.length < person.cueIds.length ? [{ row, name: person.displayName, left }] : [];
    });
    if (changed.length) session.followEdit(() => {
      for (const { row, name, left } of changed) {
        writeCharacter(doc, { ...row, name, aliases: [], voices: {}, cueIds: left.filter((id) => !row.cueIds?.includes(id)) });
        dropCues(doc, row.id, (row.cueIds ?? []).filter((id) => !left.includes(id)));
      }
    });
  };
  doc.body.observe(observer);
  return () => doc.body.unobserve(observer);
}

export function storedCharacters(state: CastState): StoredCharacter[] {
  return state.cast.map((binding) => storedCharacter(binding, { ...binding.voices }));
}

/** Replace all cast rows; used by import and by a deliberate whole-ensemble assignment. */
export function writeCastState(session: CastSession, state: CastState): boolean {
  return writeCast(session, { narrator: state.narrator, characters: storedCharacters(state) });
}

/** Convert a binding the UI holds into the row a patch writes. */
export function storedCharacter(binding: CastBinding, voices: Record<string, string> = binding.voices): StoredCharacter {
  return {
    id: binding.id, name: binding.name, aliases: [...binding.aliases],
    cueIds: [...binding.cueIds], locked: binding.locked, voices,
  };
}

export function ignoreAlias(session: CastSession, characterId: string, name: string): boolean {
  return writeCast(session, { ignoredAliases: [aliasKey(characterId, name)] });
}

/**
 * The writer confirmed two names are one person. Voices move to the kept character only where it has no voice
 * for that engine; a lock on either row keeps the kept row locked. `known` supplies rows the UI has not written
 * yet, so confirming an alias before any other cast edit still works. `names` are the ones that go along: all of them,
 * unless a rename has just let the main one go.
 */
export function mergeStoredCharacters(
  session: CastSession, fromId: string, intoId: string, known: readonly StoredCharacter[] = [], names?: readonly string[],
): boolean {
  if (session.readOnly || fromId === intoId) return false;
  const current = readStoredCast(session.doc);
  const from = current.characters.find((c) => c.id === fromId) ?? known.find((c) => c.id === fromId);
  const into = current.characters.find((c) => c.id === intoId) ?? known.find((c) => c.id === intoId);
  if (!from || !into) return false;
  const joined = names ?? [from.name, ...from.aliases];
  session.edit(() => {
    writeCharacter(session.doc, {
      ...into,
      aliases: [...new Set([...into.aliases, ...joined])],
      cueIds: [...new Set([...(into.cueIds ?? []), ...(from.cueIds ?? [])])],
      locked: into.locked || from.locked,
      voices: { ...from.voices, ...into.voices },
    });
    // "Different people" stays answered for the kept character, except about a name that is now its own.
    const own = new Set([into.name, ...into.aliases, ...joined].map(normalizeCharacterName));
    for (const key of current.ignoredAliases) {
      const [id, name] = JSON.parse(key) as [string, string];
      if (id === fromId && !own.has(normalizeCharacterName(name))) session.doc.meta.set(ignoredKey(intoId, name), true);
    }
    session.doc.meta.set(fieldKey(fromId, "deleted"), true);
    if (joined.includes(from.name)) session.doc.meta.delete(ignoredKey(intoId, from.name));
  });
  return true;
}
