import { hasSceneNumbers, isOmitted, NON_PRINTING, plainText, SplitSceneError, type Paragraph, type Script } from "@screenplay/engine";
import { destinations, planningOutline, previewSceneMove, type SceneMove } from "../outline/plan.ts";
import type { Request } from "../../../main/ai-apps/tools.ts";
import { MAX_PARAGRAPH, type Reply } from "../../../shared/channels/ai-apps.ts";

type Change = Extract<Request, { name: "propose_edit" }>["args"];
export type Suggestion = Change & { type: Paragraph["type"] };
export interface MoveSuggestion {
  reason: string;
  move: SceneMove;
  headings: string[];
  before: string | null;
}

export interface Actions {
  readOnly: boolean;
  moveBlock?(): string | undefined;
  focus(id: string): void;
  propose(change: Suggestion | MoveSuggestion): boolean;
}

function visible(paragraph: Paragraph) {
  return !NON_PRINTING.has(paragraph.type) && !paragraph.boneyard && !isOmitted(paragraph);
}

function words(p: Paragraph) {
  return plainText(p.runs.filter(run => !run.note));
}

export function stillMatches(p: Paragraph | undefined, change: Suggestion): boolean {
  return !!p && p.id === change.paragraphId && p.type === change.type && visible(p) &&
    !p.runs.some(run => run.note) && plainText(p.runs) === change.before;
}

/** Limit words as well as rows, so a long speech never makes every page after it unreachable. */
function page(records: object[], { offset, limit }: { offset: number; limit: number }): Reply {
  const items = [];
  let bytes = 0;
  for (const row of records.slice(offset, offset + limit)) {
    bytes += new TextEncoder().encode(JSON.stringify(row)).length;
    if (bytes > 96 * 1024) break;
    items.push(row);
  }
  const next = offset + items.length;
  if (!items.length && next < records.length) return { error: "This paragraph is too large. Skip it by increasing offset by one." };
  return { data: { items, total: records.length, nextOffset: next < records.length ? next : null } };
}

/** Keep an entire Unicode character at either end of a long passage. Offsets are
 * UTF-16 units in the visible text, after excluding all inline notes. */
function passage(text: string, offset: number) {
  if (text.length <= MAX_PARAGRAPH && !offset) return { text };
  const boundary = (at: number) => at > 0 && at < text.length && /[\udc00-\udfff]/.test(text[at]!) ? at - 1 : at;
  const start = boundary(offset), end = boundary(Math.min(text.length, start + MAX_PARAGRAPH));
  return { text: text.slice(start, end), truncated: true, textOffset: start,
    nextTextOffset: end < text.length ? end : null, textLength: text.length };
}

/** Only produce explicitly listed fields. Never serialize a paragraph, title page, path or document metadata. */
export function answer(script: Script, request: Request, actions: Actions): Reply {
  if (request.name === "propose_scene_move") {
    if (actions.readOnly) return { error: "This script is read-only." };
    const blocked = actions.moveBlock?.();
    if (blocked) return { error: blocked };
    if (hasSceneNumbers(script.paragraphs)) return { error: "Scene moves require an unnumbered draft." };
    const { sceneIds, beforeSceneId, reason } = request.args;
    // Repeated headings are common. Use the same numbering the writer sees in Outline.
    const scenes = new Map<string, string>();
    let index = 0;
    for (const p of script.paragraphs) {
      if (p.type !== "sceneHeading") continue;
      index++;
      if (visible(p)) scenes.set(p.sceneId ?? p.id, `${p.sceneNumber ?? index} · ${words(p) || "Untitled scene"}`);
    }
    if (sceneIds.some(id => !scenes.has(id)) || (beforeSceneId !== null && !scenes.has(beforeSceneId)))
      return { error: "Choose visible scenes from the current outline." };
    const options = destinations(planningOutline(script));
    const position = beforeSceneId === null ? options.at(-1) : options.findLast(d => d.sceneIds.includes(beforeSceneId));
    if (!position) return { error: "Choose a destination in the current outline." };
    let move: SceneMove;
    try { move = previewSceneMove(script, sceneIds, { sectionId: position.sectionId, beforeSceneId }); }
    catch (error) { return { error: error instanceof SplitSceneError ? error.message : "List each scene once and choose a destination outside the group." }; }
    if (move.script === script) return { error: "These scenes are already in that position." };
    // The writer sees the page preview locally. The client receives no section titles, targets, or document data.
    return actions.propose({ move, reason, headings: move.sceneIds.map(id => scenes.get(id)!), before: beforeSceneId === null ? null : scenes.get(beforeSceneId)! })
      ? { data: { status: "awaiting_writer" } }
      : { error: "A suggestion is already waiting for review. Wait for the writer to apply or dismiss it." };
  }
  if (request.name === "focus" || request.name === "propose_edit") {
    const { paragraphId } = request.args;
    const line = script.paragraphs.find(p => p.id === paragraphId);
    if (!line || !visible(line)) return { error: "This line is not available. Read the current draft for its paragraph ID." };
    if (request.name === "focus") {
      actions.focus(paragraphId);
      return { data: { focused: paragraphId } };
    }
    if (actions.readOnly) return { error: "This script is read-only." };
    const suggestion = { ...request.args, type: line.type };
    if (!stillMatches(line, suggestion)) return { error: "The line changed or has inline notes. Read it again or ask the writer to edit it." };
    if (suggestion.before === suggestion.after) return { error: "The proposed wording is unchanged." };
    return actions.propose(suggestion)
      ? { data: { status: "awaiting_writer", paragraphId } }
      : { error: "A suggestion is already waiting for review. Wait for the writer to apply or dismiss it." };
  }

  const scenes: { sceneId: string; paragraphId: string; heading: string; number?: string; paragraphs: number }[] = [];
  const lines: object[] = [];
  const query = request.name === "search" ? new RegExp(request.args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
  const single = request.name === "read" ? request.args.paragraphId : undefined;
  const wanted = request.name === "read" ? request.args.sceneId : undefined;
  let scene: typeof scenes[number] | undefined;
  for (const line of script.paragraphs) {
    if (line.type === "sceneHeading" || line.type === "section") scene = undefined;
    if (!visible(line)) continue;
    if (line.type === "sceneHeading") {
      scene = { sceneId: line.sceneId ?? line.id, paragraphId: line.id, heading: words(line).slice(0, MAX_PARAGRAPH),
        number: line.sceneNumber, paragraphs: 0 };
      scenes.push(scene);
    }
    if (scene) scene.paragraphs++;
    if (request.name === "outline" || (wanted && wanted !== scene?.sceneId)) continue;
    if (single && single !== line.id) continue;
    const text = words(line), match = query ? text.search(query) : 0;
    if (match < 0) continue;
    const start = request.name === "read" ? request.args.textOffset ?? 0
      : Math.max(0, Math.min(text.length - MAX_PARAGRAPH, match - Math.floor(MAX_PARAGRAPH / 2)));
    if (start > text.length) return { error: "The line is shorter than that offset. Read it again from the start." };
    lines.push({ paragraphId: line.id, sceneId: scene?.sceneId, type: line.type, ...passage(text, start) });
  }
  if (wanted && !scenes.some(s => s.sceneId === wanted)) return { error: "No such scene. List the outline for current scene IDs." };
  if (single && !lines.length) return { error: "No such line. Read the current draft for its paragraph IDs." };
  return page(request.name === "outline" ? scenes : lines, request.args);
}
