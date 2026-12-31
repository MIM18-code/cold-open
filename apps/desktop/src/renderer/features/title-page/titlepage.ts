// The title page: its fields, Final Draft's TitlePage XML, and the printed layout.
//
// Fields live in the document meta as TitleField[] with Fountain's keys (Title, Credit, Author, Source,
// Draft date, Contact, Copyright), so Fountain export writes them as they are. A script opened from FDX keeps
// Final Draft's own TitlePage XML in the FDX extras, and writeFdx writes those extras back instead of the
// fields. Saving the title page therefore also rebuilds that XML, so edits survive FDX export too. Printing
// lays out the TitlePage XML line by line, which reproduces a Final Draft title page exactly and gives the
// generated one the industry-standard layout.
import { PAGE, fdxTitlePageNode, linesPerPage, wrap, type FdxDocumentExtras, type PageLayout, type Run, type Script, type TitleField, type XmlNode } from "@screenplay/engine";

export interface FieldDef {
  key: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
}

export const FIELDS: readonly FieldDef[] = [
  { key: "Title", label: "Title" },
  { key: "Credit", label: "Credit", placeholder: "Written by" },
  { key: "Author", label: "Author(s)", multiline: true },
  { key: "Source", label: "Source", placeholder: "Based on the novel by", multiline: true },
  { key: "Draft date", label: "Draft date" },
  { key: "Contact", label: "Contact", multiline: true },
  { key: "Copyright", label: "Copyright and notes", multiline: true },
];

// Other spellings that mean the same field, from Fountain files and older drafts.
const ALIASES: Record<string, string> = { authors: "author", notes: "copyright", "draft": "draft date", date: "draft date" };
const canonicalKey = (key: string) => ALIASES[key.trim().toLowerCase()] ?? key.trim().toLowerCase();

export type TitleValues = Record<string, string>;

/** Field values keyed by FIELDS[].key, multi-line values joined with newlines. */
export function valuesOf(fields: readonly TitleField[]): TitleValues {
  const values: TitleValues = {};
  for (const def of FIELDS) {
    const lines = fields.filter((field) => canonicalKey(field.key) === def.key.toLowerCase()).flatMap((field) => field.values);
    values[def.key] = lines.join("\n");
  }
  return values;
}

/** TitleField[] from edited values. Empty fields are left out. */
export function fieldsOf(values: TitleValues): TitleField[] {
  return FIELDS.flatMap((def) => {
    const lines = (values[def.key] ?? "").split("\n").map((line) => line.trimEnd());
    while (lines.length && !lines.at(-1)) lines.pop();
    while (lines.length && !lines[0]) lines.shift();
    return lines.length ? [{ key: def.key, values: lines }] : [];
  });
}

/**
 * The stored fields after an edit. Fields the dialog does not show (a Fountain "Revision:" or "Format:") are
 * kept where they were, and an edited field keeps the key it was stored under ("Authors", "Notes").
 */
export function mergeFields(original: readonly TitleField[], values: TitleValues): TitleField[] {
  const edited = new Map(fieldsOf(values).map((field) => [field.key.toLowerCase(), field.values]));
  const placed = new Set<string>();
  const out: TitleField[] = [];
  for (const field of original) {
    const def = FIELDS.find((candidate) => candidate.key.toLowerCase() === canonicalKey(field.key));
    if (!def) {
      out.push(field);
      continue;
    }
    const key = def.key.toLowerCase();
    if (placed.has(key)) continue;
    placed.add(key);
    const lines = edited.get(key);
    if (lines) out.push({ key: field.key, values: lines });
  }
  for (const field of fieldsOf(values)) if (!placed.has(field.key.toLowerCase())) out.push(field);
  return out;
}

// ----- Final Draft TitlePage XML ---------------------------------------------------------------------------

function children(node: XmlNode, name?: string): XmlNode[] {
  return node.children.filter((child): child is XmlNode => typeof child !== "string" && (!name || child.name === name));
}
function attr(node: XmlNode, name: string): string | undefined {
  return node.attrs.find(([key]) => key === name)?.[1];
}
function textOf(node: XmlNode): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

/** The TitlePage element Final Draft wrote, if the script came from an FDX file. */
export function fdxTitlePage(script: Pick<Script, "fdx">): XmlNode | undefined {
  return [...(script.fdx?.before ?? []), ...(script.fdx?.after ?? [])].find((node) => node.name === "TitlePage");
}

export interface TitleParagraph {
  runs: Run[];
  align: "left" | "center" | "right";
  left: number;
  right: number;
  /** Blank lines above. */
  spaceBefore: number;
  /** Final Draft's page break: this line is the first of a sheet. */
  startsPage?: true;
}

/** The paragraphs of a TitlePage element, one per printed line before wrapping. */
export function titleParagraphs(node: XmlNode): TitleParagraph[] {
  const content = children(node, "Content")[0];
  if (!content) return [];
  return children(content, "Paragraph").map((paragraph) => {
    const align = (attr(paragraph, "Alignment") ?? "Left").toLowerCase();
    const number = (name: string, fallback: number) => {
      const value = Number.parseFloat(attr(paragraph, name) ?? "");
      return Number.isFinite(value) ? value : fallback;
    };
    const runs = children(paragraph, "Text").map((text): Run => {
      const style = new Set((attr(text, "Style") ?? "").split("+"));
      const value = textOf(text);
      return {
        text: style.has("AllCaps") ? value.toUpperCase() : value,
        ...(style.has("Bold") ? { bold: true as const } : {}),
        ...(style.has("Italic") ? { italic: true as const } : {}),
        ...(style.has("Underline") ? { underline: true as const } : {}),
      };
    });
    return {
      runs, align: align === "center" || align === "right" ? align : "left",
      left: number("LeftIndent", 1), right: number("RightIndent", 7.5), spaceBefore: number("SpaceBefore", 0) / 12,
      ...(attr(paragraph, "StartsNewPage") === "Yes" ? { startsPage: true as const } : {}),
    };
  });
}

const plain = (paragraph: Pick<TitleParagraph, "runs">) => paragraph.runs.map((run) => run.text).join("");

/**
 * Guess the fields of a Final Draft title page, which stores only positioned lines. Centered lines near the top
 * are the title, credit, authors and source; a line with a year or "draft" is the draft date; the rest of the
 * lines at the foot are the contact block. Used to fill the Title Page dialog; printing uses the lines as they are.
 */
export function fieldsFromTitlePage(node: XmlNode): TitleField[] {
  return fieldsFromTitleLines(titleParagraphs(node));
}

export function fieldsFromTitleLines(paragraphs: Pick<TitleParagraph, "align" | "runs" | "spaceBefore" | "startsPage">[]): TitleField[] {
  let row = 0;
  const lines = paragraphs.map((paragraph) => {
    // A page break parts the lines as a wide gap does.
    row += paragraph.spaceBefore + (paragraph.startsPage ? 3 : 0);
    const line = { text: plain(paragraph).replace(/\t+/g, "   ").trim(), align: paragraph.align, row };
    row += 1;
    return line;
  }).filter((line) => line.text);
  const values: TitleValues = {};
  const add = (key: string, text: string) => (values[key] = values[key] ? `${values[key]}\n${text}` : text);
  const credit = /^(written|screenplay|teleplay|story|by\b|a screenplay)/i;
  const source = /^(based on|from the|adapted from|inspired by)/i;
  const date = /\b(19|20)\d\d\b|\bdraft\b|\brevis/i;
  const copyright = /©|\(c\)|copyright|\bwga\b|registered/i;
  let stage: "title" | "credit" | "author" | "source" = "title";
  let lastRow = -10;
  for (const line of lines) {
    if (copyright.test(line.text)) add("Copyright", line.text);
    else if (line.align === "center" && stage !== "source" && source.test(line.text)) {
      stage = "source";
      add("Source", line.text);
    } else if (line.align === "center" && credit.test(line.text) && stage === "title" && values.Title) {
      stage = "credit";
      add("Credit", line.text);
    } else if (line.align !== "left" && date.test(line.text) && !values["Draft date"]) add("Draft date", line.text);
    else if (line.align === "center") {
      // A gap of two or more blank lines ends the title and starts the authors when there is no credit line.
      if (stage === "title" && values.Title && line.row - lastRow > 2) stage = "author";
      if (stage === "credit") stage = "author";
      add(stage === "title" ? "Title" : stage === "author" ? "Author" : "Source", line.text);
    } else add("Contact", line.text);
    lastRow = line.row;
  }
  return fieldsOf(values);
}

/**
 * Final Draft TitlePage XML for fields, laid out the standard way (the engine's fdxTitlePageNode, which FDX export
 * also uses for scripts that have no Final Draft title page): title centered a third of the way down, credit and
 * authors below it, the source under them, copyright and notes then contact at the foot on the left, and the
 * draft date at the foot on the right.
 */
export function titlePageNode(fields: readonly TitleField[], page: PageLayout = PAGE): XmlNode {
  return fdxTitlePageNode(fields, page) ?? { name: "TitlePage", attrs: [], children: [{ name: "Content", attrs: [], children: [] }] };
}

/**
 * FDX extras with the TitlePage rebuilt from fields, keeping the element's other children (its header and
 * footer settings). With no fields the title page is removed.
 */
export function withTitlePage(extras: FdxDocumentExtras, fields: readonly TitleField[]): FdxDocumentExtras {
  const page = fdxTitlePage({ fdx: extras }), generated = fields.length ? titlePageNode(fields) : undefined;
  return withPage(extras, generated && page ? { ...page, children: [...page.children.filter((child) => typeof child === "string" || child.name !== "Content"), ...generated.children] } : generated);
}

/** FDX extras with this TitlePage element in place of the one they have, or with none. */
export function withPage(extras: FdxDocumentExtras, page?: XmlNode): FdxDocumentExtras {
  const next = structuredClone(extras), pages = page ? [structuredClone(page)] : [];
  const list = [next.before, next.after].find((nodes) => nodes.some((node) => node.name === "TitlePage"));
  if (list) list.splice(list.findIndex((node) => node.name === "TitlePage"), 1, ...pages);
  else next.after.unshift(...pages);
  return next;
}

/** The fields to show for a script: its own, or for an FDX script that has none, those read from its TitlePage. */
export function titleFields(script: Pick<Script, "titlePage" | "fdx">): TitleField[] {
  if (script.titlePage.length) return script.titlePage;
  const node = fdxTitlePage(script);
  return node ? fieldsFromTitlePage(node) : [];
}

// ----- Printed layout --------------------------------------------------------------------------------------

export interface TitleLine {
  runs: Run[];
  /** Left edge in inches, and line number from the top margin of the first sheet. A line past its foot is on a later one: see titleSheets. */
  x: number;
  y: number;
}

/** Spaces for a tab: to the next half-inch stop. */
function expandTabs(text: string, charsPerInch: number): string {
  const stop = Math.max(1, Math.round(charsPerInch / 2));
  let out = "";
  for (const char of text) out += char === "\t" ? " ".repeat(stop - (out.length % stop)) : char;
  return out;
}

/**
 * The title page as printed lines, or null when the script has none. Uses Final Draft's TitlePage XML when the
 * script has it, otherwise the standard layout of the fields. A page that runs past the foot gives up blank lines,
 * and text too long even for that carries on past it, so no line is ever left out. A page break in the title page
 * starts the next sheet, and each part between breaks is fitted by itself.
 */
export function titlePageLines(script: Pick<Script, "titlePage" | "fdx">, page: PageLayout = PAGE): TitleLine[] | null {
  const raw = fdxTitlePage(script);
  const node = raw && titleParagraphs(raw).some((paragraph) => plain(paragraph).trim()) ? raw
    : script.titlePage.some((field) => field.values.some((value) => value.trim())) ? titlePageNode(script.titlePage, page) : undefined;
  if (!node) return null;
  const paragraphs = titleParagraphs(node), rows = Math.max(1, linesPerPage(page)), lines: TitleLine[] = [];
  for (let from = 0, sheet = 0; from < paragraphs.length;) {
    let to = from + 1;
    while (to < paragraphs.length && !paragraphs[to]!.startsPage) to++;
    const part = fitLines(paragraphs.slice(from, to), page.charsPerInch, rows).map((line) => ({ ...line, y: sheet * rows + line.y }));
    lines.push(...part);
    sheet = part.length ? Math.floor(part.at(-1)!.y / rows) + 1 : sheet + 1;
    from = to;
  }
  return lines.length ? lines : null;
}

/** The printed lines of paragraphs that start at the top of a sheet of `rows` lines. */
function fitLines(paragraphs: readonly TitleParagraph[], cpi: number, rows: number): TitleLine[] {
  // Each paragraph's lines, and the blank lines above it.
  const blocks: { gap: number; lines: TitleLine[] }[] = [];
  let gap = 0;
  for (const paragraph of paragraphs) {
    gap += Math.max(0, paragraph.spaceBefore);
    const runs = paragraph.runs.map((run) => ({ ...run, text: expandTabs(run.text, cpi) }));
    const text = runs.map((run) => run.text).join("");
    const width = Math.max(1, Math.floor((paragraph.right - paragraph.left) * cpi + 1e-6));
    const wrapped = wrap(text, width);
    if (!text.trim()) {
      gap += wrapped.length;
      continue;
    }
    blocks.push({ gap, lines: wrapped.map(([from, to], y) => {
      const chars = to - from;
      const x = paragraph.align === "center" ? (paragraph.left + paragraph.right - chars / cpi) / 2
        : paragraph.align === "right" ? paragraph.right - chars / cpi : paragraph.left;
      return { runs: slice(runs, from, to), x, y };
    }) });
    gap = 0;
  }
  const gaps = fitGaps(blocks.map((block) => block.gap), rows - blocks.reduce((sum, block) => sum + block.lines.length, 0));
  let top = 0;
  return blocks.flatMap((block, i) => {
    top += gaps[i]!;
    const placed = block.lines.map((line) => ({ ...line, y: top + line.y }));
    top += block.lines.length;
    return placed;
  });
}

/** The blank lines between the text of a title page that leaves `room` for them, taken from the widest gaps first. */
function fitGaps(gaps: readonly number[], room: number): number[] {
  if (gaps.reduce((sum, gap) => sum + gap, 0) <= room) return [...gaps];
  // The text alone fills the page and goes on to another: one blank line still keeps its parts apart.
  if (room < 0) return gaps.map((gap) => Math.min(1, Math.floor(gap)));
  const capped = (cap: number) => gaps.map((gap) => Math.min(cap, Math.floor(gap)));
  const total = (cap: number) => capped(cap).reduce((sum, gap) => sum + gap, 0);
  let cap = 0;
  while (cap < room && total(cap + 1) <= room) cap++;
  let spare = room - total(cap);
  return capped(cap).map((gap, i) => (gap < Math.floor(gaps[i]!) && spare-- > 0 ? gap + 1 : gap));
}

/** The lines of each sheet the title page prints on, numbered from that sheet's top margin. Nearly always one. */
export function titleSheets(lines: readonly TitleLine[], page: PageLayout = PAGE): TitleLine[][] {
  const rows = Math.max(1, linesPerPage(page)), sheets: TitleLine[][] = [[]];
  for (const line of lines) {
    const sheet = Math.floor(line.y / rows);
    while (sheets.length <= sheet) sheets.push([]);
    sheets[sheet]!.push({ ...line, y: line.y - sheet * rows });
  }
  return sheets;
}

function slice(runs: readonly Run[], from: number, to: number): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const run of runs) {
    const start = Math.max(from, at), end = Math.min(to, at + run.text.length);
    if (end > start) out.push({ ...run, text: run.text.slice(start - at, end - at) });
    at += run.text.length;
  }
  return out;
}
