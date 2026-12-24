// The active speech is ordinary script text. Final Draft stores the other takes as numbered Alt entries,
// referenced in order by the dialogue paragraph. Current counts from zero and includes the active take.
import {
  DEFAULT_EXTRAS, fdxParagraphNodes, paragraphsFromFdxNodes, plainText, ScreenplayDoc, xmlAttr, xmlText,
  type Paragraph, type Script, type XmlNode,
} from "@screenplay/engine";
import { activeSlot, anchorAt, createRecord, putRecord, records, resolveAnchor, takeParagraph, type ProjectRecord } from "../rewrite/records.ts";

const collectionOf = (script: Script) => [...(script.fdx?.before ?? []), ...(script.fdx?.after ?? [])].find(n => n.name === "AltCollection");
const linksOf = (p: Paragraph) => [...(p.fdx?.before ?? []), ...(p.fdx?.after ?? [])].filter(n => n.name === "Alts");
const altId = (node: XmlNode) => xmlAttr(node, "Id") ?? "";
const childNodes = (n: XmlNode) => n.children.filter((c): c is XmlNode => typeof c !== "string");

/** Consume only complete groups. Unrecognized or shared links stay in the original XML for the next save. */
export function openDialogueAlts(script: Script, warnings: string[]): ScreenplayDoc {
  const collection = collectionOf(script);
  if (!collection) return ScreenplayDoc.fromScript(script);
  const entries = new Map<string, XmlNode | null>();
  for (const child of childNodes(collection)) {
    if (child.name === "Alt") entries.set(altId(child), entries.has(altId(child)) ? null : child);
  }
  const used = new Set<string>();
  for (const p of script.paragraphs) {
    for (const link of linksOf(p)) for (const ref of childNodes(link)) {
      const id = xmlText(ref);
      if (used.has(id)) entries.set(id, null);
      used.add(id);
    }
  }
  const taken = new Set<XmlNode>();
  const items: { id: string; record: ProjectRecord }[] = [];
  let warned = false;
  for (const p of script.paragraphs) {
    if (p.type !== "dialogue") continue;
    const links = linksOf(p), link = links[0];
    if (!link) continue;
    const refs = childNodes(link), currentAttr = xmlAttr(link, "Current");
    const current = /^\d+$/.test(currentAttr ?? "") ? Number(currentAttr) : NaN;
    const group = refs.map((ref, index) => {
      const id = xmlText(ref), entry = entries.get(id);
      if (ref.name !== "AltId" || !entry || !/^[1-9]\d*$/.test(id) || entry.attrs.length !== 1) return;
      const nodes = childNodes(entry);
      if (nodes.length !== 1 || nodes[0]?.name !== "Paragraph") return;
      const [paragraph] = paragraphsFromFdxNodes(nodes);
      if (!paragraph || paragraph.dual || paragraph.runs.some(r => r.note)) return;
      const slot = index < current ? index : index + 1;
      const record = createRecord("alternative", "Alternate dialogue", plainText(paragraph.runs), { take: { slot, fdxId: id, paragraph } });
      if (record.text.length > 20000 || JSON.stringify(record).length > 490000) return;
      return { entry, record };
    });
    if (links.length !== 1 || link.attrs.length !== 1 || !Number.isInteger(current) || current < 0 || current > refs.length ||
      !refs.length || group.some(item => !item) || items.length + refs.length > 400) {
      if (!warned) {
        warned = true;
        warnings.push("Some alternate dialogue was kept in the Final Draft file, but couldn't be opened for editing.");
      }
      continue;
    }
    for (const item of group) {
      taken.add(item!.entry);
      items.push({ id: p.id, record: item!.record });
    }
    for (const list of [p.fdx?.before, p.fdx?.after]) if (list?.includes(link)) list.splice(list.indexOf(link), 1);
  }
  collection.children = collection.children.filter(c => typeof c === "string" || !taken.has(c));
  const doc = ScreenplayDoc.fromScript(script);
  for (const { id, record } of items) putRecord(doc, { ...record, anchor: anchorAt(doc, { paragraphId: id, offset: 0 }) });
  return doc;
}

/** Dialogue Desk drafts are private works in progress. Only attached alternatives go to a co-writer. */
export function dialogueAlts(doc: ScreenplayDoc): Map<string, ProjectRecord[]> {
  const groups = new Map<string, ProjectRecord[]>();
  for (const item of records(doc, "alternative")) {
    if (item.dialogueDraft) continue;
    const id = resolveAnchor(doc, item.anchor)?.paragraphId;
    if (!id) continue;
    const p = doc.paragraph(id);
    if (p.type !== "dialogue" || linksOf(p).length) continue;
    const list = groups.get(id) ?? [];
    list.push(item);
    groups.set(id, list);
  }
  return groups;
}

/** Only the full-script FDX delivery includes inactive takes. Printing, sides and production see the active words. */
export function withDialogueAlts(script: Script, doc: ScreenplayDoc): Script {
  const groups = dialogueAlts(doc);
  if (!groups.size) return script;
  const copy = structuredClone(script);
  let collection = collectionOf(copy);
  if (!collection) {
    collection = { name: "AltCollection", attrs: [], children: [] };
    (copy.fdx ??= structuredClone(DEFAULT_EXTRAS)).after.push(collection);
  }
  const used = new Set(childNodes(collection).map(altId));
  // An unresolved reference in preserved XML must never pick up another speaker's newly added take.
  for (const p of copy.paragraphs) for (const link of linksOf(p)) {
    for (const ref of childNodes(link)) used.add(xmlText(ref));
  }
  let next = 1;
  for (const p of copy.paragraphs) {
    const items = groups.get(p.id);
    if (!items) continue;
    const current = activeSlot(items);
    items.sort((a, b) => (a.take?.slot ?? Infinity) - (b.take?.slot ?? Infinity) || a.created.localeCompare(b.created));
    const refs: XmlNode[] = [];
    for (const item of items) {
      let id = item.take?.fdxId;
      if (typeof id !== "string" || !/^[1-9]\d*$/.test(id) || used.has(id)) {
        while (used.has(String(next))) next++;
        id = String(next++);
      }
      used.add(id);
      const paragraph = takeParagraph(item) ?? { id: item.id, type: "general", fdx: { type: null }, runs: [{ text: item.text }] };
      collection.children.push({ name: "Alt", attrs: [["Id", id]], children: fdxParagraphNodes([paragraph]) });
      refs.push({ name: "AltId", attrs: [], children: [id] });
    }
    ((p.fdx ??= {}).after ??= []).push({ name: "Alts", attrs: [["Current", String(current)]], children: refs });
  }
  return copy;
}
