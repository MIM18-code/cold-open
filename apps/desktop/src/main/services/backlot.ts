import { backlotBaseline, isProductionSnapshot, backlotChanges, type ProductionSnapshot, type ProductionChanges } from "@screenplay/engine";
import { productionState, readProductionState } from "../ai/backlot.ts";
import { AI_SETTINGS } from "../../shared/channels/ai.ts";
import { dialog } from "electron";
import { randomUUID, createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { ServiceContext } from "../context.ts";
import { readChosenFile, UnsafeFileError } from "../safe-fs.ts";
import { connectProject, stageDraft, readBounded, validateOptions, runningService, servesProductionState, productionReviewOf, NEWER_BACKLOT } from "../backlot/client.ts";
import { MAX_BACKLOT_PROJECT_BYTES } from "../backlot/limits.ts";
import { reviewForChange, type BacklotPlan, type BacklotProductionState, type ImportOptions, type ProductionStateResult } from "../../shared/channels/backlot.ts";
type Connection = Awaited<ReturnType<typeof connectProject>>;
type ClosedFileOutcome =
    | { kind: "state"; state: BacklotProductionState }
    | { kind: "newer-format" }
    | { kind: "error"; message: string };
interface CachedClosedFile {
    mtimeMs: number;
    ctimeMs: number;
    size: number;
    ino: number;
    outcome: ClosedFileOutcome;
}
const CAST_MODE_LABELS: Record<ImportOptions["castMode"], string> = {
    add: "add script cast and keep existing cast",
    none: "leave cast assignments unchanged",
    sync: "synchronize script cast, including removals",
};
interface Pending {
    id: string;
    token: string;
    path: string;
    hash: string;
    options: ImportOptions;
    result: any;
    /** Its token went to Backlot in an apply; kept only so the next preview can check the writer's choices. */
    spent?: boolean;
    snapshot: ProductionSnapshot;
    changes: ProductionChanges;
}
export function register(ctx: ServiceContext): void {
    const connections = new Map<number, Connection>(), pending = new Map<number, Pending>(), busy = new Set<number>(), watched = new Set<number>();
    const view = (c: Connection, p: Pending): BacklotPlan => { const review = productionReviewOf(p.result.productionReview); return { id: p.id, title: c.title, project: c.project, stagedPath: p.path, revision: p.result.revision, plan: p.result.plan, addedElements: p.result.addedElements ?? 0, removedElements: p.result.removedElements ?? 0, unresolved: p.result.plan.unresolved, ...(review ? { productionReview: review } : {}) }; };
    // The last title each chosen project's Backlot reported, so "isn't running" can name it without reading the file.
    const titles = new Map<string, string>();
    // Remember the last project cleanly chosen in a handoff dialog so reopening the dialog doesn't start blank.
    let lastChosen: string | undefined;
    // Cache parsed project.json state by path + stat signature so 5-second polling skips re-reading unchanged files.
    const fileCache = new Map<string, CachedClosedFile>();
    // Invalidate stale window connections when a replacement Backlot project is chosen (or cleared) via settings/picker.
    ctx.settings.onChange?.((key, value) => {
        if (key !== AI_SETTINGS.backlotPath) return;
        const next = typeof value === "string" && value ? value : undefined;
        for (const [id, conn] of connections) {
            if (conn.project !== next && !busy.has(id)) {
                connections.delete(id);
                pending.delete(id);
            }
        }
        lastChosen = next;
    });
    const watchSender = (sender: { once(event: "destroyed", listener: () => void): unknown }, id: number) => {
        if (!watched.has(id)) {
            watched.add(id);
            sender.once("destroyed", () => { connections.delete(id); pending.delete(id); watched.delete(id); });
        }
    };
    const readClosedProjectState = async (path: string): Promise<ClosedFileOutcome> => {
        let info: Awaited<ReturnType<typeof stat>>;
        try {
            info = await stat(path);
        }
        catch (error) {
            fileCache.delete(path);
            const code = (error as NodeJS.ErrnoException | null)?.code;
            return { kind: "error", message: code === "ENOENT" ? "The Backlot project file can’t be found. Choose it again if it was moved." : "The Backlot project file could not be read." };
        }
        if (info.size > MAX_BACKLOT_PROJECT_BYTES) {
            fileCache.delete(path);
            return { kind: "error", message: "That file is too large to be a Backlot project." };
        }
        const cached = fileCache.get(path);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs && cached.size === info.size && cached.ino === info.ino)
            return cached.outcome;
        let outcome: ClosedFileOutcome;
        try {
            const bytes = await readChosenFile(path, MAX_BACKLOT_PROJECT_BYTES);
            let parsed: unknown;
            try {
                parsed = JSON.parse(new TextDecoder().decode(bytes));
            }
            catch {
                outcome = { kind: "error", message: "The selected Backlot project file is not valid JSON. Choose a Backlot project.json file." };
                parsed = undefined;
            }
            if (parsed !== undefined) {
                const project = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
                if (!project || typeof project.id !== "string" || !project.id || !Number.isSafeInteger(project.formatVersion)) {
                    outcome = { kind: "error", message: "The selected file is not a Backlot project file. Choose a Backlot project.json file." };
                }
                else if (project.formatVersion > 14) {
                    outcome = { kind: "newer-format" };
                }
                else if (project.formatVersion < 14) {
                    outcome = { kind: "error", message: "The selected Backlot project file uses an older format Cold Open cannot read." };
                }
                else {
                    try {
                        outcome = { kind: "state", state: productionState(project) };
                    }
                    catch (error) {
                        outcome = { kind: "error", message: typeof (error as Error | undefined)?.message === "string" ? (error as Error).message : "This is not a Backlot project file." };
                    }
                }
            }
        }
        catch (error) {
            fileCache.delete(path);
            if (error instanceof UnsafeFileError)
                return { kind: "error", message: error.message };
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (code === "ENOENT")
                return { kind: "error", message: "The Backlot project file can’t be found. Choose it again if it was moved." };
            return { kind: "error", message: typeof (error as Error | undefined)?.message === "string" && (error as Error).message ? (error as Error).message : "The Backlot project file could not be read." };
        }
        if (fileCache.size >= 20 && !fileCache.has(path))
            fileCache.clear();
        fileCache.set(path, { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, ino: info.ino, outcome: outcome! });
        return outcome!;
    };
    // A Backlot that serves GET /production-state is asked; an api 1 Backlot, or a closed one, has its project file read
    // when the file is in a format this Cold Open knows (INTEROP.md 5, and the owner's call for a closed Backlot).
    /**
     * One project's flags, for a handoff connection and a project chosen in Settings alike. Each poll finds the project's
     * current service from its run record, so the bearer only goes to the service that record names and a Backlot that
     * reopened on a new port is picked up. With Backlot closed, a file in a format this Cold Open knows is read.
     */
    const projectState = async (path: string, known: { projectId?: string; title?: string }): Promise<ProductionStateResult> => {
        const running = await runningService(path);
        if (!running) {
            const outcome = await readClosedProjectState(path);
            if (outcome.kind === "state")
                return { source: "file", state: outcome.state, closed: true };
            if (outcome.kind === "newer-format") {
                const title = known.title ?? titles.get(path);
                return { source: "none", reason: "not-running", message: `Backlot isn’t running. Open ${title ? `“${title}”` : "this project"} in Backlot to check schedule impacts.` };
            }
            return { source: "none", reason: "error", message: outcome.message };
        }
        if (running.title) titles.set(path, running.title);
        if (!servesProductionState(running.contract)) return { source: "file", state: await readProductionState(path) };
        // The service, the handoff (when there is one) and the reply must all name the same project.
        if (known.projectId !== undefined && running.contract!.projectId !== known.projectId)
            throw new Error("Backlot has another project open than the one this script was handed to. Choose the open Backlot project again.");
        return { source: "service", ...(await running.client.productionState({ projectId: running.contract!.projectId, revision: running.revision })) };
    };
    ctx.handle("backlot:production-state", async (event): Promise<ProductionStateResult> => {
        try {
            const c = connections.get(event.sender.id);
            if (c) return await projectState(c.project, { projectId: c.id, title: c.title });
            const path = ctx.settings.get<string>(AI_SETTINGS.backlotPath);
            if (!path) return { source: "none", reason: "not-chosen", message: "Choose a Backlot project to check schedule impacts." };
            return await projectState(path, {});
        }
        catch (error) {
            const message = typeof (error as Error | undefined)?.message === "string" ? (error as Error).message : String(error);
            return message === NEWER_BACKLOT ? { source: "none", reason: "newer-backlot", message } : { source: "none", reason: "error", message };
        }
    });
    ctx.handle("backlot:current", async (event) => {
        const id = event.sender.id;
        if (busy.has(id))
            return null;
        const existing = connections.get(id);
        const candidate = existing?.project ?? ctx.settings.get<string>(AI_SETTINGS.backlotPath) ?? lastChosen;
        if (!candidate)
            return null;
        busy.add(id);
        try {
            const c = await connectProject(candidate);
            if (event.sender.isDestroyed())
                return null;
            connections.set(id, c);
            pending.delete(id);
            lastChosen = c.project;
            titles.set(c.project, c.title);
            watchSender(event.sender, id);
            return { title: c.title, project: c.project, projectId: c.id };
        }
        catch (error) {
            const title = existing?.title ?? titles.get(candidate);
            const message = typeof (error as Error | undefined)?.message === "string" ? (error as Error).message : String(error);
            return { remembered: candidate, ...(title ? { title } : {}), error: message };
        }
        finally {
            busy.delete(id);
        }
    });
    ctx.handle("backlot:choose", async (event) => { const w = ctx.windowOf(event.sender), id = event.sender.id; if (!w || busy.has(id))
        throw new Error("Finish the current Backlot request first."); const choice = await dialog.showOpenDialog(w, { title: "Choose the project already open in Backlot", properties: ["openFile"], filters: [{ name: "Backlot project", extensions: ["json"] }] }); if (choice.canceled || !choice.filePaths[0])
        return null; busy.add(id); try {
        const c = await connectProject(choice.filePaths[0]);
        if (event.sender.isDestroyed())
            return null;
        connections.set(id, c);
        pending.delete(id);
        lastChosen = c.project;
        titles.set(c.project, c.title);
        watchSender(event.sender, id);
        return { title: c.title, project: c.project, projectId: c.id };
    }
    finally {
        busy.delete(id);
    } });
    ctx.handle("backlot:preview", async (event, xml: unknown, input: unknown, production: unknown) => {
        const id = event.sender.id, chosen = connections.get(id);
        if (!chosen || busy.has(id))
            throw new Error("Choose an open Backlot project and finish the current request first.");
        let c: Connection = chosen;
        if (typeof xml !== "string")
            throw new Error("Invalid screenplay source.");
        if (!production || Buffer.byteLength(JSON.stringify(production)) > 8000000)
            throw new Error("Invalid production snapshot.");
        const source = production as { baseline: unknown; current: unknown };
        if (!isProductionSnapshot(source.current) || source.baseline !== null && !backlotBaseline(source.baseline))
            throw new Error("Invalid production snapshot.");
        const baseline = backlotBaseline(source.baseline);
        const changes = backlotChanges(baseline?.projectId === c.id ? baseline : null, source.current);
        const options = validateOptions(input), previous = pending.get(id);
        if (options.omitSceneIds.some(scene => !previous?.result.plan.removed?.some((r: any) => r.sceneId === scene)))
            throw new Error("Only scenes listed as missing in the previous preview can be omitted.");
        for (const d of options.sceneDecisions) {
            const unresolved = previous?.result.plan.unresolved?.find((r: any) => r.incomingNumber === d.incomingNumber);
            const remembered = previous?.options.sceneDecisions.find(r => JSON.stringify(r) === JSON.stringify(d));
            if (!remembered && (!unresolved || d.action === "match" && !unresolved.candidates.some((r: any) => r.sceneId === d.sceneId)))
                throw new Error("Review the available scene matches again.");
        }
        busy.add(id);
        try {
            // After a Backlot restart, the project's current service is found as the panel finds it; check() still requires
            // the handed-off project id, and the previous plan stays to validate the writer's choices.
            const running = await runningService(c.project).catch(() => null);
            if (running) connections.set(id, c = { ...c, client: running.client, contract: running.contract });
            const checked = await c.client.check(c.project, c.id);
            const fromFile = async () => productionState(JSON.parse(await readBounded(c.project, MAX_BACKLOT_PROJECT_BYTES)));
            let state: Awaited<ReturnType<typeof fromFile>> | null;
            if (!servesProductionState(checked.contract)) state = await fromFile();
            else try {
                state = (await c.client.productionState({ projectId: c.id, revision: checked.revision })).state;
            }
            catch {
                // Cold Open's own flags are only a guess sent along; a Backlot that reviews the list checks its board itself.
                state = (checked.contract?.accepts.breakdownImport?.productionChanges ?? 0) >= 1 ? null : await fromFile();
            }
            for (const change of changes.scenes) change.review = reviewForChange(state, change, options.sceneDecisions);
            const path = await stageDraft(c.project, xml), result = await c.client.plan(path, options, undefined, changes);
            if (event.sender.isDestroyed() || connections.get(id) !== c)
                throw new Error("The project connection changed.");
            const p: Pending = { id: randomUUID(), token: result.planToken, path, hash: createHash("sha256").update(xml).digest("hex"), options, result, snapshot: source.current, changes };
            pending.set(id, p);
            return view(c, p);
        }
        finally {
            busy.delete(id);
        }
    });
    ctx.handle("backlot:apply", async (event, planId: unknown) => {
        const id = event.sender.id, c = connections.get(id), p = pending.get(id), w = ctx.windowOf(event.sender);
        if (!c || !p || p.spent || p.id !== planId || !w || busy.has(id))
            throw new Error("Review a current import plan first.");
        if (p.result.plan.unresolved.length)
            throw new Error("Resolve ambiguous scene identities and preview again before applying.");
        busy.add(id);
        try {
            const answer = await dialog.showMessageBox(w, { type: "warning", message: `Apply this captured draft to “${c.title}” in Backlot?`, detail: `${p.result.plan.added?.length ?? 0} new scenes, ${p.result.plan.omit?.length ?? 0} omitted scenes, and ${p.result.addedElements ?? 0} new breakdown elements. Cast: ${CAST_MODE_LABELS[p.options.castMode]}. Backlot checks the reviewed project revision and lets you reverse this with Undo. This does not reorder shoot days or send call sheets. The captured FDX stays at ${p.path}. Later Cold Open edits are not included.`, buttons: ["Cancel", "Apply reviewed import"], defaultId: 0, cancelId: 0 });
            if (answer.response !== 1)
                return null;
            if (event.sender.isDestroyed() || connections.get(id) !== c || pending.get(id) !== p)
                throw new Error("The reviewed project changed.");
            const current = await c.client.check(c.project, c.id);
            if (current.revision !== p.result.revision)
                throw new Error("Backlot changed since the preview. Preview again.");
            if (createHash("sha256").update(await readBounded(p.path, 8000000)).digest("hex") !== p.hash)
                throw new Error("The captured FDX changed. Preview again.");
            // A plan token is single-use and dies with Backlot's service, so a refused apply needs a new preview, not a retry.
            // The plan stays, spent, so that preview can still check the writer's scene choices against it.
            p.spent = true;
            const result = await c.client.plan(p.path, p.options, p.token, p.changes);
            pending.delete(id);
            return { revision: result.revision, project: c.title, stagedPath: p.path, baseline: { ...p.snapshot, sentAt: new Date().toISOString(), projectId: c.id, revision: result.revision } };
        }
        finally {
            busy.delete(id);
        }
    });
}
