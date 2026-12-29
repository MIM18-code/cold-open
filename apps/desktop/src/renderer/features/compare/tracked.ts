// A text diff has no author. Compare only the proposals each draft still has,
// including moves and deleted words that aren't in the plain script.
import { isOmitted, NON_PRINTING, plainText, visibleText, type BodyFragment, type Paragraph, type ScreenplayDoc } from "@screenplay/engine";
import { changes, fragment, fragmentText, isPending } from "../track-changes/model.ts";
import { isHeading } from "../track-changes/moves.ts";

export interface Proposal {
  id: string;
  sessionId: string;
  author: string;
  time: number;
  added: string;
  removed: string;
  move?: { headings: string[]; wasAfter: string | null; nowAfter?: string | null; proposedBy?: "ai-apps" };
  scene?: string;
  at?: { paragraphId: string; offset: number };
}

const printable = (line: Paragraph) => !NON_PRINTING.has(line.type) && !line.boneyard && !isOmitted(line);
function publicLabel(line: Paragraph): string {
  return printable(line) ? visibleText(line) : line.type === "section" ? "Section" : "Hidden scene";
}

function printedFragment(part: BodyFragment, host?: Paragraph): string {
  const first = host && printable(host) ? plainText(part.runs.filter(r => !r.note)) : "";
  return first + part.paragraphs.filter(printable).map(p => "\n" + visibleText(p)).join("");
}

export function proposals(doc: ScreenplayDoc, options: { printableOnly?: boolean } = {}): Proposal[] {
  if (!isPending(doc)) return [];
  const { printableOnly } = options;
  const paragraphs = doc.paragraphs();
  const lines = new Map(paragraphs.map(p => [p.id, p]));
  const heading = (p: Paragraph) => [printableOnly && !printable(p) ? undefined : p.sceneNumber,
    printableOnly ? publicLabel(p) : visibleText(p)].filter(Boolean).join("  ");
  const scenes = new Map<string, string>();
  const previousHeading = new Map<string, string | null>();
  let scene = "", previous: string | null = null;
  for (const line of paragraphs) {
    if (isHeading(line)) {
      previousHeading.set(line.id, previous);
      const label = heading(line);
      previous = label || (line.type === "sceneHeading" ? "Untitled scene" : "Untitled section");
      scene = line.type === "sceneHeading" ? label : "";
    }
    if (scene) scenes.set(line.id, scene);
  }
  return changes(doc, printableOnly ? publicLabel : visibleText).flatMap(edit => {
    const { id, sessionId, author, time, move, range, paragraphId, breaks } = edit;
    const start = range ? doc.positionAt(range.from) ?? undefined : undefined;
    // A hard break belongs to the newly inserted paragraph. positionAt on
    // the break itself would navigate to the end of the preceding scene.
    const first = move ? paragraphId : edit.added.startsWith("\n") ? breaks[0] : undefined;
    const at = first && range && lines.has(first) ? { paragraphId: first, offset: 0 } : start;
    const deleted = edit.removed.paragraphs.find(p => p.type === "sceneHeading");
    const label = deleted && !edit.added ? heading(deleted) : at && scenes.get(at.paragraphId);
    let added = edit.added, removed = fragmentText(edit.removed);
    if (printableOnly && !move) {
      const host = start && lines.get(start.paragraphId);
      // The saved addition is plain text without note boundaries. Only
      // return text whose current formatted range still matches it.
      added = added && range && doc.bodySlice(range.from, range.to) === added
        ? printedFragment(fragment(paragraphs, range.from, range.to), host) : "";
      // Older partial deletions have no record of their original element.
      // The current line may have been converted from an inline note.
      const prior = edit.lines?.find(([was]) => was.id === paragraphId)?.[0];
      removed = printedFragment(edit.removed, edit.removedFromPrint === true ? prior ?? lines.get(paragraphId) : undefined);
      if (!added && !removed) return [];
    }
    // The tracker records where rejection would put the scene back. Its current position comes from this draft.
    const placement = move && { headings: move.headings, wasAfter: move.after ?? null, nowAfter: previousHeading.get(paragraphId),
      ...(move.proposedBy && { proposedBy: move.proposedBy }) };
    return [{ id, sessionId, author, time, added, removed, move: placement, at, scene: label }];
  });
}

export function moveDescription(move: NonNullable<Proposal["move"]>) {
  const was = move.wasAfter === null ? "Was first in the script" : "Was after " + (move.wasAfter || "an untitled scene");
  if (move.nowAfter === undefined) return was;
  return was + (move.nowAfter === null ? " · Now first" : " · Now after " + move.nowAfter);
}

export interface ComparedEdit extends Proposal {
  inDraft: "earlier" | "later" | "both";
  day: string;
}

// An HTML date field gives a local calendar day. UTC midnight can fall on
// the previous evening here. A malformed clock mustn't break the comparison.
function localDay(time: number): string {
  const date = new Date(time), year = date.getFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) return "";
  return [String(year).padStart(4, "0"), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

// The same proposal can move to another line without its wording changing.
// A writer can also keep typing into it after saving the earlier version.
// Move labels come from the current headings. Renaming one isn't a new move.
function sameEdit(a: Proposal, b: Proposal): boolean {
  return a.sessionId === b.sessionId && a.author === b.author && a.time === b.time &&
    a.added === b.added && a.removed === b.removed && !!a.move === !!b.move && a.move?.proposedBy === b.move?.proposedBy;
}

export function compareProposals(earlier: Proposal[], later: Proposal[]): ComparedEdit[] {
  const before = new Map(earlier.map(edit => [edit.id, edit]));
  const rows: ComparedEdit[] = [];
  for (const edit of later) {
    const prior = before.get(edit.id);
    const shared = prior && sameEdit(prior, edit);
    if (shared) before.delete(edit.id);
    rows.push({ ...edit, inDraft: shared ? "both" : "later", day: localDay(edit.time) });
  }
  for (const edit of before.values()) rows.push({ ...edit, inDraft: "earlier", day: localDay(edit.time) });
  return rows.sort((a, b) => b.time - a.time);
}

export interface EditFilter {
  author?: string;
  from: string;
  through: string;
  includeShared: boolean;
}

export function filterEdits(rows: ComparedEdit[], { author, from, through, includeShared }: EditFilter): ComparedEdit[] {
  return rows.filter(edit => (includeShared || edit.inDraft !== "both") &&
    (author === undefined || author === edit.author) &&
    (!from || edit.day >= from) && (!through || !!edit.day && edit.day <= through));
}
