// Work on a snapshot from disk. Exchange formats get new paragraph IDs on each
// import, so a change names the file's hash, a one-based position and exact words.
import {
  characterReport, isOmitted, NON_PRINTING, otherNames, pageLocks, sceneReport, scriptStatistics, visibleText, type Paragraph,
} from "@screenplay/engine";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { z } from "zod/v4";

import { MAX_PARAGRAPH } from "../../shared/channels/ai-apps.ts";
import { encodeNative } from "../../renderer/core/fileformat.ts";
import type { DocumentSession } from "../../renderer/core/session.ts";
import { replaceInDocument } from "../../renderer/features/editor/replace.ts";
import { paginateForPrint, readPrintSettings } from "../../renderer/features/print/options.ts";
import { formatFindings } from "../../renderer/features/proofread/check.ts";
import { trackSession } from "../../renderer/features/revisions/tracking.ts";
import { watchChanges } from "../../renderer/features/track-changes/model.ts";
import { readChosenFile, writeNewFile } from "../safe-fs.ts";
import { CliError, EXIT, type DraftCommand } from "./args.ts";
import { fsReason, openScript } from "./export.ts";

const wording = z.string().max(MAX_PARAGRAPH).refine(text =>
  text.isWellFormed() && !/[\u0000-\u0008\u000a-\u001f\u2028\u2029]/.test(text), "Use a single line.");
const plan = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  changes: z.array(z.strictObject({
    line: z.number().int().positive(), before: wording,
    after: wording.refine(text => !!text.trim(), "Replacement text can't be blank."),
  })).min(1).max(1000),
});

async function readChanges(path: string) {
  let data: Uint8Array;
  try { data = await readChosenFile(path, 8 * 1024 * 1024); }
  catch (error) { throw new CliError(EXIT.input, `Can't read ${path}: ${fsReason(error)}.`); }
  let json: unknown;
  try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); }
  catch { throw new CliError(EXIT.input, "The changes file must be UTF-8 JSON."); }
  const parsed = plan.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new CliError(EXIT.input, `Invalid ${issue.path.join(".") || "changes file"}: ${issue.message}`);
  }
  return parsed.data;
}

const visible = (p: Paragraph) => !NON_PRINTING.has(p.type) && !p.boneyard && !isOmitted(p);
const editable = (p: Paragraph) => visible(p) && !p.runs.some(run => run.note) && wording.safeParse(visibleText(p)).success;

function applyChanges(session: DocumentSession, sourceHash: string, input: z.infer<typeof plan>) {
  if (input.sourceHash !== sourceHash) throw new CliError(EXIT.script, "The script changed. Inspect it again before editing.");
  const { paragraphs } = session.script(), seen = new Set<number>();
  // Validate every change against the same snapshot before making the first edit.
  const targets = input.changes.map(({ line, before, after }) => {
    if (seen.has(line)) throw new CliError(EXIT.input, `Give only one change for line ${line}.`);
    seen.add(line);
    const paragraph = paragraphs[line - 1];
    if (!paragraph || !editable(paragraph)) throw new CliError(EXIT.script, `Line ${line} is missing or cannot be edited. Check inspect --lines.`);
    if (visibleText(paragraph) !== before) throw new CliError(EXIT.script, `The text on line ${line} does not match. Inspect the script again.`);
    if (before === after) throw new CliError(EXIT.input, `Line ${line} is unchanged.`);
    return { id: paragraph.id, before, after };
  });
  // The editor normally attaches both observers when it opens a document.
  // A headless edit must also mark revised pages and leave proposals reviewable.
  const stopRevisions = trackSession(session);
  const stopReview = watchChanges(session, () => "Cold Open CLI");
  try {
    for (const { id, before, after } of targets) replaceInDocument(session, id, 0, before.length, after);
  } finally {
    stopReview();
    stopRevisions();
  }
  if (session.doc.validate().length || targets.some(({ id, after }) => visibleText(session.doc.paragraph(id)) !== after)) {
    throw new CliError(EXIT.script, "The changes could not be applied cleanly. No file was written.");
  }
}

export async function runDraft(command: DraftCommand, cwd: string) {
  const input = resolve(cwd, command.input);
  const { session, data, warnings } = await openScript(input);
  try {
    const sourceHash = createHash("sha256").update(data).digest("hex");
    const changes = command.kind === "edit" ? await readChanges(resolve(cwd, command.changes)) : undefined;
    if (changes) applyChanges(session, sourceHash, changes);
    const draft = session.script();
    const pagination = paginateForPrint(draft, readPrintSettings({}), pageLocks(session.doc));
    // The report's heading, location and longest-scene fields come from the
    // paragraph runs. Exclude private notes before deriving any of them.
    const script = { ...draft, paragraphs: draft.paragraphs.map(p =>
      p.runs.some(run => run.note) ? { ...p, runs: p.runs.filter(run => !run.note) } : p) };
    const names = otherNames(session.doc, script.paragraphs);
    const scenes = sceneReport(script, pagination, names);
    const lineOf = new Map(script.paragraphs.map((p, index) => [p.id, index + 1]));
    const report = {
      input, sourceHash, warnings,
      stats: scriptStatistics(script, pagination, scenes, names),
      // IDs generated on import are local to this run. Give callers stable line numbers instead.
      scenes: scenes.map(({ headingId, sceneId: _, ...scene }) => ({ ...scene, line: lineOf.get(headingId) })),
      characters: characterReport(script, pagination, names).map(({ firstParagraphId, lastParagraphId, ...row }) => ({
        ...row, firstLine: lineOf.get(firstParagraphId), lastLine: lineOf.get(lastParagraphId),
      })),
      findings: formatFindings(script).map(({ paragraphId, rule, message }) => ({ line: lineOf.get(paragraphId), rule, message })),
      lines: command.kind === "inspect" && command.lines ? draft.paragraphs.flatMap((p, index) =>
        visible(p) ? [{ line: index + 1, type: p.type, text: visibleText(p), editable: editable(p) }] : []) : undefined,
      changes: changes?.changes,
    };
    const output = command.kind === "edit" && command.out ? resolve(cwd, command.out) : undefined;
    if (output) {
      const copy = encodeNative(session.doc, basename(output).replace(/\.screenplay$/i, ""), null);
      try { await writeNewFile(output, copy, 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CliError(EXIT.output, `${output} already exists. Choose a new name.`);
        throw new CliError(EXIT.output, `Can't write ${output}: ${fsReason(error)}.`);
      }
    }
    return { ...report, output };
  } finally { session.destroy(); }
}

export function describeDraft(report: Awaited<ReturnType<typeof runDraft>>): string {
  const { stats, scenes, characters, lines, findings, changes, output } = report;
  return [
    `${report.input}  ${stats.pages} pages · ${stats.scenes} scenes · ${stats.words} words`,
    ...scenes.map(s => `${s.number}  ${s.heading}  ${s.omitted ? "omitted" : "p. " + s.page + " · " + s.length}`),
    ...characters.map(c => `${c.name}  ${c.speeches} speeches · ${c.words} words`),
    ...(lines ?? []).map(p => `${p.line}  ${p.type}${p.editable ? "" : " (read only)"}  ${p.text}`),
    ...findings.map(f => `Line ${f.line}: ${f.message}`),
    ...(changes ?? []).map(c => `Line ${c.line}\n- ${c.before}\n+ ${c.after}`),
    ...(changes ? [output ? `Wrote ${output}` : "Preview only. Give --out COPY.screenplay to save."] : []),
  ].join("\n") + "\n";
}
