import type { ProductionChange } from "@screenplay/engine";

/** Local identity only. No project path or permission is carried in a screenplay. */
export interface BacklotScript {
    sessionId: string;
    path: string | null;
    historyId: string | null;
    fileHash: string | null;
}

export interface SceneDecision {
    incomingNumber: string;
    action: "match" | "new";
    sceneId?: string;
}
export interface ImportOptions {
    castMode: "add" | "sync" | "none";
    revisionLabel: string;
    omitSceneIds: string[];
    sceneDecisions: SceneDecision[];
}
export interface PlanRow {
    sceneId?: string;
    numberReused?: boolean;
    number?: string;
    heading?: string;
    previousNumber?: string;
    previousHeading?: string;
    reason?: string;
    [key: string]: unknown;
}
export interface UnresolvedScene {
    incomingNumber: string;
    heading: string;
    reason: string;
    candidates: {
        sceneId: string;
        number: string;
        heading: string;
    }[];
}
export interface BacklotPlan {
    id: string;
    title: string;
    project: string;
    stagedPath: string;
    revision: number;
    plan: Record<string, PlanRow[] | UnresolvedScene[] | unknown>;
    addedElements: number;
    removedElements: number;
    unresolved: UnresolvedScene[];
    /** Backlot's own check of the changed scenes against its board, when this Backlot makes one. */
    productionReview?: ProductionReviewRow[];
    scheduleLink?: boolean;
}

/** A changed scene that Backlot found scheduled or on a day with an issued call sheet (INTEROP.md 4.3). */
export interface ProductionReviewRow {
    sceneId: string;
    number: string;
    heading: string;
    kinds: string[];
    scheduled: boolean;
    issuedCallSheet: boolean;
    /** The numbers of the matched scenes on a day with an issued call sheet; a split part goes by its own number. */
    issuedNumbers: string[];
    /** Only present on a service that can identify shoot days for a changed scene. */
    days?: { dayNumber: number; label: string; dayBreakId?: string; firstStripId?: string; status: "issued" | "draft" | "none" }[];
    backlotSceneIds?: string[];
}

/** What a Backlot says it accepts and serves, from /health with the bearer (INTEROP.md 1). Only api 2 is read. */
export interface BacklotContract {
    api: 2;
    projectId: string;
    formatVersion?: number;
    accepts: { breakdownImport?: { planToken?: number; productionChanges?: number } };
    serves: { productionState?: number; projectPath?: number; scheduleLink?: number };
}

/** GET /production-state version 1, as Backlot sends it. */
export interface BacklotProductionStateV1 {
    contract: "backlot.production-state/1";
    projectId: string;
    revision: number;
    computedAt?: string;
    scenes: { sceneId: string; headingId?: string; number?: string; omitted?: boolean; scheduled: boolean; issuedCallSheet: boolean }[];
}

export interface BacklotProductionState {
    projectId: string;
    scenes: { sceneId: string; headingId?: string; scheduled: boolean; issuedCallSheet: boolean }[];
}

/** The backlot:production-state reply: where the flags came from, or why there are none. */
export type ProductionStateResult = { projectTitle?: string; linkedProjectId?: string } & (
    | { source: "service"; state: BacklotProductionState; revision: number }
    | { source: "file"; state: BacklotProductionState; /** Backlot is closed; the file was read in a format this Cold Open knows. */ closed?: true }
    | { source: "none"; reason: "not-chosen" | "not-running" | "newer-backlot" | "error"; message: string });

export function reviewForChange(state: BacklotProductionState | null, change: ProductionChange, sceneDecisions: SceneDecision[] = []): NonNullable<ProductionChange["review"]> {
    const headings = [change.before?.headingId, change.after?.headingId].filter((id): id is string => !!id);
    const incomingNumber = change.after?.number || (change.position === null ? undefined : String(change.position));
    const match = change.after && sceneDecisions.find(d => d.incomingNumber === incomingNumber && d.action === "match");
    const linked = state?.scenes.filter(s => s.sceneId === change.sceneId || s.sceneId === match?.sceneId || !!s.headingId && headings.includes(s.headingId)) ?? [];
    const scheduled = linked.some(s => s.scheduled), issuedCallSheet = linked.some(s => s.issuedCallSheet);
    return { scheduled, issuedCallSheet, needsBacklotReview: scheduled || issuedCallSheet };
}
