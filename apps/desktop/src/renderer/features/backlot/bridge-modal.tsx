import { planGroups, productionReviewGroup } from "./plan-text.ts";
import { assertUniqueSceneNumbers, changedSceneLines, currentRevisionSet, productionSnapshot, revisionLabel, revisionState, type BacklotBaseline, type ProductionSnapshot, withCastNames, writeBacklotFdx } from "@screenplay/engine";
import { backlotScript } from "./link.ts";
import { acceptProductionBaseline, backlotPagination, sessionBaseline } from "./baseline.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { CHANNELS } from "../../../shared/api.ts";
import { desktop } from "../../core/platform.ts";
import { counted, type BacklotPlan, type ImportOptions, type PlanRow } from "../../../shared/channels/backlot.ts";
import type { DocumentSession } from "../../core/session.ts";
import "./production.css";

const BACKLOT_PAGE = "https://mindinmotionsoftware.com/guides/backlot/index.html";

interface ConnectedProject {
    title: string;
    project: string;
    projectId: string;
}

interface RememberedProject {
    remembered: string;
    title?: string;
    error: string;
}

interface RunningProjectChoice {
    id: string;
    title: string;
}

type CurrentProjectReply = ConnectedProject | RememberedProject | null;

// Backlot requires a label for every import; start from the current revision's name, or the date.
const defaultLabel = (session: DocumentSession) => {
    const set = currentRevisionSet(revisionState(session.doc));
    return set ? revisionLabel(set) : `Cold Open draft ${new Date().toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "2-digit" })}`;
};

export function Bridge({ close }: ModalProps) {
    const [session] = useState(app.session);
    const version = useSyncExternalStore(onChange => session.onChange(onChange), () => session.version);
    const [connection, setConnection] = useState<ConnectedProject | null>(null);
    const [remembered, setRemembered] = useState<RememberedProject | null>(null);
    const [runningProjects, setRunningProjects] = useState<RunningProjectChoice[]>([]);
    const [plan, setPlan] = useState<BacklotPlan | null>(null);
    const [captured, setCaptured] = useState<{
        lines: Map<string, string>;
        time: string;
        xml: string;
        version: number;
        current: ProductionSnapshot;
        baseline: BacklotBaseline | null;
    } | null>(null);
    const [options, setOptions] = useState<ImportOptions>({
        castMode: "add",
        revisionLabel: defaultLabel(session),
        omitSceneIds: [],
        sceneDecisions: [],
    });
    const [dirty, setDirty] = useState(false);
    // Busy from the start: a button that could be pressed for one frame would take the keyboard, and keep it.
    const [busy, setBusy] = useState(true);
    const [looked, setLooked] = useState(false);
    const [error, setError] = useState("");
    const [done, setDone] = useState<{ message: string; link: boolean; days: Map<string, string> } | null>(null);
    const [kept, setKept] = useState<string[]>([]);

    const applyCurrent = (reply: CurrentProjectReply) => {
        if (!reply) return;
        if ("projectId" in reply) {
            setConnection(reply);
            setRemembered(null);
            setError("");
        } else {
            setConnection(null);
            setRemembered(reply);
        }
    };

    const refreshRunning = async () => {
        const list = await desktop.invoke<RunningProjectChoice[]>("backlot:running").catch(() => []);
        setRunningProjects(Array.isArray(list) ? list : []);
    };

    useEffect(() => {
        let active = true;
        void desktop.invoke<CurrentProjectReply>("backlot:current", backlotScript(session))
            .then(async reply => {
                if (!active) return;
                applyCurrent(reply);
                if (!reply || !("projectId" in reply)) {
                    const list = await desktop.invoke<RunningProjectChoice[]>("backlot:running").catch(() => []);
                    if (active) setRunningProjects(Array.isArray(list) ? list : []);
                }
            })
            .catch(e => { if (active) setError(errorMessage(e)); })
            .finally(() => { if (active) { setBusy(false); setLooked(true); } });
        return () => { active = false; };
    }, []);

    // The dialog opens while it looks for projects, when no button can take the focus. The main one gets it as soon as
    // it can be pressed, unless the writer has gone somewhere in the dialog by then.
    const root = useRef<HTMLDivElement>(null), moved = useRef(false);
    useEffect(() => {
        const dialog = root.current?.closest(".modal");
        if (!dialog) return;
        const note = (event: Event) => {
            if (event.type === "pointerdown" || (event as KeyboardEvent).key === "Tab" || root.current?.contains(event.target as Node)) moved.current = true;
        };
        // The shell answers Tab on the window and can stop it there.
        window.addEventListener("keydown", note, true);
        dialog.addEventListener("pointerdown", note, true);
        return () => {
            window.removeEventListener("keydown", note, true);
            dialog.removeEventListener("pointerdown", note, true);
        };
    }, []);
    useEffect(() => {
        if (looked && !moved.current) root.current?.querySelector<HTMLElement>(".button.primary:not(:disabled)")?.focus();
    }, [looked]);

    const run = (fn: () => Promise<void>) => {
        if (busy) return;
        setBusy(true);
        setError("");
        void fn().catch(e => setError(errorMessage(e))).finally(() => setBusy(false));
    };

    const change = (next: ImportOptions) => {
        setOptions(next);
        setDirty(true);
    };

    const resetForConnection = (c: ConnectedProject) => {
        setConnection(c);
        setRemembered(null);
        setPlan(null);
        setCaptured(null);
        setDirty(false);
        setDone(null);
        setKept([]);
        setOptions(previous => ({
            castMode: previous.castMode || "add",
            revisionLabel: previous.revisionLabel.trim() ? previous.revisionLabel : defaultLabel(session),
            omitSceneIds: [],
            sceneDecisions: [],
        }));
    };

    const chooseProject = async () => {
        const c = await desktop.invoke<ConnectedProject | null>("backlot:choose", backlotScript(session));
        if (c) resetForConnection(c);
    };

    const connectRunning = async (choiceId: string) => {
        const c = await desktop.invoke<ConnectedProject | null>("backlot:connect-running", choiceId, backlotScript(session));
        if (c) resetForConnection(c);
    };

    const reconnect = async () => {
        const [reply] = await Promise.all([
            desktop.invoke<CurrentProjectReply>("backlot:current", backlotScript(session)),
            refreshRunning(),
        ]);
        applyCurrent(reply);
    };

    const preview = async (fresh = false) => {
        if (app.session !== session)
            throw new Error("The open document changed. Reopen Review Draft in Backlot.");
        app.flushPending();
        let source = fresh ? null : captured;
        const activeOptions: ImportOptions = fresh ? {
            castMode: options.castMode,
            revisionLabel: options.revisionLabel,
            omitSceneIds: [],
            sceneDecisions: [],
        } : options;
        if (!source) {
            resolveSceneNumbersForDelivery(session);
            const script = session.script(), named = withCastNames(script, session.doc);
            assertUniqueSceneNumbers(script);
            const pagination = backlotPagination(session, script);
            const current = productionSnapshot(named, pagination);
            const baseline = sessionBaseline(session, connection?.projectId);
            source = {
                lines: changedSceneLines(script, baseline, current),
                time: new Date().toLocaleTimeString(),
                xml: writeBacklotFdx(named, pagination),
                version: session.version,
                current, baseline,
            };
        }
        const result = await desktop.invoke<BacklotPlan>("backlot:preview", source.xml, activeOptions, { baseline: source.baseline, current: source.current }, backlotScript(session));
        if (fresh) {
            setOptions(activeOptions);
            setKept([]);
        }
        setCaptured(source);
        setPlan(result);
        setDirty(false);
        setDone(null);
    };

    const apply = async () => {
        if (!plan) return;
        if (app.session !== session || session.readOnly)
            throw new Error("Reopen Review Draft in Backlot in an editable document.");
        // A refused apply used up the plan; the writer previews again rather than retrying it.
        const result = await desktop.invoke<{
            revision: number;
            project: string;
            baseline: BacklotBaseline;
        } | null>("backlot:apply", plan.id, backlotScript(session)).catch(e => {
            setPlan(null);
            throw e;
        });
        if (result) {
            try {
                await acceptProductionBaseline(session, result.baseline).catch(e => {
                    throw new Error(`Backlot applied the update, but Cold Open couldn't save the record of what was sent: ${errorMessage(e)}`);
                });
                const days = new Map<string, string>();
                for (const row of plan.productionReview ?? []) {
                    for (const day of row.days ?? []) {
                        const item = day.dayBreakId ?? day.firstStripId;
                        if (item) days.set(item, day.label);
                    }
                }
                setDone({ message: `Applied to ${result.project}, revision ${result.revision}. You can undo this in Backlot.`, link: !!plan.scheduleLink, days });
            } finally {
                setPlan(null);
                setCaptured(null);
                setDirty(false);
                setKept([]);
                setOptions(previous => ({ ...previous, omitSceneIds: [], sceneDecisions: [] }));
            }
        }
    };

    // Nothing on this Mac points to a project: the writer may not have Backlot at all.
    const unlinked = looked && !done && !connection && !remembered && !runningProjects.length;
    const canPreview = !busy && !!connection && !!options.revisionLabel.trim();
    const unresolvedCount = plan?.unresolved.length ?? 0;
    const scheduled = new Set(plan?.productionReview?.flatMap(row => [row.sceneId, ...row.backlotSceneIds ?? []]));
    const uncertain = !plan?.productionReview || plan.productionReview.some(row => !row.backlotSceneIds?.length);
    const missing = ((plan?.plan.removed ?? []) as PlanRow[]).filter((r): r is PlanRow & { sceneId: string } => !!r.sceneId)
        .sort((a,b) => Number(scheduled.has(b.sceneId)) - Number(scheduled.has(a.sceneId)));
    const undecided = new Set(missing.filter(row => !options.omitSceneIds.includes(row.sceneId) &&
        (row.numberReused || ((uncertain || scheduled.has(row.sceneId)) && !kept.includes(row.sceneId)))).map(row => row.sceneId));
    const needsRePreview = dirty || unresolvedCount > 0;
    const showSchedule = async (day?: string) => {
        if (connection) await desktop.invoke("backlot:show-schedule", connection.projectId, day);
    };
    const copyInvite = app.commands?.find(command => command.id === "collab.copyBacklotInvite");
    const watch = () => {
        close();
        app.setFocusMode(false);
        app.togglePanel("collab", true);
    };

    return <div className="backlot-handoff" ref={root}>
        {!plan && !done && <div className="backlot-intro">
            {unlinked ? <p>Backlot is a separate app for scheduling and production. <button type="button" className="link-button" onClick={() => void desktop.invoke(CHANNELS.openExternal, BACKLOT_PAGE)}>About Backlot</button></p>
            : <div><strong>Send a draft update to Backlot</strong>
                <p>Review the scenes and shooting days this draft affects. Later edits stay in Cold Open until you send another update.</p>
            </div>}
            <details>
                <summary>Follow edits live</summary>
                <p>Copy the script invite for Backlot from Co-writing and paste it in Backlot under Breakdown &gt; Script &gt; Watch for changes. Production can review the script and cast without seeing your storyboard or Brainstorm notes.</p>
                {copyInvite?.enabled?.(app)
                    ? <button className="button" disabled={busy} onClick={() => void app.runCommand(copyInvite.id)}>Copy script invite for Backlot</button>
                    : <button className="button" disabled={busy} onClick={watch}>Open Co-writing</button>}
            </details>
        </div>}
        <div className="backlot-actions">
            {connection && <strong title={connection.project}>{connection.title}</strong>}
            {!done && !connection && runningProjects.map(project => (
                <button key={project.id} className="button primary" disabled={busy} onClick={() => run(() => connectRunning(project.id))}>Connect to “{project.title}”</button>
            ))}
            {!done && <button className={unlinked ? "button primary" : "button"} disabled={busy} onClick={() => run(chooseProject)}>{connection ? "Change project…" : runningProjects.length ? "Choose another folder…" : "Choose Backlot project…"}</button>}
            {unlinked && <button className="button" disabled={busy} onClick={() => run(refreshRunning)}>Check again</button>}
            {remembered && !connection && <button className={runningProjects.length ? "button" : "button primary"} disabled={busy} onClick={() => run(reconnect)}>Reconnect</button>}
        </div>
        {unlinked && <p role="status">Open your project in Backlot first, then click Check again, or choose its folder.</p>}
        {remembered && !connection && <p role="status" title={remembered.remembered}><strong>{remembered.title ?? "Last Backlot project"}</strong><br />{remembered.error}</p>}
        {connection && !done && <div className="backlot-options">
        <label className="field">
            <span>Cast updates</span>
            <select value={options.castMode} disabled={busy} onChange={e => change({ ...options, castMode: e.target.value as ImportOptions["castMode"] })}>
                <option value="add">Add names and keep existing cast</option>
                <option value="none">Leave cast unchanged</option>
                <option value="sync">Add and remove cast to match the draft</option>
            </select>
        </label>
        <label className="field">
            <span>Revision label</span>
            <input maxLength={120} disabled={busy} value={options.revisionLabel} onChange={e => change({ ...options, revisionLabel: e.target.value })} />
        </label>
        </div>}
        {!plan && !done && connection && <p>Preview uses a temporary file on this Mac. Approving the update saves a full FDX copy in the Backlot project folder. Anyone with access to that folder can read it.</p>}
        {plan && <section>
            <h3>Preview from {captured?.time} · Backlot revision {plan.revision}</h3>
            {captured && version !== captured.version && <div role="status" className="backlot-actions">
                <span>You edited the script since this preview.</span>
                <button className="button" disabled={busy} onClick={() => run(() => preview(true))}>Update preview</button>
            </div>}
            <p>{counted((plan.plan.added as PlanRow[] | undefined)?.length ?? 0, "new scene")} · {missing.length} missing · {counted(plan.addedElements, "new breakdown element")}. Backlot keeps manual breakdown work.</p>
            {plan.productionReview ? (() => {
                const review = productionReviewGroup(plan.productionReview);
                return review.rows.length
                    ? <div className="backlot-impact"><strong>Check these shooting days</strong><ul>{review.rows.map((row, i) => {
                        const line = captured?.lines.get(plan.productionReview![i]!.sceneId);
                        return <li key={i}>{row}{line && <blockquote>{line}</blockquote>}</li>;
                    })}</ul></div>
                    : <p>{review.title}</p>;
            })() : <p role="status">Schedule check unavailable. Review shooting days in Backlot before updating Backlot.</p>}
            {unresolvedCount > 0 && <p role="status">Match each scene below to an existing Backlot scene or mark it as a new scene, then click Update preview before updating Backlot.</p>}
            {plan.unresolved.map(row => <label className="field" key={row.incomingNumber}>
                <span>{row.incomingNumber} · {row.heading} ({row.reason})</span>
                <select aria-label={`Match draft scene ${row.incomingNumber}`} disabled={busy} value={(() => {
                    const d = options.sceneDecisions.find(d => d.incomingNumber === row.incomingNumber);
                    return d ? d.action === "new" ? "new" : `match:${d.sceneId}` : "";
                })()} onChange={e => change({
                    ...options,
                    sceneDecisions: [
                        ...options.sceneDecisions.filter(d => d.incomingNumber !== row.incomingNumber),
                        ...(e.target.value ? [{
                            incomingNumber: row.incomingNumber,
                            action: e.target.value === "new" ? "new" as const : "match" as const,
                            ...(e.target.value.startsWith("match:") ? { sceneId: e.target.value.slice(6) } : {}),
                        }] : []),
                    ],
                })}>
                    <option value="">Choose a scene</option>
                    {row.candidates.map(c => <option key={c.sceneId} value={`match:${c.sceneId}`}>{c.number} · {c.heading}</option>)}
                    <option value="new">Create a new scene</option>
                </select>
            </label>)}
            {missing.length > 0 && <p>Keep a scene active to leave it on the schedule. Mark it omitted to leave it out of the shoot. You can undo the import in Backlot.</p>}
            {missing.map(({sceneId, number, heading, numberReused}) => {
                const omitted = options.omitSceneIds.includes(sceneId);
                const needsChoice = undecided.has(sceneId);
                return <label className="field" key={sceneId}>
                    <span>Missing scene {number} · {heading}</span>
                    <select value={omitted ? "omit" : needsChoice ? "" : "keep"} disabled={busy} onChange={e => {
                        const omit = e.target.value === "omit";
                        setKept(previous => omit ? previous.filter(id => id !== sceneId) : [...previous, sceneId]);
                        if (omit !== omitted) change({ ...options, omitSceneIds: omit ? [...options.omitSceneIds, sceneId] : options.omitSceneIds.filter(id => id !== sceneId) });
                    }}>
                        {needsChoice && <option value="" disabled>{scheduled.has(sceneId) ? "Scheduled · choose what to do" : "Choose what to do"}</option>}
                        {!numberReused && <option value="keep">Keep active</option>}
                        <option value="omit">Mark omitted</option>
                    </select>
                    {numberReused && <span>Another scene uses this number. Mark this one omitted or close and renumber the draft.</span>}
                </label>;
            })}
            {undecided.size > 0 && <p role="status">Choose what to do with each missing scene above.</p>}
            {planGroups(plan.plan, options.castMode).filter(group => group.key !== "removed").map(group => <details key={group.key}><summary>{group.title}{!group.counted && ` · ${group.rows.length}`}</summary><ul>{group.rows.map((row, i) => <li key={i}>{row}</li>)}</ul></details>)}
            {dirty && <p role="status">Choices changed. Click Update preview before updating Backlot.</p>}
            {!dirty && unresolvedCount > 0 && <p role="status">Match {unresolvedCount === 1 ? "the scene above" : `all ${unresolvedCount} scenes above`} and update the preview before updating Backlot.</p>}
        </section>}
        {done && <div className="backlot-finished">
            <p role="status">{done.message}</p>
            {done.link && <div className="backlot-actions">
                {done.days.size ? Array.from(done.days, ([id, label]) =>
                    <button key={id} className="button" disabled={busy} onClick={() => run(() => showSchedule(id))}>Open {label} in Backlot</button>)
                    : <button className="button" disabled={busy} onClick={() => run(() => showSchedule())}>Open shooting schedule in Backlot</button>}
            </div>}
        </div>}
        {error && <p role="alert">{error}</p>}
        {(connection || done) && <p className="backlot-footnote">No shooting days are reordered. No call sheets are sent. Backlot may update automatic synopses.</p>}
        <div className="modal-actions">
            <button className="button" disabled={busy} onClick={close}>Close</button>
            {connection && !done && (!plan || needsRePreview) && <button className="button primary" disabled={!canPreview || !!undecided.size} onClick={() => run(() => preview(false))}>
                {busy ? "Working…" : captured ? "Update preview" : "Preview changes"}
            </button>}
            {plan && <button className={needsRePreview ? "button" : "button primary"} disabled={busy || needsRePreview || !!undecided.size} onClick={() => run(apply)}>Update Backlot…</button>}
        </div>
    </div>;
}

export default Bridge;
