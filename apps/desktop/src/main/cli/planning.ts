// A line is the one-based paragraph position in the saved source, including section titles.
// FDX and Fountain get fresh paragraph IDs each time they open. Never ask a caller to persist those IDs.
import {
  formatEighths, isOmitted, pageLocks, plainText, sceneBlocks, visibleText, type Script,
} from "@screenplay/engine";
import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { z } from "zod/v4";
import { encodeNative } from "../../renderer/core/fileformat.ts";
import { compareProposals, filterEdits, moveDescription, proposals } from "../../renderer/features/compare/tracked.ts";
import { applySceneMove, moveBlock } from "../../renderer/features/outline/move.ts";
import { actLengths, destinations, planningLengths, planningOutline, previewSceneMove, type SceneMove } from "../../renderer/features/outline/plan.ts";
import { paginateForPrint, readPrintSettings } from "../../renderer/features/print/options.ts";
import { trackSession } from "../../renderer/features/revisions/tracking.ts";
import { watchChanges } from "../../renderer/features/track-changes/model.ts";
import { readChosenFile, writeNewFile } from "../safe-fs.ts";
import { CliError, EXIT, type PlanningCommand } from "./args.ts";
import { fsReason, openScript } from "./export.ts";

const line = z.number().int().positive();
const planSchema = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  sceneLines: z.array(line).min(1),
  sectionLine: line.nullable(),
  beforeSceneLine: line.nullable(),
  targets: z.array(z.strictObject({ sectionLine: line.nullable(), eighths: z.number().int().nonnegative() })).default([]),
});
type Plan = z.infer<typeof planSchema>;
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function readPlan(path: string, sourceHash: string): Promise<Plan> {
  let plan: Plan;
  try {
    const bytes = await readChosenFile(path, 4 * 1024 * 1024);
    plan = planSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : message(error);
    throw new CliError(EXIT.input, `Can't read the scene plan. ${reason}`);
  }
  if (plan.sourceHash !== sourceHash) throw new CliError(EXIT.script, "The script has changed. Run outline again and review the plan.");
  return plan;
}

function proposedMove(script: Script, plan: Plan): SceneMove {
  const scenes = new Map(sceneBlocks(script.paragraphs).map(s => [s.start + 1, s.sceneId]));
  const sceneAt = (line: number) => {
    const id = scenes.get(line);
    if (!id) throw new CliError(EXIT.script, `Line ${line} is not a scene heading. Check the outline.`);
    return id;
  };
  const section = plan.sectionLine === null ? null : script.paragraphs[plan.sectionLine - 1];
  if (plan.sectionLine !== null && section?.type !== "section" && section?.type !== "newAct" && section?.type !== "endOfAct") throw new CliError(EXIT.script, "Choose a section line in the outline.");
  try {
    return previewSceneMove(script, plan.sceneLines.map(sceneAt), {
      sectionId: section?.id ?? null,
      beforeSceneId: plan.beforeSceneLine === null ? null : sceneAt(plan.beforeSceneLine),
    });
  } catch (error) { throw new CliError(EXIT.script, message(error)); }
}

type Opened = Awaited<ReturnType<typeof openScript>>;
async function writeCopy({ session }: Opened, move: SceneMove, output: string) {
  // Use the same move transaction and revision observers as the editor. The output starts its own local history.
  const stopRevisions = trackSession(session);
  const stopReview = watchChanges(session, () => "Cold Open CLI");
  try {
    if (!applySceneMove(session, move, false)) throw new Error("These scenes are already in that position.");
    const actual = session.script().paragraphs;
    if (session.doc.validate().length || actual.length !== move.script.paragraphs.length ||
        actual.some((p, i) => {
          const expected = move.script.paragraphs[i]!;
          return p.id !== expected.id || p.type !== expected.type || plainText(p.runs) !== plainText(expected.runs) ||
            visibleText(p) !== visibleText(expected);
        }))
      throw new Error("The move did not match the preview.");
  } catch (error) {
    throw new CliError(EXIT.script, `${message(error)} No file was written.`);
  } finally {
    stopReview();
    stopRevisions();
  }
  const copy = encodeNative(session.doc, basename(output).replace(/\.screenplay$/i, ""), null);
  try { await writeNewFile(output, copy, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CliError(EXIT.output, `${output} already exists. Choose a new name.`);
    throw new CliError(EXIT.output, `Can't write ${output}: ${fsReason(error)}.`);
  }
}

async function outline(command: Extract<PlanningCommand, { kind: "outline" }>, cwd: string) {
  const input = resolve(cwd, command.input);
  const opened = await openScript(input);
  const { session, warnings, data } = opened;
  try {
    const sourceHash = hash(data);
    const plan = command.plan ? await readPlan(resolve(cwd, command.plan), sourceHash) : undefined;
    const script = session.script();
    const blocked = moveBlock(session, false);
    if (blocked && command.out) throw new CliError(EXIT.script, blocked);
    const move = plan && proposedMove(script, plan);
    const proposed = move?.script ?? script;
    const settings = readPrintSettings({});
    const locks = pageLocks(session.doc);
    const current = paginateForPrint(script, settings, locks);
    const preview = proposed === script ? current : paginateForPrint(proposed, settings, locks);
    const { scenes: sizes } = planningLengths(script, current);
    const lineOf = new Map(script.paragraphs.map((p, i) => [p.id, i + 1]));
    const sectionLine = (id: string | null) => id === null ? null : lineOf.get(id)!;
    const blocks = sceneBlocks(script.paragraphs);
    const headingLine = new Map(blocks.map(b => [b.sceneId, b.start + 1]));
    const scenes = blocks.map(({ start, sceneId }) => {
      const heading = script.paragraphs[start]!;
      return { line: start + 1, number: heading.sceneNumber, heading: heading.boneyard ? "" : visibleText(heading), omitted: isOmitted(heading), eighths: sizes.get(sceneId) ?? 0 };
    });
    // outlineOf includes inline notes in the local editor. Keep them out of every CLI label,
    // including a nested section path and the act totals. Only edit the labels, never the saved runs.
    const labels = { ...script, paragraphs: script.paragraphs.map(p => p.type === "section" || p.type === "newAct" || p.type === "endOfAct"
      ? { ...p, runs: p.boneyard ? [] : [{ text: visibleText(p).replace(/\[\[[\s\S]*?(?:\]\]|$)/g, "").trim() }] } : p) };
    const sections = destinations(planningOutline(labels)).map(s => ({
      sectionLine: sectionLine(s.sectionId), title: s.title, endsIn: s.endsIn, sceneLines: s.sceneIds.map(id => headingLine.get(id)!),
    }));
    const next = new Map(actLengths(proposed, preview).map(a => [a.sectionId, a.eighths]));
    const targets = new Map((plan?.targets ?? []).map(t => [t.sectionLine, t.eighths]));
    const acts = actLengths(labels, current).map(a => {
      const line = sectionLine(a.sectionId), target = targets.get(line), after = next.get(a.sectionId) ?? 0;
      return { sectionLine: line, title: a.title, eighths: a.eighths, afterEighths: after,
        targetEighths: target, overTargetEighths: target === undefined ? undefined : after - target };
    });
    if (targets.size !== (plan?.targets.length ?? 0) || acts.filter(a => a.targetEighths !== undefined).length !== targets.size)
      throw new CliError(EXIT.script, "Use only top-level acts from the outline and list each act once.");
    const output = command.out && resolve(cwd, command.out);
    const report = {
      kind: "outline" as const, input, sourceHash, warnings, blocked, scenes, sections, acts, pages: current.pages.length,
      afterPages: preview.pages.length, afterSceneLines: sceneBlocks(proposed.paragraphs).map(s => headingLine.get(s.sceneId)!),
      changed: proposed !== script, output,
    };
    if (output && move) await writeCopy(opened, move, output);
    return report;
  } finally { session.destroy(); }
}

async function readReviewDraft(input: string) {
  const { data, session, warnings } = await openScript(input);
  try { return { hash: hash(data), warnings, proposals: proposals(session.doc, { printableOnly: true }) }; }
  finally { session.destroy(); }
}

async function review(command: Extract<PlanningCommand, { kind: "review" }>, cwd: string) {
  const earlier = await readReviewDraft(resolve(cwd, command.earlier));
  const later = await readReviewDraft(resolve(cwd, command.later));
  const all = compareProposals(earlier.proposals, later.proposals);
  const edits = filterEdits(all, { ...command, from: command.from ?? "", through: command.through ?? "" });
  return {
    kind: "review" as const, earlierHash: earlier.hash, laterHash: later.hash,
    warnings: [...earlier.warnings, ...later.warnings],
    scope: "Pending tracked edits to visible script text and scene moves only. Private notes, additions that cannot be located, and partial deletions whose original visibility is unknown are left out. An earlier-only edit may have been accepted or rejected.",
    counts: { earlier: earlier.proposals.length, later: later.proposals.length, matched: edits.length },
    authors: [...new Set(all.map(edit => edit.author))], edits,
  };
}

export function runPlanning(command: PlanningCommand, cwd: string) {
  return command.kind === "outline" ? outline(command, cwd) : review(command, cwd);
}

export function describePlanning(result: Awaited<ReturnType<typeof runPlanning>>): string {
  if (result.kind === "review") return [
    result.scope,
    `${result.counts.matched} matching edits`,
    ...result.edits.map(e => [
      [e.inDraft, e.move?.proposedBy === "ai-apps" && "Suggested via AI Apps", e.move?.proposedBy === "ai-apps" ? "Approved by " + e.author : e.author || "Name not recorded", e.day, e.scene].filter(Boolean).join(" · "),
      e.move && `Moved ${e.move.headings.join(", ")} · ${moveDescription(e.move)}`,
      e.removed && "- " + e.removed, e.added && "+ " + e.added,
    ].filter(Boolean).join("\n")),
  ].join("\n") + "\n";
  return [
    `${result.input} · ${result.pages} pages`, `sourceHash ${result.sourceHash}`,
    ...result.acts.map(a => `${a.title} · ${formatEighths(a.eighths)} → ${formatEighths(a.afterEighths)} pages` +
      (a.targetEighths === undefined ? "" : ` · target ${formatEighths(a.targetEighths)}`)),
    ...result.sections.map(s => `Section ${s.sectionLine ?? "null"} · ${s.title} · lines ${s.sceneLines.join(", ")}`),
    ...result.scenes.map(s => `${s.line}  ${s.heading} · ${s.omitted ? "omitted" : formatEighths(s.eighths) + " pp."}`),
    result.blocked, result.changed && `Proposed order · ${result.afterSceneLines.join(", ")}`,
    result.output ? "Wrote " + result.output : result.changed ? "Preview only. Give --out COPY.screenplay to save." : "",
  ].filter(Boolean).join("\n") + "\n";
}
