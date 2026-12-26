import {
  NON_PRINTING, TEMPLATE_NAMES, documentTemplate, fountainSceneNumber, hasSceneNumbers, importedDeletionMarks, deletionMarks, namesInUse, normalizeCharacterName, otherNames, pageLocks,
  printedTagPlacements, revisedRanges, revisionState, sceneColor, sceneNumbersLocked, scriptNotes, structurePoints, type ScreenplayDoc,
} from "@screenplay/engine";
import { dialogueAlts } from "./alternate-dialogue.ts";
import { records } from "../rewrite/records.ts";
import { readStoredCast } from "../table-read/cast-store.ts";
import { PRONUNCIATION_KEY, parsePronunciations } from "../table-read/pronunciation.ts";
import { shotCount } from "../storyboard/model.ts";
import { changes, tracking } from "../track-changes/model.ts";

export type ExchangeFormat = "fdx" | "fountain";
export interface Loss {
  /** What it is, whatever the count: a warning already answered for these kinds isn't repeated when a count changes. */
  kind: string;
  /** In the writer's words, with a count where that helps: "14 breakdown tags". */
  text: string;
  /** Listed with other losses, but not worth a question alone: an FDX save names it afterwards (fdxText). */
  minor?: true;
}
export interface LossOptions {
  /** The save also writes a table-read file next to the script, which keeps voices, pronunciations and listening notes. */
  tableReadKept?: boolean;
}

const AS_ACTION: ReadonlySet<string> = new Set(["shot", "general", "castList", "newAct", "endOfAct"]);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const list = (items: readonly string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * What reopening the script from this format would not bring back. The local history ID is not listed: every native
 * save writes one, and an exchange copy has no use for it.
 */
export function exchangeLosses(doc: ScreenplayDoc, format: ExchangeFormat, options: LossOptions = {}): Loss[] {
  const out: Loss[] = [];
  const add = (kind: string, n: number, one: string, many?: string) => { if (n) out.push({ kind, text: count(n, one, many) }); };

  // Production work and Final Draft's own notes: FDX has a place for all of it, Fountain for none.
  if (format === "fountain") {
    const script = doc.toScript(), { paragraphs } = script;
    add("page-locks", pageLocks(doc)?.length ?? 0, "locked page");
    if (sceneNumbersLocked(doc) && hasSceneNumbers(paragraphs)) {
      out.push({ kind: "scene-number-lock", text: "The scene number lock (numbers stay)" });
    }
    add("scene-numbers", paragraphs.filter((p) => p.type === "sceneHeading" && p.sceneNumber && !fountainSceneNumber(p.sceneNumber)).length,
      "scene number with characters Fountain can't hold", "scene numbers with characters Fountain can't hold");
    const revisions = revisionText(doc, script);
    if (revisions) out.push({ kind: "revisions", text: revisions });
    add("tags", paragraphs.reduce((n, p) => n + printedTagPlacements(p).length, 0), "breakdown tag");
    add("script-notes", scriptNotes(doc).length, "Final Draft script note");
    add("scene-colors", paragraphs.filter((p) => p.type === "sceneHeading" && sceneColor(p)).length, "scene color");
    const template = documentTemplate(doc);
    if (template && template !== "feature") out.push({ kind: "layout", text: `The ${TEMPLATE_NAMES[template]} page layout` });
    // Fountain has no such elements. The words are kept, so this alone is no reason to ask.
    const asAction = paragraphs.filter((p) => AS_ACTION.has(p.type)).length;
    if (asAction) out.push({ kind: "elements", text: count(asAction, "shot, act break or cast list line that turns into action", "shots, act breaks or cast list lines that turn into action"), minor: true });
  }

  const kept = new Set<string>();
  if (format === "fdx") {
    let named = 0;
    for (const group of dialogueAlts(doc).values()) for (const item of group) {
      kept.add(item.id);
      if (item.author || item.title && item.title !== "Alternate dialogue") named++;
    }
    add("alternative-names", named, "alternate dialogue name or author", "alternate dialogue names or authors");
  }
  // FDX keeps both: characters without a line in Final Draft's own list, and ones who are not there in a private attribute.
  const said = format !== "fountain" ? [] : doc.paragraphs().flatMap((p) => p.type === "sceneHeading" ? Object.values(p.silentCast ?? {}) : []);
  add("silent-cast", said.filter((there) => there).length, "silent appearance");
  add("absent-cast", said.filter((there) => !there).length, "name marked as not in a scene", "names marked as not in a scene");
  const items = records(doc).filter((r) => !kept.has(r.id));
  const notes = items.filter((r) => r.kind === "note" && !(options.tableReadKept && "readSession" in r));
  add("notes", notes.filter((r) => !r.parentId).length, "note");
  add("replies", notes.filter((r) => r.parentId).length, "note reply", "note replies");
  add("alternatives", items.filter((r) => r.kind === "alternative").length, "alternate line");
  add("cuts", items.filter((r) => r.kind === "cut").length, "saved cut");
  add("bookmarks", items.filter((r) => r.kind === "bookmark").length, "bookmark");
  add("storyboard", shotCount(doc), "storyboard shot");
  add("beats", items.filter((r) => r.kind === "beat").length, "beat");

  const edits = changes(doc).length;
  add("tracked-changes", edits, "tracked change");
  if (!edits && tracking(doc)) out.push({ kind: "tracking", text: "The Track Changes setting" });
  // Undo can leave a deleted point's position behind; only points that still exist count.
  add("structure-points", structurePoints(doc).length, "structure point");
  if (!options.tableReadKept) {
    // FDX has the other names that stand in the script.
    const names = otherNames(doc), carried = new Set(format === "fdx" ? namesInUse(names, doc.paragraphs()) : []);
    const cast = readStoredCast(doc), voiced = [cast.narrator, ...cast.characters.map((c) => c.voices)];
    add("voices", voiced.filter((voices) => Object.keys(voices).length).length, "Table Read voice");
    // Names the writer joined under one character, and pairs they said are different people.
    add("cast-names", cast.characters.reduce((n, c) => n + c.aliases.filter((alias) => !carried.has(normalizeCharacterName(alias))).length, 0) + cast.ignoredAliases.length,
      "name choice in the Table Read cast", "name choices in the Table Read cast");
    add("pronunciations", parsePronunciations(doc.meta.get(PRONUNCIATION_KEY)).length, "pronunciation");
  }
  if (smartTypeEntries(doc.meta.get("editor.smartType.v1"))) out.push({ kind: "smarttype", text: "SmartType lists for this script" });

  if (format === "fdx") {
    const paragraphs = doc.paragraphs();
    const outside = (type: string) => paragraphs.filter((p, i) => p.type === type && !(type === "synopsis" && paragraphs[i - 1]?.type === "sceneHeading")).length;
    const minor = (kind: string, n: number, one: string, many?: string) => { if (n) out.push({ kind, text: count(n, one, many), minor: true }); };
    minor("sections", outside("section"), "outline section");
    minor("synopses", outside("synopsis"), "synopsis not under a scene heading", "synopses not under a scene heading");
    minor("fountain-notes", outside("note") + paragraphs.reduce((n, p) => n + (NON_PRINTING.has(p.type) ? 0 : p.runs.filter((r) => r.note).length), 0),
      "Fountain note");
  }
  return out;
}

/** "Blue and Pink revision marks", or the set new changes are being marked with when nothing carries it yet. */
function revisionText(doc: ScreenplayDoc, script: ReturnType<ScreenplayDoc["toScript"]>): string | null {
  const used = new Set<string>();
  for (const p of script.paragraphs) {
    for (const mark of revisedRanges(p)) used.add(mark.setId);
    for (const mark of deletionMarks(p)) used.add(mark.setId);
  }
  for (const marks of importedDeletionMarks(script).values()) for (const mark of marks) used.add(mark.setId);
  const { sets, tracking: marking, currentSetId } = revisionState(doc);
  // Final Draft lists all its colors in every file. Ones nothing uses are not this script's revisions.
  if (used.size) {
    const names = sets.filter((set) => used.has(set.id)).map((set) => set.name.trim().replace(/\s+Rev(\.|isions?)?$/i, "")).filter(Boolean);
    return names.length ? `${list(names)} revision marks` : "Revision marks";
  }
  const current = marking ? sets.find((set) => set.id === currentSetId) : undefined;
  return current ? `The ${current.name.trim().replace(/\s+Rev(\.|isions?)?$/i, "")} revision set` : null;
}

function smartTypeEntries(value: unknown): boolean {
  return !!value && typeof value === "object" && Object.values(value).some((entries) => Array.isArray(entries) && entries.length > 0);
}

/** The question before a save or export that would leave something out, and what each answer does. */
export type ExchangeAnswer = "continue" | "cancel" | "fdx" | "screenplay";
export interface ExchangeQuestion { message: string; detail: string; buttons: string[]; answers: ExchangeAnswer[] }

/**
 * `losses` is what `format` leaves out and `inFdx` what Final Draft would. `native` is true when the script is open
 * from a saved .screenplay file, which already keeps everything.
 */
export function exchangeQuestion(
  name: string, format: ExchangeFormat, action: "save" | "export", losses: readonly Loss[], inFdx: readonly Loss[], native: boolean,
): ExchangeQuestion {
  const label = format === "fdx" ? "Final Draft" : "Fountain", verb = action === "save" ? "Save" : "Export";
  const kept = losses.filter((loss) => !inFdx.some((other) => other.kind === loss.kind));
  const stillLost = inFdx.filter((loss) => !loss.minor);
  const fdxHelps = format === "fountain" && kept.length > 0;
  const detail = [[`The ${action === "save" ? "saved" : "exported"} file will leave out:`, ...losses.map((loss) => `• ${loss.text}`)].join("\n")];
  const copies: string[] = [];
  if (fdxHelps) {
    copies.push(stillLost.length ? `A Final Draft copy keeps ${list(kept.map(inline))}, but not ${list(stillLost.map(inline))}.`
      : `A Final Draft copy keeps ${losses.length === 1 ? "this" : "all of this"}.`);
  }
  copies.push(native ? `“${name}” itself keeps everything.` : "A Cold Open copy (.screenplay) keeps everything.");
  detail.push(copies.join("\n"));
  const choices: [string, ExchangeAnswer][] = [[`${verb} Anyway`, "continue"]];
  if (fdxHelps) choices.push([`${verb} Final Draft Copy…`, "fdx"]);
  if (!native) choices.push(["Save Cold Open Copy…", "screenplay"]);
  choices.push(["Cancel", "cancel"]);
  return {
    message: `${label} can't hold everything in “${name}”.`,
    detail: detail.join("\n\n"), buttons: choices.map(([text]) => text), answers: choices.map(([, answer]) => answer),
  };
}

/** A loss in the middle of a sentence. */
const inline = (loss: Loss) => /^(The|Revision) /.test(loss.text)
  ? loss.text[0]!.toLowerCase() + loss.text.slice(1) : loss.text;
