import type { Scene, ScreenplayDoc } from "@screenplay/engine";
import { BOARD_ART_BYTES, NATIVE_DRAFT_BYTES } from "../../../shared/draft-limits.ts";
import { sizeWithMetadata } from "../../core/fileformat.ts";
import type { DocumentSession } from "../../core/session.ts";

// One identity per shot, separate keys for placement, caption, framing and art. For example a co-writer
// moving the shot never writes back an old drawing. The identity alone decides whether a shot still exists.
export const SHOT_PREFIX = "workbench.shot.";
const key = (id: string) => SHOT_PREFIX + id;
export const FRAMINGS = ["Wide", "Medium", "Close-up", "Extreme close-up", "Two-shot", "Over the shoulder", "Point of view", "Insert"] as const;
export type Framing = typeof FRAMINGS[number];
export const MAX_NOTE = 500;
export const MAX_ART = 160 * 1024;
export const MAX_BOARD_ART = BOARD_ART_BYTES;
export interface Shot {
  id: string;
  sceneId: string;
  position: number;
  framing: Framing;
  note: string;
  image: string;
}

const fields = ["place", "note", "framing", "image"];
const validId = (id: string) => /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const validImage = (image: unknown): image is string => typeof image === "string" && image.length <= MAX_ART
  && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image);

export function shotCount(doc: ScreenplayDoc): number {
  let count = 0;
  for (const name of doc.meta.keys()) {
    if (name.startsWith(SHOT_PREFIX) && validId(name.slice(SHOT_PREFIX.length)) && doc.meta.get(name) === true) count++;
  }
  return count;
}

export function readShot(doc: ScreenplayDoc, id: string, previous?: Shot): Shot | undefined {
  const stem = key(id);
  if (!validId(id) || doc.meta.get(stem) !== true) return;
  const place = doc.meta.get(stem + ".place") as Partial<Shot> | undefined;
  const framing = doc.meta.get(stem + ".framing") as Framing;
  const image = doc.meta.get(stem + ".image"), note = doc.meta.get(stem + ".note");
  const sceneId = typeof place?.sceneId === "string" ? place.sceneId : "";
  const position = typeof place?.position === "number" && Number.isFinite(place.position) ? place.position : 0;
  const size = FRAMINGS.includes(framing) ? framing : FRAMINGS[0];
  const caption = typeof note === "string" ? note.slice(0, MAX_NOTE) : "";
  const picture = previous && previous.image === image ? previous.image : validImage(image) ? image : "";
  if (previous && previous.sceneId === sceneId && previous.position === position && previous.framing === size
    && previous.note === caption && previous.image === picture) return previous;
  return { id, sceneId, position, framing: size, note: caption, image: picture };
}

export function shots(doc: ScreenplayDoc, scenes: readonly Scene[] = doc.scenes(), previous?: readonly Shot[]): Shot[] {
  const byId = previous && new Map(previous.map(shot => [shot.id, shot]));
  const byScene = new Map(scenes.map((scene, index) => [scene.sceneId, index]));
  const result: Shot[] = [];
  for (const name of doc.meta.keys()) {
    if (!name.startsWith(SHOT_PREFIX)) continue;
    const id = name.slice(SHOT_PREFIX.length);
    const shot = readShot(doc, id, byId?.get(id));
    if (shot) result.push(shot);
  }
  // Keep each removed scene and the unassigned shots in separate groups at the end.
  // That gives the board's arrows, moveShot and the PDF the same neighbors.
  const index = (id: string) => byScene.get(id) ?? scenes.length;
  const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
  return result.sort((a, b) => index(a.sceneId) - index(b.sceneId) || compare(a.sceneId, b.sceneId)
    || a.position - b.position || compare(a.id, b.id));
}

function existing(doc: ScreenplayDoc, id: string) {
  const shot = readShot(doc, id);
  if (!shot) throw new Error("That shot was removed.");
  return shot;
}

function endOfScene(doc: ScreenplayDoc, sceneId: string): { sceneId: string; position: number } {
  const scenes = doc.scenes();
  if (sceneId && !scenes.some(s => s.sceneId === sceneId)) throw new Error("That scene is no longer in the script.");
  const last = shots(doc, scenes).filter(shot => shot.sceneId === sceneId).at(-1);
  return { sceneId, position: (last?.position ?? 0) + 1 };
}

export function addShot(doc: ScreenplayDoc, sceneId: string): string {
  const id = crypto.randomUUID(), place = endOfScene(doc, sceneId);
  doc.meta.set(key(id), true);
  doc.meta.set(key(id) + ".place", place);
  return id;
}

export function linkShot(doc: ScreenplayDoc, id: string, sceneId: string) {
  if (existing(doc, id).sceneId !== sceneId) doc.meta.set(key(id) + ".place", endOfScene(doc, sceneId));
}

export function moveShot(doc: ScreenplayDoc, id: string, direction: -1 | 1) {
  const { sceneId } = existing(doc, id);
  const group = shots(doc).filter(s => s.sceneId === sceneId);
  const from = group.findIndex(s => s.id === id), to = from + direction;
  if (!group[to]) return;
  [group[to], group[from]] = [group[from]!, group[to]!];
  // Offline additions can tie. Normalize just this scene on a reorder, retaining the stable ID tie-break.
  group.forEach((shot, i) => {
    if (shot.position !== i + 1) doc.meta.set(key(shot.id) + ".place", { sceneId, position: i + 1 });
  });
}

export function captionShot(doc: ScreenplayDoc, id: string, change: (current: string) => string) {
  const { note } = existing(doc, id);
  const next = change(note);
  if (next.length > MAX_NOTE) throw new Error(`Keep the shot description under ${MAX_NOTE + 1} characters.`);
  if (note !== next) doc.meta.set(key(id) + ".note", next);
}

export function frameShot(doc: ScreenplayDoc, id: string, framing: Framing) {
  if (!FRAMINGS.includes(framing)) throw new Error("Choose a shot size from the list.");
  if (existing(doc, id).framing !== framing) doc.meta.set(key(id) + ".framing", framing);
}

export function checkPictureSize(artBytes: number, draftBytes: number) {
  if (artBytes > MAX_BOARD_ART) throw new Error("This picture would put the board over 16 MiB. Remove a picture or use a smaller one.");
  if (draftBytes > NATIVE_DRAFT_BYTES)
    throw new Error("This picture would put the draft over 32 MiB for Draft History and project search. Use a smaller picture or remove one first.");
}

export function setArt(doc: ScreenplayDoc, id: string, image: string, original: string, file?: Pick<DocumentSession, "name" | "historyId">) {
  const shot = existing(doc, id);
  if (shot.image !== original) throw new Error("That picture changed while you were editing. Check it before replacing it.");
  if (shot.image === image) return;
  if (!image) { doc.meta.delete(key(id) + ".image"); return; }
  if (!validImage(image)) throw new Error("Try a smaller picture.");
  const field = key(id) + ".image";
  let total = image.length;
  for (const [name, value] of doc.meta) {
    if (name !== field && name.startsWith(SHOT_PREFIX) && name.endsWith(".image") && typeof value === "string") total += value.length;
  }
  checkPictureSize(total, sizeWithMetadata(doc, field, image, file?.name, file?.historyId));
  doc.meta.set(field, image);
}

export function removeShot(doc: ScreenplayDoc, id: string) {
  existing(doc, id);
  doc.meta.delete(key(id));
  for (const field of fields) doc.meta.delete(key(id) + "." + field);
}

export function shotScene(shot: Shot, scenes: readonly Scene[]): string {
  if (!shot.sceneId) return "Unassigned";
  const at = scenes.findIndex(scene => scene.sceneId === shot.sceneId);
  const scene = scenes[at];
  return scene ? `${scene.number ?? at + 1} · ${scene.heading || "Untitled scene"}` : "Scene removed";
}
