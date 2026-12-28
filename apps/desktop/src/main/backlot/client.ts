import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { realpath, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { openForRead } from "../safe-fs.ts";
import type { BacklotContract, BacklotProductionState, ImportOptions, ProductionReviewRow } from "../../shared/channels/backlot.ts";
import { MAX_BACKLOT_PROJECT_BYTES } from "./limits.ts";
/** What Cold Open says to a Backlot whose contract api it does not know (INTEROP.md 1). */
export const NEWER_BACKLOT = "This version of Backlot is newer than Cold Open supports. Update Cold Open.";
const isRecord = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const versions = (value: unknown): Record<string, number> => isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([, v]) => Number.isSafeInteger(v))) : {};
/**
 * The contract on /health (sent only with the bearer). Null means api 1: no contract, or an api below 2. Api 2 is read;
 * any other api is refused with the update message.
 */
export function contractOf(health: unknown): BacklotContract | null {
    const c = isRecord(health) ? health.contract : undefined;
    if (c === undefined || c === null)
        return null;
    if (!isRecord(c) || !Number.isSafeInteger(c.api))
        throw new Error("Backlot returned an unreadable response.");
    if (c.api < 2)
        return null;
    if (c.api !== 2)
        throw new Error(NEWER_BACKLOT);
    if (typeof c.projectId !== "string" || !c.projectId || c.projectId.length > 200)
        throw new Error("Backlot returned an unreadable response.");
    return { api: 2, projectId: c.projectId, ...(Number.isSafeInteger(c.formatVersion) ? { formatVersion: c.formatVersion } : {}), accepts: { breakdownImport: versions(c.accepts?.breakdownImport) }, serves: versions(c.serves) };
}
/** Whether this Backlot serves GET /production-state version 1. */
export const servesProductionState = (contract: BacklotContract | null | undefined) => (contract?.serves.productionState ?? 0) >= 1;
/**
 * GET /production-state version 1, checked, in the shape Cold Open's review reads. With expected, the reply must be for
 * that project and at least the revision /health reported.
 */
export function readProductionStateV1(value: unknown, expected?: { projectId: string; revision: number }): { state: BacklotProductionState; revision: number } {
    const unreadable = () => new Error("Backlot sent a schedule Cold Open cannot read.");
    if (!isRecord(value) || value.contract !== "backlot.production-state/1" || typeof value.projectId !== "string" || !Number.isSafeInteger(value.revision) || !Array.isArray(value.scenes) || value.scenes.length > 10000)
        throw unreadable();
    if (expected && (value.projectId !== expected.projectId || value.revision < expected.revision))
        throw new Error("Backlot sent the schedule of another project or an older revision.");
    const seen = new Set<string>();
    // Through Array.from, so a hole in the list is refused rather than skipped. Heading ids may repeat (split parts);
    // scene ids may not, and an omitted scene is never scheduled, nor an unscheduled one on an issued day.
    const scenes = Array.from(value.scenes as unknown[], (s) => {
        if (!isRecord(s) || typeof s.sceneId !== "string" || seen.has(s.sceneId) || s.headingId !== undefined && typeof s.headingId !== "string" || typeof s.scheduled !== "boolean" || typeof s.issuedCallSheet !== "boolean"
            || s.issuedCallSheet && !s.scheduled || s.omitted === true && s.scheduled)
            throw unreadable();
        seen.add(s.sceneId);
        return { sceneId: s.sceneId, ...(s.headingId !== undefined ? { headingId: s.headingId as string } : {}), scheduled: s.scheduled, issuedCallSheet: s.issuedCallSheet };
    });
    return { state: { projectId: value.projectId, scenes }, revision: value.revision };
}
/**
 * Backlot's productionReview rows from a plan, or undefined when the plan has none or they cannot be read. Backlot lists
 * only scheduled scenes, and a row is on an issued day exactly when it names the issued scenes' numbers.
 */
export function productionReviewOf(value: unknown): ProductionReviewRow[] | undefined {
    if (!Array.isArray(value) || value.length > 10000)
        return undefined;
    const strings = (list: unknown) => Array.isArray(list) && list.length <= 10000 && Array.from(list).every(v => typeof v === "string");
    const rows: ProductionReviewRow[] = [];
    for (const r of Array.from(value as unknown[])) {
        if (!isRecord(r) || typeof r.sceneId !== "string" || typeof r.number !== "string" || typeof r.heading !== "string" || !strings(r.kinds) || r.scheduled !== true || typeof r.issuedCallSheet !== "boolean" || !strings(r.issuedNumbers) || r.issuedCallSheet !== (r.issuedNumbers.length > 0)
            // One number the dialog can show for each issued scene the plan token covers.
            || !strings(r.issuedBacklotSceneIds) || r.issuedBacklotSceneIds.length !== r.issuedNumbers.length || r.issuedNumbers.some((n: string) => !n.trim()))
            return undefined;
        const row: ProductionReviewRow = { sceneId: r.sceneId, number: r.number, heading: r.heading, kinds: [...r.kinds], scheduled: r.scheduled, issuedCallSheet: r.issuedCallSheet, issuedNumbers: [...r.issuedNumbers] };
        if (r.backlotSceneIds !== undefined) {
            if (!strings(r.backlotSceneIds)) return undefined;
            row.backlotSceneIds = [...r.backlotSceneIds];
        }
        if (r.days !== undefined) {
            if (!Array.isArray(r.days) || r.days.length > 10000 || !row.backlotSceneIds) return undefined;
            row.days = [];
            for (const d of r.days) {
                if (!isRecord(d) || !Number.isSafeInteger(d.dayNumber) || d.dayNumber < 1 || typeof d.label !== "string" ||
                    (d.dayBreakId !== undefined && typeof d.dayBreakId !== "string") ||
                    (d.firstStripId !== undefined && typeof d.firstStripId !== "string") || !["issued", "draft", "none"].includes(d.status)) return undefined;
                row.days.push({ dayNumber: d.dayNumber, label: d.label, ...(d.dayBreakId ? { dayBreakId: d.dayBreakId } : d.firstStripId ? { firstStripId: d.firstStripId } : {}), status: d.status });
            }
        }
        rows.push(row);
    }
    return rows;
}
/** Cap on any one Backlot reply. check() reads single fields through /project?path=, so this does not limit project size. */
const MAX_RESPONSE = 16000000;
const MISSING_FILE = "A Backlot file is missing. Open the project in Backlot and try again.";
export async function readBounded(path: string, max: number): Promise<string> { const opened = await openForRead(path); if (!opened)
    throw new Error(MISSING_FILE); try {
    if (opened.info.size > max)
        throw new Error("A Backlot file is too large to read.");
    return new TextDecoder().decode(await opened.read(max));
}
finally {
    await opened.close();
} }
export function runFileFor(project: string, home = homedir()): string { const hint = basename(dirname(project)).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40); return join(home, ".backlot", "run", `${hint ? hint + "-" : ""}${createHash("sha256").update(project).digest("hex")}.json`); }
export function validateConnection(value: unknown, project: string): {
    url: string;
    token: string;
    pid: number;
} { const v = value as any; if (!v || v.project !== project || typeof v.url !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(v.url) || Number(new URL(v.url).port) > 65535 || typeof v.token !== "string" || !/^[-\w]{24,200}$/.test(v.token) || !Number.isSafeInteger(v.pid) || v.pid < 1)
    throw new Error("Backlot’s connection record is invalid. Open this project in Backlot again."); return { url: v.url, token: v.token, pid: v.pid }; }
export class BacklotClient {
    private readonly url: string;
    private readonly token: string;
    private readonly pid: number | undefined;
    private readonly request: typeof fetch;
    /** The contract the last check() saw: null for an api 1 Backlot, undefined before any check. */
    private contract: BacklotContract | null | undefined;
    /** With a pid, check() also requires /health to report that pid, as Backlot's own run-file reader does. */
    constructor(connection: {
        url: string;
        token: string;
        pid?: number;
    }, request: typeof fetch = fetch) { if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(connection.url))
        throw new Error("Backlot must be running on this Mac."); this.url = connection.url; this.token = connection.token; this.pid = connection.pid; this.request = request; }
    async call(path: "/health" | "/project" | "/production-state" | `/project?path=${string}` | "/breakdown/import", body?: unknown, timeoutMs = 120000): Promise<any> {
        let response: Response;
        try {
            response = await this.request(this.url + path, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        }
        catch {
            // Backlot quit, or stopped answering, between the pick and this request.
            throw new Error("Backlot is not answering. Open this project in Backlot again.");
        }
        if (Number(response.headers.get("content-length") ?? 0) > MAX_RESPONSE)
            throw new Error("Backlot response is too large.");
        const reader = response.body?.getReader();
        if (!reader)
            throw new Error(response.ok ? "Backlot returned no response." : `Backlot refused the request (${response.status}).`);
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
            while (true) {
                let done: boolean, value: Uint8Array | undefined;
                try {
                    ({ done, value } = await reader.read());
                }
                catch {
                    // Backlot sent its headers and then went away.
                    throw new Error("Backlot stopped answering before it finished. Open this project in Backlot again.");
                }
                if (done || !value)
                    break;
                length += value.length;
                if (length > MAX_RESPONSE) {
                    await reader.cancel();
                    throw new Error("Backlot response is too large.");
                }
                chunks.push(value);
            }
        }
        finally {
            reader.releaseLock();
        }
        const bytes = new Uint8Array(length);
        let at = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, at);
            at += chunk.length;
        }
        let value: any;
        try {
            value = JSON.parse(new TextDecoder().decode(bytes));
        }
        catch {
            if (!response.ok)
                throw new Error(`Backlot refused the request (${response.status}).`);
            throw new Error("Backlot returned an unreadable response.");
        }
        if (!response.ok)
            throw new Error(typeof value?.message === "string" ? value.message.slice(0, 1000) : `Backlot refused the request (${response.status}).`);
        return value;
    }
    /**
     * The open project's title and revision, after checking the service is the one for this project and file. With a
     * contract (api 2) the project id comes from it and the format is not pinned; an api 1 Backlot is checked as before.
     */
    async check(project: string, id: string): Promise<{
        title: string;
        revision: number;
        contract: BacklotContract | null;
    }> { const health = await this.call("/health"); if (!health || typeof health !== "object")
        throw new Error("Backlot returned an unreadable response."); if (this.pid !== undefined && health.pid !== this.pid)
        throw new Error("Open this project in Backlot first."); if (health.project !== project || health.diverged || health.refused)
        throw new Error("Backlot’s project changed or is refusing writes. Review it in Backlot first."); const contract = contractOf(health); const field = (path: string) => this.call(`/project?path=${encodeURIComponent(path)}`); if (contract) {
        const title = await field("/meta/title");
        if (contract.projectId !== id || !Number.isSafeInteger(health.revision) || typeof title !== "string")
            throw new Error("Cold Open can’t connect to this version of Backlot. Update Cold Open and Backlot, then try again.");
        this.contract = contract;
        return { title, revision: health.revision, contract };
    } const p = { id: await field("/id"), formatVersion: await field("/formatVersion"), revision: await field("/revision"), title: await field("/meta/title") }; if (p.id !== id || p.formatVersion !== 14 || !Number.isSafeInteger(p.revision) || typeof p.title !== "string")
        throw new Error("Cold Open can’t connect to this version of Backlot. Update Cold Open and Backlot, then try again."); this.contract = null; return { title: p.title, revision: p.revision, contract: null }; }
    /** Which scenes are scheduled or on a day with an issued call sheet, from GET /production-state. */
    async productionState(expected: { projectId: string; revision: number }): Promise<{ state: BacklotProductionState; revision: number }> { return readProductionStateV1(await this.call("/production-state"), expected); }
    async plan(path: string, options: Omit<ImportOptions, "omitSceneIds"> & { omitSceneIds?: string[] }, token?: string, productionChanges?: unknown): Promise<any> { const value = await this.call("/breakdown/import", { fdxPath: path, ...(productionChanges ? { productionChanges } : {}), mode: "merge", plan: !token, ...(token ? { planToken: token } : {}), ...options, actor: { kind: "user", name: "Cold Open reviewed handoff" } }); if (!value?.plan || typeof value.planToken !== "string" || !Number.isSafeInteger(value.revision) || !Array.isArray(value.plan.unresolved))
        throw new Error("Backlot returned an unsupported import plan."); // A Backlot that says it accepts the change list reviews it in every plan; one that does not has ignored it.
    if (productionChanges && (this.contract?.accepts.breakdownImport?.productionChanges ?? 0) >= 1 && !Array.isArray(value.productionReview))
        throw new Error("Backlot did not check the changed scenes against its schedule. Preview again."); // A review the dialog cannot show must not stand behind an applicable plan.
    if (value.productionReview !== undefined && !productionReviewOf(value.productionReview))
        throw new Error("Backlot sent a schedule review Cold Open cannot read. Preview again."); return value; }
}
export function validateOptions(input: unknown): ImportOptions { const o = input as any; if (!o || !["add", "sync", "none"].includes(o.castMode) || typeof o.revisionLabel !== "string" || !o.revisionLabel.trim() || o.revisionLabel.length > 120 || !Array.isArray(o.omitSceneIds) || o.omitSceneIds.length > 5000 || o.omitSceneIds.some((v: unknown) => typeof v !== "string" || v.length > 200) || !Array.isArray(o.sceneDecisions) || o.sceneDecisions.length > 5000)
    throw new Error("Invalid import options."); const seen = new Set<string>(), matches = new Set<string>(); for (const d of o.sceneDecisions) {
    if (!d || typeof d.incomingNumber !== "string" || d.incomingNumber.length > 100 || seen.has(d.incomingNumber) || !["new", "match"].includes(d.action) || d.action === "match" && (typeof d.sceneId !== "string" || d.sceneId.length > 200 || matches.has(d.sceneId)))
        throw new Error("Each draft scene and existing match may be chosen only once.");
    seen.add(d.incomingNumber);
    if (d.action === "match")
        matches.add(d.sceneId);
} return { castMode: o.castMode, revisionLabel: o.revisionLabel.trim(), omitSceneIds: [...new Set(o.omitSceneIds)] as string[], sceneDecisions: o.sceneDecisions.map((d: any) => ({ incomingNumber: d.incomingNumber, action: d.action, ...(d.action === "match" ? { sceneId: d.sceneId } : {}) })) }; }
function assertDraft(xml: string): void {
    if (typeof xml !== "string" || Buffer.byteLength(xml) > 8000000 || !/<FinalDraft[\s>]/.test(xml) || /<!DOCTYPE|<!ENTITY/i.test(xml))
        throw new Error("This script couldn’t be prepared for Backlot.");
}

/** Let Backlot inspect the draft without putting a copy into a shared project. */
export async function withPreviewDraft<T>(userData: string, xml: string, read: (path: string) => Promise<T>): Promise<T> {
    assertDraft(xml);
    const folder = await mkdtemp(join(userData, "Backlot-preview-"));
    try {
        const path = join(folder, "preview.fdx");
        await writeFile(path, xml, { flag: "wx", mode: 0o600 });
        return await read(path);
    } finally {
        await rm(folder, { recursive: true, force: true });
    }
}

/** Immutable source copies stay beside the project so Backlot sourcePath remains portable. Never pruned silently. */
export async function stageDraft(project: string, xml: string): Promise<string> {
    assertDraft(xml);
    // Existing handoff copies live in this folder, so it keeps the old app name.
    const root = await realpath(dirname(project)), folder = join(root, ".inklot-drafts");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (await realpath(folder) !== folder)
        throw new Error("The draft handoff folder must not be a link.");
    const hash = createHash("sha256").update(xml).digest("hex"), path = join(folder, `${hash}.fdx`);
    try {
        const existing = await readBounded(path, 8000000);
        if (createHash("sha256").update(existing).digest("hex") !== hash)
            throw new Error("The captured draft was changed on disk.");
        return path;
    }
    catch (e) {
        if (!(e instanceof Error && e.message === MISSING_FILE))
            throw e;
    }
    let total = 0;
    for (const name of await readdir(folder)) {
        if (!/^[a-f0-9]{64}\.fdx$/.test(name))
            continue;
        total += (await stat(join(folder, name))).size;
        if (total > 512000000)
            throw new Error("Stored handoff drafts exceed 512 MB. Archive older source copies after checking Backlot references.");
    }
    await writeFile(path, xml, { flag: "wx", mode: 0o600 });
    return path;
}
const OPEN_BACKLOT_FIRST = "Open this project in Backlot first, then try again.";
class RunFileMissingError extends Error {
    constructor() { super(OPEN_BACKLOT_FIRST); }
}
/** A project's run record, checked, with its process alive. */
export async function runRecord(project: string): Promise<ReturnType<typeof validateConnection>> {
    let raw: string;
    try {
        raw = await readBounded(runFileFor(project), 10000);
    }
    catch (error) {
        if (error instanceof Error && error.message === MISSING_FILE)
            throw new RunFileMissingError();
        throw error;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new Error("Backlot’s connection record is invalid. Open this project in Backlot again.");
    }
    const connection = validateConnection(parsed, project);
    // The run file is in this user's home and Backlot runs as this user, so EPERM is a stale record too.
    try {
        process.kill(connection.pid, 0);
    }
    catch {
        throw new Error(OPEN_BACKLOT_FIRST);
    }
    return connection;
}
/** Verified live Backlot projects currently running on this Mac, for listing by name before explicit confirmation. */
export async function runningProjects(home = homedir(), titleTimeoutMs = 1000): Promise<{ project: string; title: string }[]> {
    const dir = join(home, ".backlot", "run");
    const files = (await readdir(dir).catch(() => [])).filter(name => name.endsWith(".json"));
    if (!files.length) return [];
    const seen = new Set<string>();
    const live: { project: string; connection: ReturnType<typeof validateConnection> }[] = [];
    for (const name of files.slice(0, 100)) {
        try {
            const path = join(dir, name);
            const record = JSON.parse(await readBounded(path, 10000));
            if (typeof record?.project !== "string" || !isAbsolute(record.project) || runFileFor(record.project, home) !== path) continue;
            const connection = validateConnection(record, record.project);
            process.kill(connection.pid, 0);
            const project = await realpath(record.project).catch(() => record.project);
            if (seen.has(project)) continue;
            seen.add(project);
            live.push({ project, connection });
        } catch {
            // Skip missing, stale, or unreadable run records.
        }
    }
    return Promise.all(live.map(async ({ project, connection }) => {
        let title = basename(dirname(project)) || "Backlot project";
        try {
            const client = new BacklotClient(connection);
            const liveTitle = await client.call("/project?path=%2Fmeta%2Ftitle", undefined, titleTimeoutMs);
            if (typeof liveTitle === "string" && liveTitle.trim()) title = liveTitle.trim().slice(0, 200);
        } catch {
            // Fall back to the project folder name if the title endpoint is slow or unreachable.
        }
        return { project, title };
    }));
}
/** A picker hint only. A run record never grants access to a project or selects it for a script. */
export async function singleProjectFolder(home = homedir()): Promise<string | undefined> {
    const dir = join(home, ".backlot", "run");
    const files = (await readdir(dir).catch(() => [])).filter(name => name.endsWith(".json"));
    if (!files.length) return;
    let found: string | undefined;
    for (const name of files.slice(0, 100)) {
        try {
            const path = join(dir, name);
            const record = JSON.parse(await readBounded(path, 10000));
            if (typeof record?.project !== "string" || !isAbsolute(record.project) || runFileFor(record.project, home) !== path) continue;
            const { pid } = validateConnection(record, record.project);
            process.kill(pid, 0);
            const folder = dirname(record.project);
            if (found && found !== folder) return;
            found = folder;
        } catch {
            // Missing, stale and unreadable records leave the system picker at its usual location.
        }
    }
    return found;
}
async function parseProjectJson(project: string): Promise<Record<string, any>> {
    const text = await readBounded(project, MAX_BACKLOT_PROJECT_BYTES);
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    }
    catch (error) {
        if (error instanceof SyntaxError)
            throw new Error("That file is not valid JSON. Choose a Backlot project.json file.");
        throw error;
    }
    if (!isRecord(raw))
        throw new Error("Choose a current Backlot project.json file.");
    return raw;
}
/** Confirm a chosen file is a Backlot project (format 14 or newer) before telling the writer to open Backlot. */
async function verifyBacklotProject(project: string): Promise<void> {
    const raw = await parseProjectJson(project);
    if (typeof raw.id !== "string" || !raw.id || !Number.isSafeInteger(raw.formatVersion) || raw.formatVersion < 14)
        throw new Error("Choose a current Backlot project.json file.");
}
/** The project id and format from project.json, for an api 1 Backlot only. */
async function legacyProjectId(project: string): Promise<string> {
    const raw = await parseProjectJson(project);
    if (raw.formatVersion !== 14 || typeof raw.id !== "string" || !raw.id)
        throw new Error("Choose a current Backlot project.json file.");
    return raw.id;
}
export async function connectProject(path: string): Promise<{
    client: BacklotClient;
    project: string;
    id: string;
    title: string;
    contract: BacklotContract | null;
}> {
    let project: string;
    try {
        project = await realpath(path);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT")
            throw new Error("That Backlot project file can’t be found. Choose it again if it was moved.");
        throw error;
    }
    let connection: ReturnType<typeof validateConnection>;
    try {
        connection = await runRecord(project);
    }
    catch (error) {
        // Without a run file a file that is not a project still gets the message that says so; valid Backlot
        // projects (current or newer format) get the "open in Backlot first" message.
        if (error instanceof RunFileMissingError || !(error instanceof Error && error.message === OPEN_BACKLOT_FIRST))
            await verifyBacklotProject(project);
        throw error;
    }
    // A Backlot with a contract names its project; only an api 1 Backlot needs project.json read.
    // The first /health must be this project's service before its contract counts (check() repeats this).
    const client = new BacklotClient(connection), health = await client.call("/health");
    if (!isRecord(health) || health.pid !== connection.pid)
        throw new Error(OPEN_BACKLOT_FIRST);
    if (health.project !== project || health.diverged || health.refused)
        throw new Error("Backlot’s project changed or is refusing writes. Review it in Backlot first.");
    const contract = contractOf(health);
    const id = contract ? contract.projectId : await legacyProjectId(project), info = await client.check(project, id);
    return { client, project, id, title: info.title, contract: info.contract };
}
/**
 * The running Backlot service for a project, found as a handoff finds it (run file, live pid, /health naming this
 * project and pid) without reading the project file. Null only when there is no run record or its process is gone; a
 * live process whose /health fails or does not match throws "not answering", since Backlot has not closed.
 */
export async function runningService(path: string): Promise<{
    client: BacklotClient;
    contract: BacklotContract | null;
    title: string | null;
    revision: number;
    epoch?: string;
    instance?: string;
} | null> {
    let project: string, connection: ReturnType<typeof validateConnection>;
    try {
        project = await realpath(path);
        connection = await runRecord(project);
    }
    catch {
        return null;
    }
    const client = new BacklotClient(connection), health = await client.call("/health");
    if (!isRecord(health) || health.pid !== connection.pid || health.project !== project)
        throw new Error("Backlot is not answering. Open this project in Backlot again.");
    const contract = contractOf(health);
    // The schedule must be at least as new as this revision, so a contract Backlot has to report one.
    if (contract && !Number.isSafeInteger(health.revision))
        throw new Error("Backlot returned an unreadable response.");
    return {
        client,
        contract,
        title: typeof health.title === "string" ? health.title.slice(0, 200) : null,
        revision: Number.isSafeInteger(health.revision) ? health.revision : 0,
        ...(typeof health.epoch === "string" && health.epoch ? { epoch: health.epoch } : {}),
        ...(typeof health.instance === "string" && health.instance ? { instance: health.instance } : {}),
    };
}
