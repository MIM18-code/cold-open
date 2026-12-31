// The derived structure of a script, and where a drop should land, as plain functions of a Script. No app or
// DOM imports, so desktop unit tests can run it in Node.
import {
  movableScenes, outlineOf, paginate, plainText, sceneBlocks, sceneColor, sceneEndAnchor, sceneSummaries, sectionEndAnchor, sectionStartAnchor,
  type OtherNames, type OutlineNode, type OutlineSection, type Pagination, type Paragraph, type SceneSummary, type Script,
} from "@screenplay/engine";

import { planningLengths } from "../outline/plan.ts";

export interface Structure {
  script: Script;
  /** The pagination these summaries use: pages, lengths and positions come from it. */
  pagination: Pagination;
  /** Other names of characters. The summaries give the name each one goes by. */
  names: OtherNames;
  summaries: SceneSummary[];
  scenes: Map<string, SceneSummary>;
  outline: OutlineNode[];
  /** The scene a paragraph belongs to, if any. Section titles and text before the first heading belong to none. */
  sceneOfParagraph(paragraphId: string): string | undefined;
}

const NO_NAMES: OtherNames = new Map();

/** The empty heading a new script starts with, while it is all there is. It does not count as a scene. */
export function starterHeading({ paragraphs }: { paragraphs: readonly Paragraph[] }): string | undefined {
  const [first] = paragraphs;
  return paragraphs.length === 1 && first!.type === "sceneHeading" && !plainText(first!.runs) && !first!.sceneNumber && !sceneColor(first!) ? first!.id : undefined;
}

/** The script as lists and reports of its scenes read it: without the heading a new script starts with. */
export function writtenScript(script: Script): Script {
  return starterHeading(script) ? { ...script, paragraphs: [] } : script;
}

/**
 * Where Add section puts a top-level section: before the scene the writer is in, with what leads into it ("FADE IN:",
 * a New Act line). Null is the end of the script. The new section goes there when that scene already opens a section,
 * so acts added one after another stay in order, and when it is the last scene of an outline under way, where the next
 * act has no scenes yet.
 */
export function newSectionAnchor(script: Script, caretId: string | null): string | null {
  const { paragraphs } = script, blocks = movableScenes(paragraphs);
  const caret = paragraphs.findIndex((p) => p.id === caretId);
  const at = caret < 0 ? -1 : blocks.findIndex((block) => block.end > caret), scene = blocks[at];
  if (!scene) return starterHeading(script) ?? null;
  if (at === blocks.length - 1 && paragraphs.some((p) => p.type === "section")) return null;
  const from = blocks[at - 1]?.end ?? 0;
  let start = scene.start;
  while (start > from && paragraphs[start - 1]!.type !== "section" && paragraphs[start - 1]!.type !== "endOfAct") start--;
  if (paragraphs[start - 1]?.type === "section") return null;
  return start === scene.start ? scene.sceneId : paragraphs[start]!.id;
}

// During typing the navigator can see the next script with the previous pages. Using those pages
// alone as the key would keep the next script alive, then its pages via sharedPagination, and so on.
const cache = new WeakMap<Script, WeakMap<Pagination | Script, Structure>>();

/**
 * Derived once per script and layout, so the navigator and a view showing at the same
 * time share the work. The pages can be those of an earlier script, or come before the view has its new one. Without a
 * pagination, pages follow the default layout. `names` must be the same map while the names stay the same
 * (characters/names.ts sees to that).
 */
export function structureOf(script: Script, pagination?: Pagination, names = NO_NAMES): Structure {
  let layouts = cache.get(script);
  if (!layouts) {
    layouts = new WeakMap();
    cache.set(script, layouts);
  }
  const key = pagination ?? script;
  let structure = layouts.get(key);
  if (!structure || structure.names !== names) {
    const pages = pagination ?? paginate(script);
    const blank = starterHeading(script) !== undefined;
    const summaries = blank ? [] : sceneSummaries(script, { pagination: pages, names });
    if (script.paragraphs.some(p => p.type === "section")) {
      const { scenes, openings } = planningLengths(script, pages);
      if (openings.size) for (const scene of summaries) scene.eighths = scenes.get(scene.sceneId) ?? 0;
    }
    let owner: Map<string, string> | undefined;
    structure = {
      script, pagination: pages, names, summaries, scenes: new Map(summaries.map((s) => [s.sceneId, s])), outline: blank ? [] : outlineOf(script),
      sceneOfParagraph(paragraphId) {
        if (!owner) {
          owner = new Map();
          for (const block of sceneBlocks(script.paragraphs)) {
            for (let i = block.start; i < block.end; i++) owner.set(script.paragraphs[i]!.id, block.sceneId);
          }
        }
        return owner.get(paragraphId);
      },
    };
    layouts.set(key, structure);
  }
  return structure;
}

export type FlatItem =
  | { kind: "section"; section: OutlineSection; level: number }
  | { kind: "scene"; sceneId: string; level: number };

/** The outline in reading order with each item's nesting level: sections and scenes as one list. */
export function flattenOutline(nodes: readonly OutlineNode[], level = 0, out: FlatItem[] = []): FlatItem[] {
  for (const node of nodes) {
    if (node.kind === "scene") out.push({ kind: "scene", sceneId: node.sceneId, level });
    else {
      out.push({ kind: "section", section: node, level });
      flattenOutline(node.children, level + 1, out);
    }
  }
  return out;
}

export type Edge = "before" | "after";
export interface ItemRef {
  kind: "scene" | "section";
  id: string;
}

/**
 * The `beforeId` that makes a drop of `source` land on `edge` of `target`, or null for the end of the script.
 * A scene dropped on the lower half of a section goes first inside it; a section dropped there goes after the whole target section.
 */
export function dropAnchor(script: Script, source: ItemRef, target: ItemRef | null, edge: Edge): string | null {
  if (!target) return null;
  if (target.kind === "scene") return edge === "before" ? target.id : sceneEndAnchor(script, target.id);
  if (edge === "before") return target.id;
  return source.kind === "scene" ? sectionStartAnchor(script, target.id) : sectionEndAnchor(script, target.id);
}

/** Whether dropping `source` on `edge` of `target` (or at the end when `target` is null) would change script order. */
export function dropWouldMove(script: Script, source: ItemRef, target: ItemRef | null, edge: Edge): boolean {
  const { paragraphs } = script;
  let start = -1, end = -1;
  if (source.kind === "scene") {
    const block = movableScenes(paragraphs).find((b) => b.sceneId === source.id);
    if (!block) return false;
    start = block.start;
    end = block.end;
  } else {
    start = paragraphs.findIndex((p) => p.id === source.id && p.type === "section");
    if (start < 0) return false;
    const depth = paragraphs[start]!.depth ?? 1;
    end = start + 1;
    while (end < paragraphs.length && !(paragraphs[end]!.type === "section" && (paragraphs[end]!.depth ?? 1) <= depth)) end++;
  }
  let beforeId: string | null;
  try {
    beforeId = dropAnchor(script, source, target, edge);
  } catch {
    return false;
  }
  let anchor: number;
  if (beforeId === null) {
    anchor = paragraphs.length;
  } else {
    const byScene = paragraphs.findIndex((p) => p.type === "sceneHeading" && (p.sceneId ?? p.id) === beforeId);
    anchor = byScene >= 0 ? byScene : paragraphs.findIndex((p) => p.id === beforeId);
    if (anchor < 0) return false;
  }
  return anchor < start || anchor > end;
}

const TIME_OF_DAY = /^(?:(?:NEXT|LATER THAT|THAT|SAME|EARLY|LATE|MID)[ -])?(?:DAY|NIGHT|DAWN|DUSK|MORNING|AFTERNOON|EVENING|LATER|MOMENTS LATER|CONTINUOUS|SUNSET|SUNRISE|MIDNIGHT|NOON|TWILIGHT|SAME|MAGIC HOUR)$/i;

/**
 * A scene heading as a list shows it: the place, then the rest. "EXT. PIER - DAY - RAIN" leads with
 * PIER and keeps "EXT · DAY · RAIN" for the quiet line, wherever in the heading the time was written.
 */
export function headingLines(scene: Pick<SceneSummary, "heading" | "location" | "setting" | "timeOfDay">): { place: string; when: string } {
  let place = scene.location, rest = scene.timeOfDay ? [scene.timeOfDay] : [];
  if (!rest.length) {
    const parts = place.split(/\s+[-–—]\s+/);
    const at = parts.findIndex((part, index) => index > 0 && TIME_OF_DAY.test(part.trim()));
    if (at > 0) { place = parts.slice(0, at).join(" - "); rest = parts.slice(at); }
  }
  if (!place) return { place: scene.heading || "Untitled scene", when: "" };
  return { place, when: [scene.setting, ...rest].filter(Boolean).join(" · ") };
}
