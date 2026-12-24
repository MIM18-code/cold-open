// Fade In's document.xml and standalone Open Screenplay Format files store the same paragraphs.
import {
  newId, normalizeRuns, parseXml, plainText, revisionColor, xmlAttr, XmlError, xmlText,
  type ElementType, type Paragraph, type RevisionSet, type Run, type XmlNode,
} from "@screenplay/engine";
import { fieldsFromTitleLines } from "../title-page/titlepage.ts";
import type { ImportedScript } from "./editor-import.ts";

const elements = (node: XmlNode | undefined, name: string) =>
  node?.children.filter((c): c is XmlNode => typeof c !== "string" && c.name === name) ?? [];
const child = (node: XmlNode | undefined, name: string) => elements(node, name)[0];
const attr = (node: XmlNode | undefined, key: string) => node && xmlAttr(node, key);
const on = (node: XmlNode | undefined, key: string) => /^(1|true|yes)$/i.test(attr(node, key) ?? "");
const styleName = (style?: XmlNode) => attr(style, "basestyle") ?? attr(style, "basestylename") ?? "";
const types = new Map<string, ElementType>([
  ["normal text", "general"], ["scene heading", "sceneHeading"], ["action", "action"], ["character", "character"],
  ["parenthetical", "parenthetical"], ["dialogue", "dialogue"], ["transition", "transition"], ["shot", "shot"],
  ["lyrics", "lyrics"], ["general", "general"], ["new act", "newAct"], ["end of act", "endOfAct"],
]);
// Element index in a localized style table, independent of the displayed name.
const builtin: ElementType[] = ["general", "sceneHeading", "action", "character", "parenthetical", "dialogue", "transition", "shot"];

function readRun(text: XmlNode): Run {
  return { text: xmlText(text), ...(on(text, "bold") && { bold: true }), ...(on(text, "italic") && { italic: true }),
    ...(on(text, "underline") && { underline: true }), ...(on(text, "strikethrough") && { strikeout: true }),
    ...(on(text, "allcaps") && { allCaps: true }) };
}

/** The dual marker is on the first of two adjacent speeches. It never makes unrelated action a speech. */
function dualSpeech(paragraphs: Paragraph[], at: number): boolean {
  const end = (i: number) => {
    if (paragraphs[i]?.type !== "character" || paragraphs[i]?.dual) return i;
    while (["parenthetical", "dialogue"].includes(paragraphs[i + 1]?.type ?? "")) i++;
    return i + 1;
  };
  const middle = end(at), after = end(middle);
  if (middle <= at + 1 || after <= middle + 1) return false;
  const block = newId();
  for (let i = at; i < after; i++) paragraphs[i]!.dual = { block, side: i < middle ? 1 : 2 };
  return true;
}

export function readOsf(source: string): ImportedScript {
  const repairs: string[] = [];
  let doc: XmlNode;
  try { doc = parseXml(source, { warnings: repairs }); }
  catch (error) {
    if (error instanceof XmlError) throw new Error("The script XML is damaged. Open the original and export a new copy.");
    throw error;
  }
  const body = child(doc, "paragraphs");
  if (doc.name !== "document" || !body || (attr(doc, "type") && !/open screenplay format/i.test(attr(doc, "type")!))) {
    throw new Error("This file has no Open Screenplay Format document.");
  }
  const warnings = new Set(repairs);
  const aliases = new Map(types);
  for (const style of elements(child(doc, "styles"), "style")) {
    const name = attr(style, "name")?.toLowerCase();
    const type = builtin[Number(attr(style, "builtin_index"))] ?? types.get(styleName(style).toLowerCase());
    if (type && name && !aliases.has(name)) aliases.set(name, type);
  }
  const colors = elements(child(child(doc, "lists"), "revision_colors"), "revision_color");
  const sets = new Map<string, RevisionSet>();
  const revision = (id: string | undefined): string | undefined => {
    if (!id || id === "0") return;
    if (!/^[1-9]\d{0,3}$/.test(id)) { warnings.add("Some revision labels could not be read."); return; }
    if (!sets.has(id)) {
      const color = colors.find(c => attr(c, "index") === id) ?? colors[Number(id)];
      const fallback = revisionColor(Number(id));
      sets.set(id, { id, name: attr(color, "name") || fallback.name, color: fallback.value, date: "", style: "", mark: attr(color, "mark") || "*" });
    }
    return id;
  };
  const paragraphs: Paragraph[] = [], duals: number[] = [];
  for (const para of elements(body, "para")) {
    const style = child(para, "style"), name = styleName(style).toLowerCase();
    const type = aliases.get(name) ?? "general";
    if (name && !aliases.has(name)) warnings.add("Unrecognized paragraph styles appear as General.");
    const runs = elements(para, "text").map(text => {
      const run = readRun(text), id = revision(attr(text, "revision"));
      if (id) run.fdx = { RevisionID: id };
      return run;
    });
    const note = attr(para, "note"), synopsis = attr(para, "synopsis");
    if (note) runs.push({ text: note, note: true });
    const p: Paragraph = { id: newId(), type, runs: normalizeRuns(runs) };
    if (type === "sceneHeading") {
      p.sceneId = p.id;
      const number = attr(para, "number");
      if (number) p.sceneNumber = number;
    }
    const align = attr(style, "align");
    if (align === "center" || align === "right" || align === "left") p.alignment = align;
    if (on(style, "dualdialogue")) duals.push(paragraphs.length);
    if (on(style, "startnewpage")) p.startsNewPage = true;
    const textLength = plainText(runs).length;
    for (const mark of elements(child(para, "marks"), "mark")) {
      const offset = attr(mark, "at"), id = revision(attr(mark, "revision"));
      if (!id || !offset || !/^\d+$/.test(offset) || Number(offset) > textLength) {
        warnings.add("Some deletion marks could not be placed.");
        continue;
      }
      ((p.fdx ??= {}).after ??= []).push({ name: "DeletedTextLocation", attrs: [["Offset", offset], ["RevisionID", id]], children: [] });
    }
    paragraphs.push(p);
    if (synopsis) paragraphs.push({ id: newId(), type: "synopsis", runs: [{ text: synopsis }] });
  }
  for (const at of duals) if (!dualSpeech(paragraphs, at)) warnings.add("Some side-by-side dialogue appears as separate speeches.");
  const titlePage = fieldsFromTitleLines(elements(child(doc, "titlepage"), "para").map(para => {
    const align = attr(child(para, "style"), "align");
    return { align: align === "center" || align === "right" ? align : "left", runs: elements(para, "text").map(readRun), spaceBefore: 0 };
  }));
  const revisions = [...sets.values()].sort((a, b) => Number(a.id) - Number(b.id));
  warnings.add("Check the title page and layout. Custom styles, alternate takes, page locks and production tags stay in the source file.");
  return { script: { titlePage, paragraphs }, warnings: [...warnings], ...(revisions.length ? {
    revisions: { sets: revisions, currentSetId: revisions.at(-1)!.id, tracking: false, showMarks: true },
  } : {}) };
}
