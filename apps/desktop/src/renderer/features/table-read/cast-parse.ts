import {
  buildCharacterRegistry, readRoles, reconcileCast, type CastBinding, type CharacterRegistry, type Script,
} from "@screenplay/engine";
import { isReadEngine } from "../../../shared/channels/table-read.ts";

export interface CastState { version: 1; cast: CastBinding[]; narrator: Record<string, string>; }

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function voices(value: unknown): Record<string, string> {
  return object(value) ? Object.fromEntries(Object.entries(value).filter(([k, v]) => isReadEngine(k) && typeof v === "string" && v.length <= 120 && !/[\u0000-\u001f]/.test(v))) as Record<string, string> : {};
}

function aliases(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim() && v.length <= 160).slice(0, 20) : [];
}

/**
 * Cast metadata is untrusted (it may arrive from a collaborator or an imported JSON file). Both the old
 * `cast` array and the collaborative `characters` rows are accepted, so reading does not depend on storage.
 */
export function parseCast(raw: unknown): CastState {
  const root = object(raw) ? raw : {};
  const rows = Array.isArray(root.cast) ? root.cast : Array.isArray(root.characters) ? root.characters : [];
  return {
    version: 1,
    narrator: voices(root.narrator),
    cast: rows.slice(0, 1000).flatMap((v) => {
      if (!object(v) || typeof v.id !== "string" || typeof v.name !== "string" || v.id.length > 160 || v.name.length > 160) return [];
      return [{
        id: v.id, name: v.name, aliases: aliases(v.aliases),
        cueIds: Array.isArray(v.cueIds) ? v.cueIds.filter((x): x is string => typeof x === "string" && x.length <= 160).slice(0, 10000) : [],
        voices: voices(v.voices), locked: v.locked === true,
      }];
    }),
  };
}

/** The cast reconciled with the script, plus the registry that explains how cue names became characters. */
export function castForScript(script: Script, raw: unknown): { state: CastState; registry: CharacterRegistry } {
  const previous = parseCast(raw);
  const stored = previous.cast.map((binding) => ({
    id: binding.id, displayName: binding.name, aliases: binding.aliases,
    // Older collaborative rows stored only the first cue ID.
    cueIds: binding.cueIds.length ? binding.cueIds : [binding.id],
  }));
  const registry = buildCharacterRegistry(script, stored);
  const roles = readRoles(script, registry.characters);
  // A character still in the script with nothing to say has no role. Its saved voice must not pass, through a
  // cue it used to have, to the character that cue names now.
  const speaking = new Set(roles.map((role) => role.id)), silent = new Set(registry.characters.map((identity) => identity.id).filter((id) => !speaking.has(id)));
  return { state: { version: 1, narrator: previous.narrator, cast: reconcileCast(roles, previous.cast.filter((binding) => !silent.has(binding.id))) }, registry };
}

export function currentCast(script: Script, raw: unknown): CastState {
  return castForScript(script, raw).state;
}
