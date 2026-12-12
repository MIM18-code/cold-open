import type { ServiceContext } from "../context.ts";
import { productionPathKey } from "../production/baseline-store.ts";
import type { BacklotScript } from "../../shared/channels/backlot.ts";

export interface ProjectLink {
    project: string;
    projectId: string;
    title: string;
}
interface SavedLink extends ProjectLink {
    historyId: string | null;
    fileHash: string | null;
}

/**
 * Only a native picker supplies a project. The script supplies neither a project path nor a grant.
 * A copied master can have the same history ID, so a saved link needs that script's local path too.
 * Exchange files (and older masters) have no persistent ID. Bind those to their last saved bytes.
 */
export class BacklotLinks {
    private readonly ctx: Pick<ServiceContext, "settings" | "isAllowedPath">;
    private readonly untitled = new Map<number, { sessionId: string; link: ProjectLink }>();
    constructor(ctx: Pick<ServiceContext, "settings" | "isAllowedPath">) { this.ctx = ctx; }

    private key(script: BacklotScript): string | null {
        if (!script || typeof script.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(script.sessionId)
            || script.historyId !== null && (typeof script.historyId !== "string" || !/^[A-Za-z0-9_-]{12,80}$/.test(script.historyId))
            || script.fileHash !== null && (typeof script.fileHash !== "string" || !/^[a-f0-9]{64}$/.test(script.fileHash)))
            throw new Error("Open this script again before linking it to Backlot.");
        if (script.path === null) return null;
        const key = productionPathKey(script.path);
        if (!this.ctx.isAllowedPath(script.path)) throw new Error("Open this script before linking it to Backlot.");
        return "grants.backlotScript." + key;
    }

    read(senderId: number, script: BacklotScript): ProjectLink | undefined {
        const key = this.key(script);
        if (key === null) {
            const local = this.untitled.get(senderId);
            return local?.sessionId === script.sessionId ? local.link : undefined;
        }
        const saved = this.ctx.settings.get<SavedLink>(key);
        if (!saved || !(saved.historyId ? saved.historyId === script.historyId : saved.fileHash && saved.fileHash === script.fileHash)) return;
        return { project: saved.project, projectId: saved.projectId, title: saved.title };
    }

    set(senderId: number, script: BacklotScript, link: ProjectLink | undefined): void {
        const key = this.key(script);
        if (key === null) {
            if (link) this.untitled.set(senderId, { sessionId: script.sessionId, link });
            else if (this.untitled.get(senderId)?.sessionId === script.sessionId) this.untitled.delete(senderId);
            return;
        }
        this.ctx.settings.set(key, link && { ...link, historyId: script.historyId, fileHash: script.fileHash });
    }

    saved(senderId: number, before: BacklotScript, after: BacklotScript): void {
        if (after?.path == null || !before || before.sessionId !== after.sessionId) throw new Error("The open script changed.");
        // A history ID may have been created by another feature before this save. Promote an older
        // fingerprint-based link once, then avoid touching settings on subsequent native autosaves.
        const link = this.read(senderId, before);
        if (!link) {
            if (before.path !== after.path && this.read(senderId, after)) this.set(senderId, after, undefined);
            return;
        }
        if (before.path === after.path && after.historyId && this.ctx.settings.get<SavedLink>(this.key(after)!)?.historyId === after.historyId) return;
        this.set(senderId, after, link);
        if (before.path === null) this.untitled.delete(senderId);
    }

    close(senderId: number): void { this.untitled.delete(senderId); }
}
