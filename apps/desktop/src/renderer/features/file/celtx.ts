// Legacy Celtx stores a script as HTML. Parse it as data, without a browser document or its network loader.
import { newId, normalizeRuns, type ElementType, type Paragraph, type Run, type TitleField } from "@screenplay/engine";
import { parse, type DefaultTreeAdapterTypes as Html } from "parse5";
import type { ImportedScript } from "./editor-import.ts";

const types = new Map<string, ElementType>([
  ["sceneheading", "sceneHeading"], ["action", "action"], ["character", "character"], ["dialog", "dialogue"],
  ["dialogue", "dialogue"], ["parenthetical", "parenthetical"], ["transition", "transition"], ["shot", "shot"],
  ["text", "general"], ["lyrics", "lyrics"], ["note", "note"], ["act", "newAct"], ["endofact", "endOfAct"],
]);
const fields = new Map([["author", "Author"], ["dc.source", "Source"], ["dc.rights", "Copyright"], ["cx.contact", "Contact"], ["cx.byline", "Credit"]]);
const attr = (el: Html.Element, key: string) => el.attrs.find(a => a.name === key)?.value ?? "";
const classes = (el: Html.Element) => attr(el, "class").toLowerCase().split(/\s+/);

function paragraphRuns(el: Html.Element): Run[] {
  const runs: Run[] = [];
  function visit(nodes: Html.ChildNode[], style: Omit<Run, "text">, depth: number) {
    if (depth > 100) throw new Error("This Celtx script contains too many nested styles.");
    for (const node of nodes) {
      if (node.nodeName === "#text" && "value" in node) {
        const text = node.value.replace(/[\t\r\n ]+/g, " ").replaceAll("\u00a0", " ");
        runs.push({ ...style, text });
      } else if ("tagName" in node) {
        const tag = node.tagName;
        if (["script", "style", "noscript", "iframe", "object", "svg", "template"].includes(tag)) continue;
        if (tag === "br") { runs.push({ text: "\n" }); continue; }
        if (classes(node).includes("note") && attr(node, "text")) {
          runs.push({ text: attr(node, "text"), note: true });
          // A note can also wrap the words it belongs to.
          visit(node.childNodes, style, depth + 1);
          continue;
        }
        const css = attr(node, "style");
        const next = { ...style };
        if (tag === "b" || tag === "strong" || /font-weight:\s*(?:bold|[7-9]00)/i.test(css)) next.bold = true;
        if (tag === "i" || tag === "em" || /font-style:\s*italic/i.test(css)) next.italic = true;
        if (tag === "u" || /text-decoration:\s*underline/i.test(css)) next.underline = true;
        if (tag === "s" || tag === "strike" || /text-decoration:\s*line-through/i.test(css)) next.strikeout = true;
        visit(node.childNodes, next, depth + 1);
      }
    }
  }
  visit(el.childNodes, {}, 0);
  // A terminal br is part of Celtx's paragraph template. Keep deliberate breaks inside the paragraph.
  const normalized = normalizeRuns(runs);
  const last = normalized.at(-1);
  if (last && !last.note) last.text = last.text.replace(/\n *$/, "");
  return normalized.filter(run => run.text);
}

export function readCeltx(source: string): ImportedScript {
  const tree = parse(source, { scriptingEnabled: false });
  const titlePage: TitleField[] = [], paragraphs: Paragraph[] = [];
  const warnings = new Set(["Scratch pages, media, breakdown tags and revision history stay in the Celtx project."]);
  const stack: Html.ChildNode[] = tree.childNodes.slice().reverse();
  let known = false;
  while (stack.length) {
    const el = stack.pop()!;
    if (!("tagName" in el)) continue;
    if (el.tagName === "p") {
      const type = classes(el).map(name => types.get(name)).find(Boolean);
      const runs = paragraphRuns(el);
      if (type) known = true;
      if (!type && !runs.length) continue;
      if (!type) warnings.add("Unrecognized paragraph styles appear as General.");
      const p: Paragraph = { id: newId(), type: type ?? "general", runs };
      if (p.type === "sceneHeading") {
        p.sceneId = p.id;
        const number = attr(el, "scenestr") || attr(el, "scenenumber");
        if (number) p.sceneNumber = number;
      }
      paragraphs.push(p);
    } else if (el.tagName === "title") {
      const text = el.childNodes.map(n => "value" in n ? n.value : "").join("").trim();
      if (text) titlePage.push({ key: "Title", values: [text] });
    } else if (el.tagName === "meta") {
      const key = fields.get(attr(el, "name").toLowerCase()), text = attr(el, "content").trim();
      if (key && text) titlePage.push({ key, values: text.split("\n") });
    } else if (!["script", "style", "noscript", "iframe", "object", "svg", "template"].includes(el.tagName)) {
      for (let i = el.childNodes.length - 1; i >= 0; i--) stack.push(el.childNodes[i]!);
    }
  }
  if (!known) throw new Error("This Celtx file has no recognizable screenplay paragraphs.");
  return { script: { titlePage, paragraphs }, warnings: [...warnings] };
}
