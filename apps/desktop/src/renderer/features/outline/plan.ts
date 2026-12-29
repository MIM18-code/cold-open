// Work on plain script snapshots. Only the final move touches the open document.
import {
  isOmitted, movableScenes, NON_PRINTING, outlineOf, refuseSplitScene, sceneEighths, sectionEndAnchor, visibleText,
  type OutlineNode, type Pagination, type Script,
} from "@screenplay/engine";

/** Accept the same mixed fractions the outline prints, or exact decimal eighths. */
export function targetEighths(text: string): number | undefined {
  const value = text.trim();
  const fraction = /^(?:(\d+)\s+)?(\d+)\s*[/⁄]\s*([248])$/.exec(value);
  const eighths = fraction ? Number(fraction[1] ?? 0) * 8 + Number(fraction[2]) * (8 / Number(fraction[3]))
    : /^(?:\d+|\d*[.,]\d{1,3}0*)$/.test(value) ? Number(value.replace(",", ".")) * 8 : NaN;
  return Number.isSafeInteger(eighths) ? eighths : undefined;
}

export interface Placement {
  /** null means the scenes above the first section, or the whole script if it has none. */
  sectionId: string | null;
  /** null means the end of the section, including its subsections. */
  beforeSceneId: string | null;
}

export interface Destination {
  sectionId: string | null;
  title: string;
  /** If the section ends inside a sequence, say where the scenes will actually land. */
  endsIn?: string;
  sceneIds: string[];
}

/** Printed TV markers are section boundaries for planning only. Keep the
 * real paragraphs for pagination, Track Changes and the saved script. */
function withActs(script: Script): Script {
  if (!script.paragraphs.some(p => p.type === "newAct" || p.type === "endOfAct")) return script;
  let inAct = false;
  return { ...script, paragraphs: script.paragraphs.map(p => {
    if (p.type === "newAct" || p.type === "endOfAct") {
      inAct = p.type === "newAct";
      const text = p.boneyard ? "" : visibleText(p).trim();
      const title = inAct ? text || "Untitled act" : "After " + (text || "act break");
      return { ...p, type: "section" as const, depth: 1, runs: [{ text: title }] };
    }
    return inAct && p.type === "section" ? { ...p, depth: (p.depth ?? 1) + 1 } : p;
  }) };
}

export function planningOutline(script: Script): OutlineNode[] {
  const sections = withActs(script);
  const outline = outlineOf(sections);
  if (sections === script) return outline;
  const ends = new Set(script.paragraphs.filter(p => p.type === "endOfAct").map(p => p.id));
  // Show a place after an act break only when it contains its own scenes.
  return outline.filter(n => n.kind === "scene" || !ends.has(n.id) || n.children.length > 0);
}

export function destinations(outline: readonly OutlineNode[]): Destination[] {
  const top: Destination = { sectionId: null, title: "Whole script", sceneIds: [] };
  const result = [top];
  const collect = (nodes: readonly OutlineNode[], parent: Destination) => {
    for (const node of nodes) {
      if (node.kind === "scene") parent.sceneIds.push(node.sceneId);
      else {
        const name = node.title.trim() || "Untitled section";
        const child = { sectionId: node.id, title: parent === top ? name : parent.title + " › " + name, sceneIds: [] };
        result.push(child);
        collect(node.children, child);
        if (parent !== top) {
          parent.endsIn = result.at(-1)!.title;
          for (const id of child.sceneIds) parent.sceneIds.push(id);
        }
      }
    }
  };
  collect(outline, top);
  if (result.length > 1) top.title = "Before first section";
  return result;
}

export interface SceneMove {
  base: Script;
  script: Script;
  sceneIds: string[];
  beforeId: string | null;
}

/** Mirror moveScenes' whole blocks, script order and anchors without editing a document or capturing Undo. */
export function previewSceneMove(base: Script, sceneIds: readonly string[], { sectionId, beforeSceneId }: Placement): SceneMove {
  const wanted = new Set(sceneIds);
  const blocks = movableScenes(base.paragraphs);
  const chosen = blocks.filter(block => wanted.has(block.sceneId));
  if (!wanted.size || wanted.size !== sceneIds.length || chosen.length !== wanted.size ||
      new Set(chosen.map(block => block.sceneId)).size !== wanted.size)
    throw new Error("The scene selection changed. Clear it and select the scenes again.");
  if (chosen.some(block => isOmitted(base.paragraphs[block.start]!)))
    throw new Error("Restore omitted scenes before moving them.");
  const outline = planningOutline(base);
  const destination = destinations(outline).find(item => item.sectionId === sectionId);
  if (!destination) throw new Error("That section is gone. Choose another section.");
  if (beforeSceneId !== null && (wanted.has(beforeSceneId) || !destination.sceneIds.includes(beforeSceneId)))
    throw new Error("Choose a destination scene outside your selection.");
  const sections = withActs(base);
  const beforeId = beforeSceneId ?? (sectionId === null
    ? sections.paragraphs.find(p => p.type === "section")?.id ?? null
    : sectionEndAnchor(sections, sectionId));
  if (beforeSceneId === null && beforeId !== null && blocks.some(block => block.sceneId === beforeId))
    throw new Error("The destination shares its ID with a scene. Choose a different position.");
  const anchor = beforeSceneId !== null ? blocks.find(block => block.sceneId === beforeSceneId)!.start
    : beforeId === null ? base.paragraphs.length : base.paragraphs.findIndex(p => p.id === beforeId);
  refuseSplitScene(base.paragraphs, chosen, anchor);
  const moving = chosen.flatMap(block => base.paragraphs.slice(block.start, block.end));
  const taken = new Set(moving);
  const paragraphs = [
    ...base.paragraphs.slice(0, anchor).filter(p => !taken.has(p)), ...moving,
    ...base.paragraphs.slice(anchor).filter(p => !taken.has(p)),
  ];
  const script = paragraphs.every((p, i) => p === base.paragraphs[i]) ? base : { ...base, paragraphs };
  return { base, script, sceneIds: chosen.map(block => block.sceneId), beforeId };
}

/** A section ends a movable scene. Treat any printed material before
 * its next heading as a separate span on the existing pages. Only the
 * measurement gets these boundaries. The script and page breaks stay put. */
export function planningLengths(script: Script, pagination: Pagination) {
  const leads = new Map<string, string | null>();
  const ids = new Set(script.paragraphs.filter(p => p.type === "sceneHeading").map(p => p.sceneId ?? p.id));
  let section: string | null | undefined = null;
  let act: string | null = null;
  const paragraphs = script.paragraphs.map(p => {
    if (p.type === "sceneHeading") section = undefined;
    if (p.type === "section") section = p.id;
    if (p.type === "newAct") section = act = p.id;
    if (p.type === "endOfAct") { section = act; act = null; }
    if (section === undefined || NON_PRINTING.has(p.type) || p.boneyard) return p;
    let id = "opening-" + p.id;
    while (ids.has(id)) id = "-" + id;
    leads.set(id, section);
    ids.add(id);
    section = undefined;
    return { ...p, type: "sceneHeading" as const, sceneId: id };
  });
  const scenes = sceneEighths({ ...script, paragraphs }, pagination);
  const openings = new Map<string | null, number>();
  for (const [id, owner] of leads) {
    openings.set(owner, (openings.get(owner) ?? 0) + (scenes.get(id) ?? 0));
    scenes.delete(id);
  }
  return { scenes, openings };
}

export function actLengths(script: Script, pagination: Pagination) {
  const { scenes: sizes, openings } = planningLengths(script, pagination);
  const outline = planningOutline(script);
  const total = (nodes: readonly OutlineNode[]): number => nodes.reduce((sum, node) =>
    sum + (node.kind === "scene" ? sizes.get(node.sceneId) ?? 0 : (openings.get(node.id) ?? 0) + total(node.children)), 0);
  const acts = outline.filter(node => node.kind === "section");
  return [
    { sectionId: null, title: acts.length ? "Before first section" : "Whole script", eighths: (openings.get(null) ?? 0) + total(outline.filter(node => node.kind === "scene")) },
    ...acts.map(act => ({ sectionId: act.id, title: act.title.trim() || "Untitled section", eighths: (openings.get(act.id) ?? 0) + total(act.children) })),
  ];
}

/** A range selects just the rows the writer can see, in either direction. */
export function selectScenes(selected: ReadonlySet<string>, visible: readonly string[], id: string, from?: string): Set<string> {
  const next = new Set(selected);
  const start = from === undefined ? -1 : visible.indexOf(from), end = visible.indexOf(id);
  if (end < 0) return next;
  const range = start < 0 ? [id] : visible.slice(Math.min(start, end), Math.max(start, end) + 1);
  for (const scene of range) selected.has(id) ? next.delete(scene) : next.add(scene);
  return next;
}
