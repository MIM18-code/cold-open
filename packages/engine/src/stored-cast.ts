// The Table Read cast as the document keeps it: who the writer says each name is, and their voices. Cast fields use
// separate meta keys so disconnected writers can edit the same role without replacing maps. Legacy rows stay live
// defaults, read on every call. A v3 field wins only where a writer set that exact key. The app writes them.
import * as Y from "yjs";

import type { ScreenplayDoc } from "./doc.ts";
import type { CastBinding } from "./read-plan.ts";

export const LEGACY_CAST_KEY = "tableRead.cast.v1";
export const CAST_FIELD_PREFIX = "tableRead.cast.v3.character.";
export const CAST_CHARACTER_PREFIX = "tableRead.cast.v2.character.";
export const CAST_NARRATOR_PREFIX = "tableRead.cast.v2.narrator.";
export const CAST_IGNORED_PREFIX = "tableRead.cast.v2.ignored.";

export interface StoredCharacter {
  id: string;
  name: string;
  aliases: string[];
  cueIds?: string[];
  locked: boolean;
  voices: Record<string, string>;
}

export interface StoredCast {
  narrator: Record<string, string>;
  characters: StoredCharacter[];
  /** JSON-encoded `[characterId, name]` pairs the writer marked as different people. */
  ignoredAliases: string[];
}

export interface CastState { version: 1; cast: CastBinding[]; narrator: Record<string, string>; }

type IsEngine = (engine: string) => boolean;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function voices(value: unknown, isEngine: IsEngine): Record<string, string> {
  return object(value) ? Object.fromEntries(Object.entries(value).filter(([k, v]) => isEngine(k) && typeof v === "string" && v.length <= 120 && !/[\u0000-\u001f]/.test(v))) as Record<string, string> : {};
}

function aliases(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim() && v.length <= 160).slice(0, 20) : [];
}

/**
 * Cast metadata is untrusted (it may arrive from a collaborator or an imported JSON file). Both the old
 * `cast` array and the collaborative `characters` rows are accepted, so reading does not depend on storage.
 */
export function parseStoredCast(raw: unknown, isEngine: IsEngine = () => true): CastState {
  const root = object(raw) ? raw : {};
  const rows = Array.isArray(root.cast) ? root.cast : Array.isArray(root.characters) ? root.characters : [];
  return {
    version: 1,
    narrator: voices(root.narrator, isEngine),
    cast: rows.slice(0, 1000).flatMap((v) => {
      if (!object(v) || typeof v.id !== "string" || typeof v.name !== "string" || v.id.length > 160 || v.name.length > 160) return [];
      return [{
        id: v.id, name: v.name, aliases: aliases(v.aliases),
        cueIds: Array.isArray(v.cueIds) ? v.cueIds.filter((x): x is string => typeof x === "string" && x.length <= 160).slice(0, 10000) : [],
        voices: voices(v.voices, isEngine), locked: v.locked === true,
      }];
    }),
  };
}

const isMap = (value: unknown): value is Y.Map<unknown> => value instanceof Y.Map;
const isArray = (value: unknown): value is Y.Array<unknown> => value instanceof Y.Array;

export function cleanVoice(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 120 && !/[\u0000-\u001f]/.test(value) ? value : undefined;
}

function readVoices(value: unknown, isEngine: IsEngine): Record<string, string> {
  const out: Record<string, string> = {};
  if (isMap(value) || value instanceof Map) for (const [engine, voice] of value.entries()) {
    if (!isEngine(engine)) continue;
    const clean = cleanVoice(voice);
    if (clean !== undefined) out[engine] = clean;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** A history restore flattens nested Yjs maps to plain JSON, so a legacy row may be either shape. */
function readCharacter(id: string, value: unknown, isEngine: IsEngine): StoredCharacter | null {
  const plain = !isMap(value) && !!value && typeof value === "object" && !Array.isArray(value);
  if ((!isMap(value) && !plain) || !id || id.length > 160) return null;
  const get = (key: string): unknown => isMap(value) ? value.get(key) : (value as Record<string, unknown>)[key];
  const name = get("name");
  if (typeof name !== "string" || !name || name.length > 160) return null;
  const rawAliases = get("aliases"), rawCues = get("cueIds"), rawVoices = get("voices");
  const aliasArray = isArray(rawAliases) ? rawAliases.toArray() : Array.isArray(rawAliases) ? rawAliases : null;
  const cueArray = isArray(rawCues) ? rawCues.toArray() : Array.isArray(rawCues) ? rawCues : null;
  const voiceMap = plain && rawVoices && typeof rawVoices === "object" && !Array.isArray(rawVoices)
    ? new Map(Object.entries(rawVoices)) : rawVoices;
  return {
    id, name,
    aliases: aliasArray ? aliasArray
      .filter((v): v is string => typeof v === "string" && !!v && v.length <= 160).slice(0, 20) : [],
    cueIds: cueArray ? cueArray
      .filter((id): id is string => typeof id === "string" && id.length <= 160).slice(0, 10_000) : [],
    locked: get("locked") === true,
    voices: readVoices(voiceMap, isEngine),
  };
}

function parseIgnored(key: string): string | null {
  if (!key.startsWith(CAST_IGNORED_PREFIX)) return null;
  try {
    const pair: unknown = JSON.parse(key.slice(CAST_IGNORED_PREFIX.length));
    return Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === "string" && part.length <= 400)
      ? JSON.stringify([pair[0], pair[1]]) : null;
  } catch { return null; }
}

function legacyCast(value: unknown, isEngine: IsEngine): StoredCast {
  if (!value) return { narrator: {}, characters: [], ignoredAliases: [] };
  const parsed = parseStoredCast(value, isEngine);
  return {
    narrator: parsed.narrator,
    characters: parsed.cast.map((binding) => ({
      ...binding, aliases: [...binding.aliases], cueIds: [...binding.cueIds], voices: { ...binding.voices },
    })),
    ignoredAliases: [],
  };
}

function fieldPair(key: string): [string, string] | null {
  try {
    const pair: unknown = JSON.parse(key.slice(CAST_FIELD_PREFIX.length));
    return Array.isArray(pair) && pair.length === 2
      && pair.every((part) => typeof part === "string" && part.length <= 400)
      ? pair as [string, string] : null;
  } catch { return null; }
}

/**
 * Read old rows as defaults and overlay only the fields writers have edited. Never writes. `isEngine` limits the voices
 * to the ones for engines the caller has.
 */
export function readStoredCast(doc: ScreenplayDoc, isEngine: IsEngine = () => true): StoredCast {
  const legacy = legacyCast(doc.meta.get(LEGACY_CAST_KEY), isEngine);
  const narrator = { ...legacy.narrator };
  const characters = new Map(legacy.characters.map((row) => [row.id, row]));
  const ignored: string[] = [];
  const fields = new Map<string, Map<string, unknown>>();
  for (const [key, value] of doc.meta.entries()) {
    if (key.startsWith(CAST_FIELD_PREFIX)) {
      const pair = fieldPair(key);
      if (!pair) continue;
      const [id, field] = pair;
      let row = fields.get(id);
      if (!row) fields.set(id, row = new Map());
      row.set(field, value);
    } else if (key.startsWith(CAST_NARRATOR_PREFIX)) {
      const engine = key.slice(CAST_NARRATOR_PREFIX.length);
      const voice = isEngine(engine) ? cleanVoice(value) : undefined;
      if (voice !== undefined) narrator[engine] = voice;
    } else if (key.startsWith(CAST_CHARACTER_PREFIX)) {
      const character = readCharacter(key.slice(CAST_CHARACTER_PREFIX.length), value, isEngine);
      if (character) characters.set(character.id, character);
    } else if (key.startsWith(CAST_IGNORED_PREFIX)) {
      const pair = parseIgnored(key);
      if (pair && value === true) ignored.push(pair);
    }
  }
  for (const [id, row] of fields) {
    if (row.get("deleted") === true) { characters.delete(id); continue; }
    // The base is the live v1/v2 row, so an older peer's later edit still shows through fields v3 never wrote.
    const base = characters.get(id);
    const name = row.get("name") ?? base?.name;
    if (typeof name !== "string" || !name || name.length > 160 || !id || id.length > 160) continue;
    const aliases = new Set(base?.aliases ?? []), cueIds = new Set(base?.cueIds ?? []);
    const voices = { ...base?.voices };
    for (const [field, value] of row) {
      if (field.startsWith("voice.")) {
        const engine = field.slice(6), voice = cleanVoice(value);
        if (isEngine(engine) && voice !== undefined) voices[engine] = voice;
      } else if (field.startsWith("alias.") && value === true) aliases.add(field.slice(6));
      else if (field.startsWith("cue.") && value === true) cueIds.add(field.slice(4));
    }
    characters.set(id, {
      id, name, aliases: [...aliases].filter((alias) => alias && alias !== name && alias.length <= 160).sort().slice(0, 20),
      cueIds: [...cueIds].filter((cue) => cue && cue.length <= 160).sort().slice(0, 10_000),
      locked: row.has("locked") ? row.get("locked") === true : base?.locked === true,
      voices: Object.fromEntries(Object.entries(voices).sort(([a], [b]) => a.localeCompare(b))),
    });
  }
  return {
    narrator: Object.fromEntries(Object.entries(narrator).sort(([a], [b]) => a.localeCompare(b))),
    characters: [...characters.values()].sort((a, b) => a.id.localeCompare(b.id)),
    ignoredAliases: ignored.sort(),
  };
}
