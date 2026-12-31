import { backlotBaseline, isProductionSnapshot, backlotChanges, type ProductionSnapshot, type ProductionChanges } from "@screenplay/engine";
import { productionState, readProductionState } from "../ai/backlot.ts";
import { fileStamp } from "../file-stamp.ts";
import { BacklotLinks, type ProjectLink } from "../backlot/links.ts";
import { dialog, type IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { dirname, basename, join } from "node:path";
import { lstat, realpath, stat } from "node:fs/promises";
import type { ServiceContext } from "../context.ts";
import { readChosenFile, realOrNull, UnsafeFileError } from "../safe-fs.ts";
import { connectProject, runningProjects, singleProjectFolder, stageDraft, withPreviewDraft, readBounded, validateOptions, runningService, servesProductionState, productionReviewOf, NEWER_BACKLOT } from "../backlot/client.ts";
import { MAX_BACKLOT_PROJECT_BYTES } from "../backlot/limits.ts";
import { counted, reviewForChange, type BacklotPlan, type BacklotScript, type PlanRow, type BacklotProductionState, type ImportOptions, type ProductionStateResult } from "../../shared/channels/backlot.ts";
type Connection = Awaited<ReturnType<typeof connectProject>> & { sessionId: string };
type ClosedFileOutcome =
    | { kind: "state"; state: BacklotProductionState }
    | { kind: "newer-format" }
    | { kind: "error"; message: string };
interface CachedClosedFile {
    stamp: string;
    outcome: ClosedFileOutcome;
}
const CAST_MODE_LABELS: Record<ImportOptions["castMode"], string> = {
    add: "Add names and keep existing cast",
    none: "Leave cast unchanged",
    sync: "Add and remove cast to match the draft",
};
interface Pending {
    id: string;
    ready: boolean;
    xml: string;
    options: ImportOptions;
    result: any;
    /** A failed apply keeps the scene choices for the next preview. */
    spent?: boolean;
    snapshot: ProductionSnapshot;
    changes: ProductionChanges;
}
// Projects are pinned to the real path chosen in the picker. Replacing the file or an ancestor with a
// symlink cannot redirect a later automatic reconnect, schedule read, or staged copy to a new project.
function checkProjectLocation(project: string): void {
    const destination = realOrNull(project);
    if (destination && destination !== project)
        throw new Error("The Backlot project moved. Choose its folder again.");
}

async function reviewDraft(client: Connection["client"], path: string, options: ImportOptions, changes: ProductionChanges) {
    // Without an omission list Backlot identifies every active missing scene. Asking to
    // keep them all up front fails when a new scene has taken one's number.
    const { omitSceneIds, ...discovery } = options;
    const first = await client.plan(path, discovery, undefined, changes);
    const incoming = new Set<string>([...first.plan.added ?? [], ...first.plan.matched ?? []].map(row => row.number?.trim()));
    const missing = first.plan.unresolved.length ? [] : ((first.plan.omit ?? []) as PlanRow[]).map(row => ({
        ...row, numberReused: !!row.number && incoming.has(row.number.trim()),
    }));
    const blocked = missing.some(row => row.numberReused && !omitSceneIds.includes(row.sceneId!));
    // Never offer the discovery token for a draft with missing scenes. Only a preview
    // with the writer's exact choices can approve omissions.
    let result = first;
    if (!blocked && !first.plan.unresolved.length && (missing.length || omitSceneIds.length)) {
        result = await client.plan(path, options, undefined, changes);
        if (result.revision !== first.revision) throw new Error("Backlot changed during review. Preview again.");
    }
    const token = blocked || first.plan.unresolved.length ? undefined : result.planToken;
    result.plan = { ...result.plan, removed: missing, ...(!token ? { omit: [] } : {}) };
    return { token, result };
}

export function register(ctx: ServiceContext): void {
    const connections = new Map<number, Connection>(), pending = new Map<number, Pending>(), busy = new Set<number>(), watched = new Set<number>();
    // Per-sender opaque handles for currently running Backlot projects, so the renderer never supplies arbitrary paths.
    const runningChoices = new Map<number, Map<string, { project: string; title: string }>>();
    const view = (c: Connection, p: Pending): BacklotPlan => { const review = productionReviewOf(p.result.productionReview); return { id: p.id, title: c.title, project: c.project, revision: p.result.revision, plan: p.result.plan, addedElements: p.result.addedElements ?? 0, removedElements: p.result.removedElements ?? 0, unresolved: p.result.plan.unresolved, ...(review ? { productionReview: review } : {}), ...(c.contract?.serves.scheduleLink === 1 ? { scheduleLink: true } : {}) }; };
    // The last title each chosen project's Backlot reported, so "isn't running" can name it without reading the file.
    const titles = new Map<string, string>();
    const links = new BacklotLinks(ctx);
    const fileCache = new Map<string, CachedClosedFile>();
    const serviceCache = new Map<string, { projectId: string; epoch: string; instance: string; revision: number; state: BacklotProductionState }>();
    // A second window can relink or forget this script between preview and apply.
    const linked = (id: number, script: BacklotScript, connection: Connection) => {
        const link = links.read(id, script);
        if (link) checkProjectLocation(link.project);
        return connection.sessionId === script.sessionId && link?.projectId === connection.id && link.project === connection.project;
    };
    const watchSender = (sender: { once(event: "destroyed", listener: () => void): unknown }, id: number) => {
        if (!watched.has(id)) {
            watched.add(id);
            sender.once("destroyed", () => { links.close(id); connections.delete(id); pending.delete(id); runningChoices.delete(id); watched.delete(id); });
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
        const stamp = fileStamp(info), cached = fileCache.get(path);
        if (stamp && cached?.stamp === stamp)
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
                        if (typeof project.meta?.title === "string") titles.set(path, project.meta.title.slice(0, 200));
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
        if (stamp) fileCache.set(path, { stamp, outcome: outcome! });
        else fileCache.delete(path);
        return outcome!;
    };
    // A Backlot that serves GET /production-state is asked; an api 1 Backlot, or a closed one, has its project file read
    // when the file is in a format this Cold Open knows (INTEROP.md 5, and the owner's call for a closed Backlot).
    /**
     * One project’s flags, for both the handoff and production panel. Each poll finds the project's
     * current service from its run record, so the bearer only goes to the service that record names and a Backlot that
     * reopened on a new port is picked up. With Backlot closed, a file in a format this Cold Open knows is read.
     */
    const projectState = async (path: string, known: { projectId?: string; title?: string }): Promise<ProductionStateResult> => {
        checkProjectLocation(path);
        const running = await runningService(path);
        if (!running) {
            const outcome = await readClosedProjectState(path);
            if (outcome.kind === "state")
                return { source: "file", state: outcome.state, closed: true };
            if (outcome.kind === "newer-format") {
                const title = titles.get(path) ?? known.title;
                return { source: "none", reason: "not-running", message: `Backlot isn’t running. Open ${title ? `“${title}”` : "this project"} in Backlot to check schedule impacts.` };
            }
            return { source: "none", reason: "error", message: outcome.message };
        }
        if (running.title) titles.set(path, running.title);
        if (!servesProductionState(running.contract)) return { source: "file", state: await readProductionState(path) };
        // The service, the handoff (when there is one) and the reply must all name the same project.
        if (known.projectId !== undefined && running.contract!.projectId !== known.projectId)
            throw new Error("Backlot has a different project open than the one linked to this script. Choose the Backlot project again.");
        const projectId = running.contract!.projectId;
        if (running.epoch && running.instance) {
            const cached = serviceCache.get(path);
            if (cached && cached.projectId === projectId && cached.epoch === running.epoch && cached.instance === running.instance && cached.revision === running.revision)
                return { source: "service", state: cached.state, revision: cached.revision };
        }
        const live = await running.client.productionState({ projectId, revision: running.revision });
        if (running.epoch && running.instance) {
            if (serviceCache.size >= 20 && !serviceCache.has(path)) serviceCache.clear();
            serviceCache.set(path, { projectId, epoch: running.epoch, instance: running.instance, revision: live.revision, state: live.state });
        }
        return { source: "service", ...live };
    };
    ctx.handle("backlot:script-saved", (event, before: BacklotScript, after: BacklotScript) => links.saved(event.sender.id, before, after));
    // A complete shared schedule only needs the locally chosen destination, never a second board read.
    ctx.handle("backlot:linked", (event, script: BacklotScript) => {
        const link = links.read(event.sender.id, script);
        return link ? { linkedProjectId: link.projectId, projectTitle: link.title } : null;
    });
    ctx.handle("backlot:production-state", async (event, script: BacklotScript): Promise<ProductionStateResult> => {
        let link: ProjectLink | undefined;
        try {
            link = links.read(event.sender.id, script);
            if (!link) return { source: "none", reason: "not-chosen", message: "Choose a Backlot project to check schedule impacts." };
            const result = await projectState(link.project, link);
            if (result.source !== "none" && result.state.projectId !== link.projectId)
                throw new Error("A different Backlot project is in this location. Choose the project for this script again.");
            return { ...result, linkedProjectId: link.projectId, projectTitle: titles.get(link.project) || link.title };
        } catch (error) {
            const message = typeof (error as Error | undefined)?.message === "string" ? (error as Error).message : String(error);
            return { source: "none", reason: message === NEWER_BACKLOT ? "newer-backlot" : "error", message,
                ...(link ? { linkedProjectId: link.projectId, projectTitle: link.title } : {}) };
        }
    });
    ctx.handle("backlot:unlink", (event, script: BacklotScript) => {
        const id = event.sender.id;
        if (busy.has(id)) throw new Error("Finish the current Backlot request first.");
        if (links.read(id, script)) links.set(id, script, undefined);
        connections.delete(id);
        pending.delete(id);
    });
    const connect = async (event: IpcMainInvokeEvent, script: BacklotScript, project: string, expected?: ProjectLink) => {
        const id = event.sender.id;
        if (expected) checkProjectLocation(project);
        const c = await connectProject(project);
        if (event.sender.isDestroyed()) return null;
        if (expected && (expected.projectId !== c.id || expected.project !== c.project || !linked(id, script, { ...c, sessionId: script.sessionId })))
            throw new Error("The linked Backlot project changed. Choose the project for this script again.");
        const link = { title: c.title, project: c.project, projectId: c.id };
        if (!expected || expected.title !== c.title) links.set(id, script, link);
        connections.set(id, { ...c, sessionId: script.sessionId });
        pending.delete(id);
        titles.set(c.project, c.title);
        watchSender(event.sender, id);
        return link;
    };
    ctx.handle("backlot:current", async (event, script: BacklotScript) => {
        const id = event.sender.id;
        if (busy.has(id)) return null;
        connections.delete(id);
        pending.delete(id);
        const existing = links.read(id, script);
        if (!existing) return null;
        busy.add(id);
        try {
            return await connect(event, script, existing.project, existing);
        } catch (error) {
            const message = typeof (error as Error | undefined)?.message === "string" ? (error as Error).message : String(error);
            return { remembered: existing.project, title: existing.title, error: message };
        } finally { busy.delete(id); }
    });
    ctx.handle("backlot:running", async (event) => {
        const id = event.sender.id;
        watchSender(event.sender, id);
        const list = await runningProjects();
        if (event.sender.isDestroyed()) return [];
        const map = new Map<string, { project: string; title: string }>();
        const choices = list.map(entry => {
            const choiceId = randomUUID();
            map.set(choiceId, entry);
            return { id: choiceId, title: entry.title };
        });
        runningChoices.set(id, map);
        return choices;
    });
    ctx.handle("backlot:connect-running", async (event, choiceId: unknown, script: BacklotScript, mode?: "panel") => {
        const w = ctx.windowOf(event.sender), id = event.sender.id;
        if (!w || busy.has(id)) throw new Error("Finish the current Backlot request first.");
        if (typeof choiceId !== "string") throw new Error("Choose a Backlot project from the list again.");
        const entry = runningChoices.get(id)?.get(choiceId);
        if (!entry) throw new Error("That Backlot project list is out of date. Try again or choose the project folder directly.");
        busy.add(id);
        try {
            const answer = await dialog.showMessageBox(w, {
                type: "question",
                message: `Connect this script to “${entry.title}” in Backlot?`,
                detail: "Cold Open will check the schedule. Preview uses a temporary file on this Mac. Approving an update saves an FDX in the project folder.",
                buttons: ["Cancel", "Connect"],
                defaultId: 1,
                cancelId: 0,
            });
            if (answer.response !== 1 || event.sender.isDestroyed()) return null;
            if (mode !== "panel") return await connect(event, script, entry.project);
            const project = await realpath(entry.project).catch(() => entry.project);
            const state = await projectState(project, {});
            if (state.source === "none") throw new Error(state.message);
            if (event.sender.isDestroyed()) return null;
            const link = { project, title: titles.get(project) || entry.title, projectId: state.state.projectId };
            links.set(id, script, link);
            connections.delete(id);
            pending.delete(id);
            watchSender(event.sender, id);
            return link;
        } finally { busy.delete(id); }
    });
    ctx.handle("backlot:choose", async (event, script: BacklotScript, mode?: "panel") => {
        const w = ctx.windowOf(event.sender), id = event.sender.id;
        if (!w || busy.has(id)) throw new Error("Finish the current Backlot request first.");
        busy.add(id);
        try {
            const existing = links.read(id, script);
            const defaultPath = existing ? dirname(existing.project) : await singleProjectFolder();
            const choice = await dialog.showOpenDialog(w, {
                title: mode === "panel" ? "Choose Backlot Project Folder" : "Choose the Open Backlot Project Folder",
                message: "Select the folder Backlot created for your project, then click Select Project.",
                buttonLabel: "Select Project",
                properties: ["openFile", "openDirectory"], filters: [{ name: "Backlot project", extensions: ["json"] }], defaultPath,
            });
            if (choice.canceled || !choice.filePaths[0] || event.sender.isDestroyed()) return null;
            const chosen = choice.filePaths[0];
            const folder = await stat(chosen).then(info => info.isDirectory(), () => false);
            const path = folder ? join(chosen, "project.json") : chosen;
            if (folder && !await lstat(path).then(info => info.isFile(), () => false))
                throw new Error("Choose a Backlot project folder containing its own project.json file.");
            if (mode !== "panel") return await connect(event, script, path);

            // The panel can also link a closed project. Only a supported file or verified service grants access.
            const project = await realpath(path).catch(() => { throw new Error("Choose the folder that contains your Backlot project."); });
            const state = await projectState(project, {});
            if (state.source === "none") throw new Error(state.message);
            if (event.sender.isDestroyed()) return null;
            const link = { project, title: titles.get(project) || basename(dirname(project)), projectId: state.state.projectId };
            links.set(id, script, link);
            connections.delete(id);
            pending.delete(id);
            watchSender(event.sender, id);
            return link;
        } finally { busy.delete(id); }
    });
    ctx.handle("backlot:preview", async (event, xml: unknown, input: unknown, production: unknown, script: BacklotScript) => {
        const id = event.sender.id, chosen = connections.get(id);
        if (!chosen || busy.has(id) || !linked(id, script, chosen))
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
        const previousRemoved = new Set<string>((previous?.result.plan.removed ?? []).map((r: any) => r?.sceneId).filter((s: unknown): s is string => typeof s === "string"));
        if (options.omitSceneIds.some(scene => !previousRemoved.has(scene)))
            throw new Error("Only scenes listed as missing in the previous preview can be omitted.");
        for (const d of options.sceneDecisions) {
            const unresolved = previous?.result.plan.unresolved?.find((r: any) => r.incomingNumber === d.incomingNumber);
            const remembered = previous?.options.sceneDecisions.find(r => r.incomingNumber === d.incomingNumber && r.action === d.action && r.sceneId === d.sceneId);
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
            if (event.sender.isDestroyed() || !linked(id, script, c)) throw new Error("The project connection changed.");
            const { token, result } = await withPreviewDraft(ctx.paths.userData, xml,
                path => reviewDraft(c.client, path, options, changes));
            if (event.sender.isDestroyed() || connections.get(id) !== c || !linked(id, script, c))
                throw new Error("The project connection changed.");
            const p: Pending = { id: randomUUID(), ready: !!token, xml, options, result, snapshot: source.current, changes };
            pending.set(id, p);
            return view(c, p);
        }
        finally {
            busy.delete(id);
        }
    });
    ctx.handle("backlot:apply", async (event, planId: unknown, script: BacklotScript) => {
        const id = event.sender.id, c = connections.get(id), p = pending.get(id), w = ctx.windowOf(event.sender);
        if (!c || !p || p.spent || p.id !== planId || !w || busy.has(id) || !linked(id, script, c))
            throw new Error("Preview the changes first.");
        if (p.result.plan.unresolved.length)
            throw new Error("Match the changed scenes and preview again before updating Backlot.");
        if (!p.ready) throw new Error("Review the missing scenes and update the preview before updating Backlot.");
        busy.add(id);
        try {
            const answer = await dialog.showMessageBox(w, { type: "warning", message: `Update “${c.title}” in Backlot with this draft?`, detail: `${counted(p.result.plan.added?.length ?? 0, "new scene")}, ${counted(p.result.plan.omit?.length ?? 0, "omitted scene")}, and ${counted(p.result.addedElements ?? 0, "new breakdown element")}. ${CAST_MODE_LABELS[p.options.castMode]}. You can undo this in Backlot.\n\nA full FDX copy stays in the project folder. Anyone with folder access can read it. Later edits stay in Cold Open until you send another update. No shooting days are reordered and no call sheets are sent.`, buttons: ["Cancel", "Update Backlot"], defaultId: 0, cancelId: 0 });
            if (answer.response !== 1)
                return null;
            if (event.sender.isDestroyed() || connections.get(id) !== c || pending.get(id) !== p)
                throw new Error("The reviewed project changed.");
            const current = await c.client.check(c.project, c.id);
            if (current.revision !== p.result.revision)
                throw new Error("Backlot changed since the preview. Preview again.");
            if (event.sender.isDestroyed() || !linked(id, script, c)) throw new Error("The reviewed project changed.");
            p.spent = true;
            // Backlot binds its plan to the source path. Check every reviewed field again at the permanent path.
            const path = await stageDraft(c.project, p.xml);
            const checked = await reviewDraft(c.client, path, p.options, p.changes);
            const { planToken: _preview, ...reviewed } = p.result;
            const { planToken: _approved, ...verified } = checked.result;
            if (!checked.token || !isDeepStrictEqual(reviewed, verified))
                throw new Error("The draft or Backlot changed since the preview. Preview again.");
            if (event.sender.isDestroyed() || connections.get(id) !== c || pending.get(id) !== p || !linked(id, script, c))
                throw new Error("The reviewed project changed.");
            const result = await c.client.plan(path, p.options, checked.token, p.changes);
            pending.delete(id);
            return { revision: result.revision, project: c.title, stagedPath: path, baseline: { ...p.snapshot, sentAt: new Date().toISOString(), projectId: c.id, revision: result.revision } };
        }
        finally {
            busy.delete(id);
        }
    });
}
