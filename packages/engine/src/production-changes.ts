import { asCastNames } from "./cast-names.ts";
import { NON_PRINTING, type Paragraph, type Script } from "./model.ts";
import { hashText } from "./proofread.ts";
import type { Pagination } from "./pagination.ts";
import { absentIn, goesBy, type OtherNames } from "./reports.ts";
import { sceneBlocks, sceneSummaries } from "./structure.ts";
import { isOmitted } from "./revisions.ts";
import { printedTagPlacements, tagDefinitions } from "./tags.ts";

export const BACKLOT_BASELINE = "backlot.handoffBaseline";
export interface ProductionScene {
  sceneId: string;
  headingId: string;
  number?: string;
  heading: string;
  /** Fingerprint of the printable body. Older handoffs have no text baseline. */
  bodyHash?: string;
  /** Local-only fingerprints for finding a changed line in the current script. */
  lineHashes?: string[];
  omitted: boolean;
  /** Who speaks in the scene. */
  characters: string[];
  /** Who the writer has in the scene without a line, and who they say is not in it. Handoffs up to beta 43 have neither. */
  silent?: string[];
  absent?: string[];
  tags: { id: string; category: string; label: string }[];
  eighths: number;
}
export interface ProductionSnapshot {
  version: 1;
  scenes: ProductionScene[];
  /** The other names the scenes' names were read through (Script.castNames). */
  castNames?: Record<string, string>;
}
export interface BacklotBaseline extends ProductionSnapshot { sentAt: string; projectId: string; revision?: number }
/** How a character is in a scene: with a line, without one, or not at all though the action names them. */
export type CastAppearance = "speaks" | "silent" | "absent";
export type ProductionChangeKind = "added" | "omitted" | "restored" | "moved" | "heading" | "characters" | "tags" | "length";
export interface ProductionChange {
  sceneId: string;
  kinds: ProductionChangeKind[];
  // Backlot v1 checks all changed rows but rejects new strings in kinds. These optional fields allow
  // a text or number change alone to trigger a schedule check even on a Mac running an older Backlot.
  textChanged?: true;
  numberChanged?: true;
  before: ProductionScene | null;
  after: ProductionScene | null;
  previousPosition: number | null;
  position: number | null;
  eighthsDelta: number;
  review?: { scheduled: boolean; issuedCallSheet: boolean; needsBacklotReview: boolean };
}
export interface ProductionChanges { version: 1; baselineSentAt: string | null; scenes: ProductionChange[] }

// Bound extra baseline data even for unusually long documents. All scenes still get a body fingerprint.
const MAX_LINE_HASHES = 16_384;
const printedText = (p: Paragraph) => p.runs.filter(r => !r.note).map(r => r.text).join("");
const namesOf = (castNames: Record<string, string> | undefined): OtherNames => new Map(Object.entries(castNames ?? {}));
const lineHash = (p: Paragraph) => hashText(p.type + "\n" + printedText(p));

/** The scenes as production sees them. A character is named as `script.castNames` has it: see withCastNames(). */
export function productionSnapshot(script: Script, pagination?: Pagination): ProductionSnapshot {
  const definitions = new Map(tagDefinitions(script).map(d => [d.number, d]));
  const blocks = sceneBlocks(script.paragraphs);
  const castNames = asCastNames(script.castNames), names = namesOf(castNames);
  let remaining = MAX_LINE_HASHES;
  return { version: 1, ...(castNames ? { castNames } : {}), scenes: sceneSummaries(script, { pagination, names }).map((scene, i) => {
    const block = blocks[i]!, tags = new Map<string, ProductionScene["tags"][number]>();
    for (let j = block.start; j < block.end; j++) for (const { number } of printedTagPlacements(script.paragraphs[j]!)) {
      const d = definitions.get(number);
      const tag = d ? { id: d.id || `number:${number}`, category: d.category, label: d.label }
        : { id: `number:${number}`, category: "Unresolved category", label: number };
      tags.set(tag.id, tag);
    }
    // Like the staged FDX, skip private notes and formatting, and keep printed text after a nonprinting
    // section until the next heading. Save only a fingerprint, never a second copy of the scene.
    const hashes: string[] = [];
    const end = blocks[i + 1]?.start ?? script.paragraphs.length;
    for (let j = block.start + 1; j < end; j++) {
      const p = script.paragraphs[j]!;
      if (!NON_PRINTING.has(p.type)) hashes.push(lineHash(p));
    }
    const includeLines = hashes.length <= remaining;
    if (includeLines) remaining -= hashes.length;
    return { sceneId: scene.sceneId, headingId: scene.headingId, number: scene.number, heading: scene.heading,
      bodyHash: hashText(hashes.join(".")), ...(includeLines ? { lineHashes: hashes } : {}),
      omitted: isOmitted(script.paragraphs[block.start]!), characters: [...scene.characters].sort(),
      silent: scene.silent, absent: absentIn(script.paragraphs[block.start], scene.characters, names),
      tags: [...tags.values()].sort((a, b) => a.id.localeCompare(b.id)), eighths: scene.eighths };
  }) };
}

/**
 * First changed printable paragraph from the captured draft, keyed by Cold Open scene ID. Only the
 * fingerprints survive a handoff. A deletion must not present an unchanged following line as new.
 */
export function changedSceneLines(script: Script, baseline: BacklotBaseline | null, current: ProductionSnapshot): Map<string, string> {
  const result = new Map<string, string>();
  if (!baseline) return result;
  const previous = new Map(baseline.scenes.map(s => [s.sceneId, s]));
  const blocks = sceneBlocks(script.paragraphs);
  current.scenes.forEach((scene, i) => {
    const old = previous.get(scene.sceneId);
    const before = old?.lineHashes, after = scene.lineHashes;
    if (!before || !after || !old?.bodyHash || !scene.bodyHash || old.bodyHash === scene.bodyHash || blocks[i]?.sceneId !== scene.sceneId) return;
    // Match unchanged lines even when earlier cuts shifted them, including repeated dialogue.
    const unchanged = new Map<string, number>();
    for (const hash of before) unchanged.set(hash, (unchanged.get(hash) ?? 0) + 1);
    const end = blocks[i + 1]?.start ?? script.paragraphs.length;
    for (let j = blocks[i]!.start + 1, index = 0; j < end; j++) {
      const p = script.paragraphs[j]!;
      if (NON_PRINTING.has(p.type)) continue;
      const hash = after[index++];
      if (!hash) return;
      const count = unchanged.get(hash) ?? 0;
      if (count) {
        unchanged.set(hash, count - 1);
        continue;
      }
      if (lineHash(p) !== hash) return;
      const line = printedText(p).trim();
      if (!line) continue;
      result.set(scene.sceneId, line.length > 180 ? line.slice(0, 179).replace(/[\uD800-\uDBFF]$/, "") + "…" : line);
      return;
    }
    if (before.length > after.length) result.set(scene.sceneId, "Text removed");
  });
  return result;
}

/** Metadata and IPC snapshots are untrusted, including native documents from collaborators. */
export function isProductionSnapshot(value: unknown): value is ProductionSnapshot {
  const v = value as ProductionSnapshot | undefined;
  const isHash = (h: unknown) => typeof h === "string" && /^[0-9a-z]{1,11}$/.test(h);
  let remaining = MAX_LINE_HASHES;
  // Through Array.from, because every() skips holes: a list of holes would pass and break backlotChanges.
  const all = <T,>(list: readonly T[], test: (item: T) => unknown) => Array.from(list).every(test);
  const isNames = (list: unknown) => Array.isArray(list) && all(list, c => typeof c === "string");
  return !!v && v.version === 1 && (v.castNames === undefined || !!v.castNames && typeof v.castNames === "object") && Array.isArray(v.scenes) && v.scenes.length <= 10000 &&
    new Set(Array.from(v.scenes, s => s?.sceneId)).size === v.scenes.length && all(v.scenes, s => s &&
      [s.sceneId, s.headingId, s.heading].every(t => typeof t === "string" && t.length <= 20000) &&
      (s.bodyHash === undefined || isHash(s.bodyHash)) &&
      (s.lineHashes === undefined || (Array.isArray(s.lineHashes) && (remaining -= s.lineHashes.length) >= 0 && all(s.lineHashes, isHash))) &&
      (s.number === undefined || typeof s.number === "string") && typeof s.omitted === "boolean" &&
      Number.isSafeInteger(s.eighths) && s.eighths >= 0 && isNames(s.characters) &&
      (s.silent === undefined || isNames(s.silent)) && (s.absent === undefined || isNames(s.absent)) &&
      Array.isArray(s.tags) && all(s.tags, t => t && [t.id, t.category, t.label].every(x => typeof x === "string")));
}
export function backlotBaseline(value: unknown): BacklotBaseline | null {
  const v = value as BacklotBaseline;
  return isProductionSnapshot(v) && typeof v.sentAt === "string" && typeof v.projectId === "string" &&
    (v.revision === undefined || Number.isSafeInteger(v.revision) && v.revision >= 0) ? v : null;
}

// The wire format does not need the local fingerprints or any of the text they represent.
function reviewScene(scene: ProductionScene | null): ProductionScene | null {
  if (!scene) return null;
  const { lineHashes, bodyHash, ...fields } = scene;
  return fields;
}

function sameTags(a: readonly ProductionScene["tags"][number][], b: readonly ProductionScene["tags"][number][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!, right = b[i]!;
    if (left.id !== right.id || left.category !== right.category || left.label !== right.label) return false;
  }
  return true;
}

/** A scene of an earlier handoff with its people named as the writer names them now: joining two names moves nobody. */
function renamedScene(scene: ProductionScene, names: OtherNames): ProductionScene {
  const people = (list: readonly string[], speaking: readonly string[] = []) =>
    [...new Set(list.map(name => goesBy(names, name)))].filter(name => !speaking.includes(name)).sort();
  const characters = people(scene.characters);
  return { ...scene, characters, ...(scene.silent ? { silent: people(scene.silent, characters) } : {}), ...(scene.absent ? { absent: people(scene.absent, characters) } : {}) };
}

/** What changed for each character of a scene, for the reviewer. Someone an older handoff said nothing about is left out. */
export function castChanges(before: ProductionScene, after: ProductionScene): { name: string; from: CastAppearance | null; to: CastAppearance | null }[] {
  const states = (scene: ProductionScene) => new Map<string, CastAppearance>([
    ...(scene.absent ?? []).map((name): [string, CastAppearance] => [name, "absent"]), ...(scene.silent ?? []).map((name): [string, CastAppearance] => [name, "silent"]),
    ...scene.characters.map((name): [string, CastAppearance] => [name, "speaks"]),
  ]);
  const old = states(before), now = states(after);
  return [...new Set([...old.keys(), ...now.keys()])].sort().flatMap(name => {
    const from = old.get(name) ?? null, to = now.get(name) ?? null;
    return from === to || !from && (to === "silent" && !before.silent || to === "absent" && !before.absent) ? [] : [{ name, from, to }];
  });
}

export function backlotChanges(baseline: BacklotBaseline | null, current: ProductionSnapshot): ProductionChanges {
  const names = namesOf(asCastNames(current.castNames));
  const old = (baseline?.scenes ?? []).map(scene => names.size ? renamedScene(scene, names) : scene);
  const beforeById = new Map<string, ProductionScene>(), beforeIndex = new Map<string, number>();
  old.forEach((s, i) => { beforeById.set(s.sceneId, s); beforeIndex.set(s.sceneId, i + 1); });
  const afterById = new Map<string, ProductionScene>(), afterIndex = new Map<string, number>();
  current.scenes.forEach((s, i) => { afterById.set(s.sceneId, s); afterIndex.set(s.sceneId, i + 1); });
  // Insertions and deletions alone do not move surviving scenes.
  const oldPositions = new Map<string, number>(), newPositions = new Map<string, number>();
  let oldPos = 0, newPos = 0;
  for (const s of old) if (afterById.has(s.sceneId)) oldPositions.set(s.sceneId, oldPos++);
  for (const s of current.scenes) if (beforeById.has(s.sceneId)) newPositions.set(s.sceneId, newPos++);
  const ids = [...current.scenes.map(s => s.sceneId), ...old.filter(s => !afterById.has(s.sceneId)).map(s => s.sceneId)];
  const scenes: ProductionChange[] = [];
  for (const id of ids) {
    const before = beforeById.get(id) ?? null, after = afterById.get(id) ?? null;
    const kinds: ProductionChangeKind[] = [];
    if (!before) kinds.push("added");
    else if (!after) kinds.push("omitted");
    else {
      if (before.omitted !== after.omitted) kinds.push(after.omitted ? "omitted" : "restored");
      if (oldPositions.get(id) !== newPositions.get(id)) kinds.push("moved");
      if (before.heading !== after.heading) kinds.push("heading");
      if (castChanges(before, after).length) kinds.push("characters");
      if (!sameTags(before.tags, after.tags)) kinds.push("tags");
      // Drafts sent before beta 50 counted an omitted scene as an eighth.
      if (before.eighths !== after.eighths && !(before.omitted && after.omitted)) kinds.push("length");
    }
    const textChanged = before?.bodyHash !== undefined && after?.bodyHash !== undefined && before.bodyHash !== after.bodyHash;
    const numberChanged = before && after && (before.number?.trim() || "") !== (after.number?.trim() || "");
    if (kinds.length || textChanged || numberChanged) scenes.push({ sceneId: id, kinds, before: reviewScene(before), after: reviewScene(after),
      ...(textChanged ? { textChanged: true } : {}), ...(numberChanged ? { numberChanged: true } : {}),
      previousPosition: before ? beforeIndex.get(id)! : null, position: after ? afterIndex.get(id)! : null,
      eighthsDelta: (after?.eighths ?? 0) - (before?.eighths ?? 0) });
  }
  return { version: 1, baselineSentAt: baseline?.sentAt ?? null, scenes };
}
