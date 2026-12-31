// What a template of the writer's own keeps. A template is never a copy of the script's document: it is a new one
// built from the parts listed here, and so is every script made from it. Anything not listed stays behind: revisions,
// locks, tags, notes, tracked changes, history and co-writing identity, Backlot links and table-read casting. The new
// documents share no Yjs history, so two scripts from one template can never merge into each other.
import {
  addStructurePoint, hasSceneNumbers, isOmitted, newId, numberScenes, plainText, ScreenplayDoc, structurePoints,
  type FdxDocumentExtras, type FdxParagraphExtras, type Paragraph, type Run, type Script, type XmlNode,
} from "@screenplay/engine";

import { decodeNative, encodeNative } from "../../core/fileformat.ts";
import { DocumentSession } from "../../core/session.ts";

const SMART_TYPE = "editor.smartType.v1";
const SMART_LISTS = ["names", "locations", "transitions", "times", "extensions", "excluded"];

/** Final Draft's elements for layout, the title page, SmartType and how scene numbers print. */
const DOCUMENT_NODES = new Set(["ElementSettings", "PageLayout", "HeaderAndFooter", "MoresAndContinueds", "SmartType", "TitlePage", "SceneNumberOptions"]);
const PARAGRAPH_ATTRS = new Set(["FirstIndent", "LeftIndent", "RightIndent", "SpaceBefore", "Spacing", "Leading"]);
const RUN_ATTRS = ["Font", "Size", "Color", "Background"];
const DROPPED_NODES = new Set(["ScriptNote", "TagData", "OmittedScene", "DeletedTextLocation"]);

/** A copy without revision marks, tags, notes, or the app's own attributes (the scene number lock among them). */
function cleanNode(node: XmlNode): XmlNode {
  return {
    name: node.name,
    attrs: node.attrs.filter(([name]) => name !== "RevisionID" && name !== "TagNumber" && !/^(?:ColdOpen|Inklot|x-)/.test(name)),
    children: node.children.flatMap((child): (XmlNode | string)[] => typeof child === "string" ? [child] : DROPPED_NODES.has(child.name) ? [] : [cleanNode(child)]),
  };
}

function cleanExtras(fdx: FdxDocumentExtras | undefined): FdxDocumentExtras | undefined {
  if (!fdx) return undefined;
  const keep = (nodes: readonly XmlNode[]) => nodes.filter((node) => DOCUMENT_NODES.has(node.name)).map(cleanNode)
    .filter((node) => node.name !== "SceneNumberOptions" || node.attrs.length || node.children.length);
  const before = keep(fdx.before), after = keep(fdx.after);
  if (!before.length && !after.length) return undefined;
  return { rootAttrs: [["DocumentType", "Script"], ["Template", "No"], ["Version", "5"]], contentAttrs: [], before, after };
}

function cleanRun(run: Run): Run {
  const { fdx, ...rest } = run;
  const kept = Object.fromEntries(RUN_ATTRS.flatMap((name) => fdx?.[name] === undefined ? [] : [[name, fdx[name]]]));
  return { ...rest, ...(Object.keys(kept).length ? { fdx: kept } : {}) };
}

/** The paragraph's words and formatting under a new ID, or nothing for a note or a line that held only notes. */
function cleanParagraph(paragraph: Paragraph): Paragraph[] {
  if (paragraph.type === "note" || paragraph.boneyard || isOmitted(paragraph)) return [];
  const runs = paragraph.runs.filter((run) => !run.note).map(cleanRun);
  if (!plainText(runs) && plainText(paragraph.runs)) return [];
  const id = newId(), fdx: FdxParagraphExtras = {};
  const attrs = paragraph.fdx?.attrs?.filter(([name]) => PARAGRAPH_ATTRS.has(name));
  if (attrs?.length) fdx.attrs = attrs;
  // A custom element's name; its settings are in the layout.
  if (typeof paragraph.fdx?.type === "string") fdx.type = paragraph.fdx.type;
  return [{
    id, type: paragraph.type, runs,
    ...(paragraph.type === "sceneHeading" ? { sceneId: id } : {}),
    // Scene headings are renumbered. A number on another line (a shot) is part of the line.
    ...(paragraph.type !== "sceneHeading" && paragraph.sceneNumber !== undefined ? { sceneNumber: paragraph.sceneNumber } : {}),
    ...(paragraph.dual ? { dual: { ...paragraph.dual } } : {}),
    ...(paragraph.alignment !== undefined ? { alignment: paragraph.alignment } : {}),
    ...(paragraph.startsNewPage ? { startsNewPage: true } : {}),
    ...(paragraph.depth !== undefined ? { depth: paragraph.depth } : {}),
    ...(Object.keys(fdx).length ? { fdx } : {}),
  }];
}

const line = (type: "sceneHeading" | "action"): Paragraph => {
  const id = newId();
  return { id, type, runs: [], ...(type === "sceneHeading" ? { sceneId: id } : {}) };
};

/**
 * The act headings with an empty line in each act, as the built-in templates start: a scene heading in the first and
 * an action line in the rest, so later acts do not list as untitled scenes. No acts: one empty scene heading.
 */
function actStructure(paragraphs: readonly Paragraph[]): Paragraph[] {
  const out: Paragraph[] = [];
  let slots = 0, open = false;
  const slot = () => { out.push(line(slots++ ? "action" : "sceneHeading")); open = false; };
  const first = paragraphs.findIndex((p) => p.type === "newAct" || p.type === "endOfAct");
  if (first < 0 || paragraphs[first]!.type === "endOfAct" || paragraphs.slice(0, first).some((p) => plainText(p.runs).trim())) slot();
  for (const paragraph of paragraphs) {
    if (paragraph.type !== "newAct" && paragraph.type !== "endOfAct") continue;
    if (open) slot();
    out.push(...cleanParagraph(paragraph));
    open = paragraph.type === "newAct";
  }
  if (open) slot();
  return out;
}

/** A new document with what a template keeps of `source`: its text too, or only its layout, title page and acts. */
function cleanCopy(source: ScreenplayDoc, keepText: boolean): ScreenplayDoc {
  const script = source.toScript(), scenes = new Map<string, string>(), blocks = new Map<string, string>();
  let paragraphs = keepText ? script.paragraphs.flatMap((paragraph) => {
    const clean = cleanParagraph(paragraph);
    for (const p of clean) {
      if (p.sceneId) scenes.set(paragraph.sceneId ?? paragraph.id, p.sceneId);
      if (!p.dual) continue;
      if (!blocks.has(p.dual.block)) blocks.set(p.dual.block, newId());
      p.dual.block = blocks.get(p.dual.block)!;
    }
    return clean;
  }) : actStructure(script.paragraphs);
  if (!paragraphs.length) paragraphs = [line("sceneHeading")];
  const fdx = cleanExtras(script.fdx);
  const next: Script = { titlePage: script.titlePage, paragraphs, ...(fdx ? { fdx } : {}), ...(script.template ? { template: script.template } : {}) };
  const doc = ScreenplayDoc.fromScript(next);
  // 1, 2, 3 (or A, B, C) again: a locked draft's 12A belongs to that draft.
  if (keepText && hasSceneNumbers(script.paragraphs)) numberScenes(doc);
  const lists = source.meta.get(SMART_TYPE) as Record<string, unknown> | undefined;
  if (lists && typeof lists === "object") {
    doc.meta.set(SMART_TYPE, Object.fromEntries(SMART_LISTS.map((name) => {
      const list = lists[name];
      return [name, Array.isArray(list) ? list.filter((item) => typeof item === "string") : []];
    })));
  }
  for (const { name, position, sceneId } of structurePoints(source)) addStructurePoint(doc, { name, position, sceneId: sceneId && scenes.get(sceneId) });
  return doc;
}

/** The .screenplay file for a template made from a script. */
export function encodeTemplate(source: ScreenplayDoc, name: string, keepText: boolean): Uint8Array {
  const doc = cleanCopy(source, keepText);
  try {
    return encodeNative(doc, name, null);
  } finally {
    doc.ydoc.destroy();
  }
}

/** A new untitled script from a template file. It is copied again, so it has its own identity whatever the file holds. */
export function sessionFromTemplate(data: Uint8Array): DocumentSession {
  const { doc: template } = decodeNative(data);
  try {
    if (!template.meta.has("schema")) throw new Error("The template holds no script.");
    const session = new DocumentSession(cleanCopy(template, true), { historyId: null });
    session.undo.clear();
    session.dirty = false;
    session.fromTemplate = true;
    return session;
  } finally {
    template.ydoc.destroy();
  }
}
