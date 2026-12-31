import {
  countWords, isOmitted, newId, NON_PRINTING, normalizeRuns, plainText, ScreenplayDoc, scriptNotes, speechesOf, storedFdx,
  type ElementType, type Paragraph, type Script, type TextPosition,
} from "@screenplay/engine";
import type { RewriteRequest, RewriteSeed } from "../../../shared/channels/scene-rewrite.ts";
import { DocumentSession, ReadOnlyError } from "../../core/session.ts";
import { foreignParagraph } from "../editor/clipboard.ts";
import { characterNames, sceneLocations } from "../editor/rules.ts";
import { records } from "../rewrite/records.ts";

const boundary = (type: ElementType) => type === "sceneHeading" || type === "section" || type === "newAct" || type === "endOfAct";
const printed = (p: Paragraph) => !NON_PRINTING.has(p.type);
const text = (p: Paragraph) => plainText(p.runs).trim();
export const visibleText = (p: Paragraph) => plainText(p.runs.filter(r => !r.note)).trim();
const cleanRuns = (p: Paragraph) => normalizeRuns(foreignParagraph(p)!.runs);

export function headingChanged(original: Paragraph, draft: Paragraph): boolean {
  return JSON.stringify(cleanRuns(original)) !== JSON.stringify(cleanRuns(draft));
}

export function words(paragraphs: readonly Paragraph[]): string {
  const n = paragraphs.reduce((sum, p) => sum + (printed(p) ? countWords(visibleText(p)) : 0), 0);
  return n === 1 ? "1 word" : `${n} words`;
}

export function rewriteHeading(doc: ScreenplayDoc, id: string | null): Paragraph | null {
  if (!id || !doc.has(id)) return null;
  const paragraphs = doc.paragraphs();
  for (let i = doc.indexOf(id); i >= 0; --i) {
    const p = paragraphs[i]!;
    if (boundary(p.type)) return p.type === "sceneHeading" && !isOmitted(p) ? p : null;
  }
  return null;
}

function sourceScene(doc: ScreenplayDoc, headingId: string): Paragraph[] {
  const start = doc.has(headingId) ? doc.indexOf(headingId) : -1, ps = doc.paragraphs();
  if (start < 0 || ps[start]!.type !== "sceneHeading" || isOmitted(ps[start]!)) {
    throw new Error("This scene was removed or omitted. Save your rewrite separately.");
  }
  let end = start + 1;
  while (end < ps.length && !boundary(ps[end]!.type)) end++;
  return ps.slice(start, end);
}

/** The original window alone keeps the comparison copy, including IDs, formatting and production data. */
export interface RewriteTarget {
  sessionId: string;
  headingId: string;
  original: string;
}

/** The original scene as Review compares a rewrite with it. The IDs are those of its own lines. */
export interface RewriteComparison {
  heading: Paragraph;
  original: Paragraph[];
  /** The lines with notes, bookmarks or alternate lines on them. */
  annotated: string[];
}

/** What a request to replace the scene comes back with: null when it was done, or why it wasn't. */
export type RewriteAnswer = string | null | { changed: RewriteComparison };

/** The scene isn't the one the writer compared with. Nothing was replaced. */
export class SceneChangedError extends Error {
  readonly comparison: RewriteComparison;
  constructor(comparison: RewriteComparison) {
    super("The original scene changed. Nothing was replaced.");
    this.comparison = comparison;
  }
}

function comparisonOf(session: DocumentSession, scene: readonly Paragraph[]): RewriteComparison {
  const heading = scene[0]!;
  const anchors = new Set(scriptNotes(session.doc).flatMap(note => [note.from?.paragraphId, note.to?.paragraphId]));
  for (const record of records(session.doc)) anchors.add(record.anchor?.paragraphId);
  return {
    heading: { id: heading.id, type: "sceneHeading", runs: cleanRuns(heading), sceneNumber: heading.sceneNumber },
    original: scene.slice(1).filter(printed).map(p => foreignParagraph(p)!),
    annotated: scene.filter(p => anchors.has(p.id)).map(p => p.id),
  };
}

export function beginRewrite(session: DocumentSession, headingId: string, smartType: Record<string, string[]>) {
  if (session.readOnly) throw new ReadOnlyError();
  const ps = session.doc.paragraphs(), scene = sourceScene(session.doc, headingId);
  const target: RewriteTarget = { sessionId: session.id, headingId, original: JSON.stringify(scene) };
  const { heading, original, annotated } = comparisonOf(session, scene), id = newId();
  const script: Script = {
    titlePage: [],
    paragraphs: [
      { ...heading, id, sceneId: id },
      { id: newId(), type: "action", runs: [] },
    ],
    template: session.script().template,
  };
  const fdx = storedFdx(session.doc);
  if (fdx) {
    const layout = [...fdx.before, ...fdx.after].filter(node => node.name === "ElementSettings" || node.name === "PageLayout");
    script.fdx = { rootAttrs: [], contentAttrs: [], before: [], after: layout };
  }
  const seed: RewriteSeed = {
    name: session.name, script, original,
    annotated: annotated.map(p => p === heading.id ? id : p),
    smartType: {
      ...smartType,
      names: [...new Set([...(smartType.names ?? []), ...characterNames(ps)])].slice(0, 250),
      locations: [...new Set([...(smartType.locations ?? []), ...sceneLocations(ps)])].slice(0, 250),
    },
  };
  return { target, seed };
}

export function rewriteSession(seed: RewriteSeed): DocumentSession {
  const doc = ScreenplayDoc.fromScript(seed.script);
  doc.meta.set("editor.smartType.v1", seed.smartType);
  return new DocumentSession(doc, { name: `${seed.name} - Scene rewrite` });
}

/** Keep each speech together, including both columns of dual dialogue. */
function groups(paragraphs: readonly Paragraph[]) {
  const inside = new Set(speechesOf(paragraphs).flatMap(s => s.paragraphs.slice(1)));
  const starts = paragraphs.flatMap((p, i) =>
    inside.has(p) || (p.dual && p.dual.block === paragraphs[i - 1]?.dual?.block) ? [] : [i]);
  return starts.map((index, i) => {
    const lines = paragraphs.slice(index, starts[i + 1]);
    return { index, id: lines[0]!.id, lines };
  });
}

export function resumePoints(original: readonly Paragraph[]) {
  return groups(original).flatMap(({ index, id, lines }) => {
    const [first] = lines;
    if (!index || !visibleText(first!)) return [];
    const speech = lines.find(p => p.type === "dialogue" || p.type === "lyrics");
    const line = first!.type === "character" && speech ? `${visibleText(first!)}  “${visibleText(speech)}”` : visibleText(first!);
    return [{ id, index, line: line.replace(/\s+/g, " ") }];
  });
}

/** Only suggest a join when the last complete action or speech matches once, speaker and all. */
export function suggestedResume(original: readonly Paragraph[], body: readonly Paragraph[]): string | null {
  const last = groups(body.filter(printed)).at(-1);
  if (!last || !visibleText(last.lines[0]!)) return null;
  const type = last.lines[0]!.type;
  if (type !== "action" && !(type === "character" && last.lines.some(p => p.type === "dialogue" || p.type === "lyrics"))) return null;
  const key = (lines: Paragraph[]) => JSON.stringify(lines.map(p => [p.type, p.dual?.side, visibleText(p)]));
  const end = key(last.lines);
  const all = groups(original);
  const matches = all.flatMap((g, i) => key(g.lines) === end ? [i] : []);
  if (matches.length !== 1) return null;
  return all.slice(matches[0]! + 1).find(g => visibleText(g.lines[0]!))?.id ?? null;
}

/** Retyping the end of a passage leaves its existing tags and notes in place. Compare whole speeches so
 * two characters saying the same words don't inherit each other's annotations. */
export function replacement(original: readonly Paragraph[], body: readonly Paragraph[]) {
  const oldGroups = groups(original), newGroups = groups(body);
  const key = (lines: Paragraph[]) => JSON.stringify(lines.map(p => [
    p.type, p.alignment, p.startsNewPage, p.dual?.side, cleanRuns(p),
  ]));
  let kept = 0;
  while (oldGroups.length && newGroups.length) {
    const prior = oldGroups.pop()!, last = newGroups.pop()!;
    if (key(prior.lines) !== key(last.lines)) break;
    kept += prior.lines.length;
  }
  return { removed: original.slice(0, original.length - kept), added: body.slice(0, body.length - kept) };
}

export function rewriteBody(paragraphs: readonly Paragraph[], originalHeading: Paragraph): Paragraph[] {
  const [heading, ...body] = paragraphs;
  if (heading?.type !== "sceneHeading") throw new Error("Start with a scene heading. Use Format > Scene Heading on the first line.");
  if (headingChanged(originalHeading, heading) && !visibleText(heading)) {
    throw new Error("Keep a heading on the first line.");
  }
  while (body.length && !text(body.at(-1)!)) body.pop();
  if (body.some(p => boundary(p.type))) throw new Error("Keep this rewrite to one scene. Remove extra headings, sections or act breaks.");
  if (!body.some(p => printed(p) && visibleText(p))) {
    throw new Error("Write some scene text before replacing the original.");
  }
  return body;
}

export function applyRewrite(session: DocumentSession, target: RewriteTarget, request: RewriteRequest): TextPosition {
  if (session.id !== target.sessionId) throw new Error("The original script is no longer open in this window. Save your rewrite separately.");
  if (session.readOnly) throw new ReadOnlyError();
  const doc = session.doc, scene = sourceScene(doc, target.headingId);
  if (JSON.stringify(scene) !== target.original) {
    // The writer sees the scene as it is now, and can then replace that. Another change is refused again.
    target.original = JSON.stringify(scene);
    throw new SceneChangedError(comparisonOf(session, scene));
  }
  const paragraphs = request.paragraphs.map(p => {
    const clean = foreignParagraph(p);
    if (!clean || clean.runs.length !== p.runs.length) throw new Error("This rewrite contains an invalid paragraph.");
    return clean;
  });
  const heading = scene[0]!, draft = rewriteBody(paragraphs, heading);
  const { resumeAt } = request;
  const original = scene.slice(1).filter(printed);
  if (resumeAt !== null && !resumePoints(original).some(p => p.id === resumeAt)) {
    throw new Error("Choose where the original scene should continue.");
  }
  const end = resumeAt === null ? original.length : original.findIndex(p => p.id === resumeAt);
  const { removed, added } = replacement(original.slice(0, end), draft);
  const stop = removed.length ? scene.findIndex(p => p.id === removed.at(-1)!.id) + 1 : 1;
  const first = scene.findIndex((p, i) => i > 0 && printed(p));
  const at = doc.indexOf(heading.id) + (first < 0 ? scene.length : first);
  const newHeading = paragraphs[0]!;
  const changedHeading = headingChanged(heading, newHeading);
  if (!changedHeading && !added.length && !removed.length) {
    throw new Error("These lines already match the original. Keep writing or close this window.");
  }

  // The draft's last line can be a matching line we're keeping in the original.
  let lastId = removed.length < end ? original[end - 1]!.id : null;
  session.undo.stopCapturing();
  session.edit(() => {
    // Leave Fountain notes and synopses on their own markers.
    for (const p of scene.slice(1, stop).filter(printed)) doc.deleteParagraph(p.id);
    // Leave the heading's identity, number and SceneProperties in place, even if the writer changed its wording.
    if (changedHeading) {
      doc.deleteText(heading.id, 0, plainText(heading.runs).length);
      let offset = 0;
      for (const { text, ...marks } of newHeading.runs) {
        doc.insertFormatted(heading.id, offset, text, marks);
        offset += text.length;
      }
    }
    if (!added.length) return;
    // The paste path fills this empty paragraph and assigns fresh paragraph and dual-dialogue IDs in one batch.
    const paragraphId = doc.insertParagraph(at, { type: "action" });
    const inserted = doc.insertParagraphsAt({ paragraphId, offset: 0 }, added);
    lastId ??= inserted.at(-1)!;
  });
  session.undo.stopCapturing();
  return { paragraphId: lastId!, offset: plainText(draft.at(-1)!.runs).length };
}
