import {
  asIdentities, buildCharacterRegistry, parseStoredCast, readRoles, reconcileCast, type CastState, type CharacterRegistry, type Script,
} from "@screenplay/engine";
import { isReadEngine } from "../../../shared/channels/table-read.ts";

export type { CastState } from "@screenplay/engine";

/** Cast metadata of any shape, with the voices of engines this version has. */
export const parseCast = (raw: unknown): CastState => parseStoredCast(raw, isReadEngine);

/** The cast reconciled with the script, plus the registry that explains how cue names became characters. */
export function castForScript(script: Script, raw: unknown): { state: CastState; registry: CharacterRegistry } {
  const previous = parseCast(raw);
  const registry = buildCharacterRegistry(script, asIdentities(previous.cast));
  const roles = readRoles(script, registry.characters);
  // A character still in the script with nothing to say has no role. Its saved voice must not pass, through a
  // cue it used to have, to the character that cue names now.
  const speaking = new Set(roles.map((role) => role.id)), silent = new Set(registry.characters.map((identity) => identity.id).filter((id) => !speaking.has(id)));
  return { state: { version: 1, narrator: previous.narrator, cast: reconcileCast(roles, previous.cast.filter((binding) => !silent.has(binding.id))) }, registry };
}

export function currentCast(script: Script, raw: unknown): CastState {
  return castForScript(script, raw).state;
}
