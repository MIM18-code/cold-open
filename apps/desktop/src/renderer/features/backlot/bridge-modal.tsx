import { planGroups, productionReviewGroup } from "./plan-text.ts";
import { currentPagination } from "../print/live.ts";
import { assertUniqueSceneNumbers, currentRevisionSet, productionSnapshot, revisionLabel, revisionState, type BacklotBaseline, type ProductionSnapshot, writeFdx } from "@screenplay/engine";
import { acceptProductionBaseline, sessionBaseline } from "./baseline.ts";
import { resolveSceneNumbersForDelivery } from "../revisions/settle.ts";
import { useEffect, useState } from "react";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { desktop } from "../../core/platform.ts";
import type { BacklotPlan, ImportOptions, PlanRow } from "../../../shared/channels/backlot.ts";
import type { DocumentSession } from "../../core/session.ts";
import "./production.css";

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

type CurrentProjectReply = ConnectedProject | RememberedProject | null;

// Backlot requires a label for every import; start from the current revision's name, or the date.
const defaultLabel = (session: DocumentSession) => {
    const set = currentRevisionSet(revisionState(session.doc));
    return set ? revisionLabel(set) : `Cold Open draft ${new Date().toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "2-digit" })}`;
};

export function Bridge({ close }: ModalProps) {
    const [session] = useState(app.session);
    const [connection, setConnection] = useState<ConnectedProject | null>(null);
    const [remembered, setRemembered] = useState<RememberedProject | null>(null);
    const [plan, setPlan] = useState<BacklotPlan | null>(null);
    const [captured, setCaptured] = useState<{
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
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [done, setDone] = useState("");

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

    useEffect(() => {
        let active = true;
        setBusy(true);
        void desktop.invoke<CurrentProjectReply>("backlot:current")
            .then(reply => { if (active) applyCurrent(reply); })
            .catch(e => { if (active) setError(errorMessage(e)); })
            .finally(() => { if (active) setBusy(false); });
        return () => { active = false; };
    }, []);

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

    const chooseProject = async () => {
        const c = await desktop.invoke<ConnectedProject | null>("backlot:choose");
        if (c) {
            setConnection(c);
            setRemembered(null);
            setPlan(null);
            setCaptured(null);
            setDirty(false);
            setDone("");
            setOptions(previous => ({
                castMode: previous.castMode || "add",
                revisionLabel: previous.revisionLabel.trim() ? previous.revisionLabel : defaultLabel(session),
                omitSceneIds: [],
                sceneDecisions: [],
            }));
        }
    };

    const reconnect = async () => {
        const reply = await desktop.invoke<CurrentProjectReply>("backlot:current");
        applyCurrent(reply);
    };

    const preview = async () => {
        if (app.session !== session)
            throw new Error("The open document changed. Reopen the handoff.");
        app.flushPending();
        let source = captured;
        if (!source) {
            resolveSceneNumbersForDelivery(session);
            const script = session.script();
            assertUniqueSceneNumbers(script);
            source = {
                xml: writeFdx(script),
                version: session.version,
                current: productionSnapshot(script, currentPagination(app)),
                baseline: sessionBaseline(session, connection?.projectId),
            };
        }
        const result = await desktop.invoke<BacklotPlan>("backlot:preview", source.xml, options, { baseline: source.baseline, current: source.current });
        setCaptured(source);
        setPlan(result);
        setDirty(false);
        setDone("");
    };

    const apply = async () => {
        if (!plan) return;
        if (app.session !== session || session.readOnly)
            throw new Error("Reopen the handoff in an editable document.");
        // A refused apply used up the plan; the writer previews again rather than retrying it.
        const result = await desktop.invoke<{
            revision: number;
            project: string;
            baseline: BacklotBaseline;
        } | null>("backlot:apply", plan.id).catch(e => {
            setPlan(null);
            throw e;
        });
        if (result) {
            try {
                await acceptProductionBaseline(session, result.baseline).catch(e => {
                    throw new Error(`Backlot applied the handoff, but its baseline could not be saved: ${errorMessage(e)}`);
                });
                setDone(`Applied to ${result.project}, revision ${result.revision}. Review schedule impacts and Undo in Backlot.`);
            } finally {
                setPlan(null);
                setCaptured(null);
                setDirty(false);
            }
        }
    };

    const canPreview = !busy && !!connection && !!options.revisionLabel.trim();
    const unresolvedCount = plan?.unresolved.length ?? 0;
    const needsRePreview = dirty || unresolvedCount > 0;

    return <div className="roadmap-dialog">
        <p>Open the production project in Backlot first. Matched scenes keep their scene identities across drafts, and scenes removed from this script stay active in Backlot unless you choose to omit them.</p>
        <div className="backlot-actions">
            <button className="button" disabled={busy} onClick={() => run(chooseProject)}>Choose open Backlot project…</button>
            {remembered && !connection && <button className="button" disabled={busy} onClick={() => run(reconnect)}>Reconnect</button>}
        </div>
        {connection && <p><strong>{connection.title}</strong><br />{connection.project}</p>}
        {remembered && !connection && <p role="status"><strong>{remembered.title ?? "Last Backlot project"}</strong><br />{remembered.remembered}<br />{remembered.error}</p>}
        <label className="field">
            <span>Cast updates</span>
            <select aria-label="Backlot cast mode" value={options.castMode} disabled={busy} onChange={e => change({ ...options, castMode: e.target.value as ImportOptions["castMode"] })}>
                <option value="add">Add script cast; keep existing cast</option>
                <option value="none">Leave cast assignments unchanged</option>
                <option value="sync">Synchronize script cast, including removals</option>
            </select>
        </label>
        <label className="field">
            <span>Revision label</span>
            <input aria-label="Backlot revision label" maxLength={120} disabled={busy} value={options.revisionLabel} onChange={e => change({ ...options, revisionLabel: e.target.value })} />
        </label>
        <p>Preview saves a read-only Final Draft snapshot inside the selected Backlot project folder without changing the production project. Earlier snapshots stay on disk so Backlot can keep its import history.</p>
        <div className="backlot-actions">
            <button className="button primary" disabled={!canPreview} onClick={() => run(preview)}>{busy ? "Working…" : captured ? "Review revised choices" : "Preview captured draft"}</button>
        </div>
        {plan && <section>
            <h3>Reviewed project revision {plan.revision}</h3>
            <p>{plan.addedElements} added elements · {plan.removedElements} removed elements. Existing manual breakdown work in Backlot is kept.</p>
            {unresolvedCount > 0 && <p role="status">Match each scene below to an existing Backlot scene or mark it as a new scene, then review your revised choices before applying.</p>}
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
                    <option value="">Choose an identity</option>
                    {row.candidates.map(c => <option key={c.sceneId} value={`match:${c.sceneId}`}>{c.number} · {c.heading}</option>)}
                    <option value="new">Create a new scene</option>
                </select>
            </label>)}
            {((plan.plan.removed ?? []) as PlanRow[]).map(row => row.sceneId && <label key={row.sceneId}>
                <input type="checkbox" disabled={busy} checked={options.omitSceneIds.includes(row.sceneId)} onChange={e => change({
                    ...options,
                    omitSceneIds: e.target.checked ? [...options.omitSceneIds, row.sceneId!] : options.omitSceneIds.filter(id => id !== row.sceneId),
                })} />
                Explicitly omit missing scene {row.number} · {row.heading}
            </label>)}
            {plan.productionReview && (() => {
                const review = productionReviewGroup(plan.productionReview);
                return review.rows.length
                    ? <details open><summary>{review.title} · {review.rows.length}</summary><ul>{review.rows.map((row, i) => <li key={i}>{row}</li>)}</ul></details>
                    : <p>{review.title}</p>;
            })()}
            {planGroups(plan.plan, options.castMode).map(group => <details key={group.key}><summary>{group.title} · {group.rows.length}</summary><ul>{group.rows.map((row, i) => <li key={i}>{row}</li>)}</ul></details>)}
            {dirty && <p role="status">Choices changed. Review the updated preview before applying.</p>}
            {!dirty && unresolvedCount > 0 && <p role="status">Apply is disabled until {unresolvedCount === 1 ? "the unmatched scene above is" : `all ${unresolvedCount} unmatched scenes above are`} resolved and previewed again.</p>}
            <div className="backlot-actions">
                {needsRePreview && <button className={`button${dirty ? " primary" : ""}`} disabled={!canPreview} onClick={() => run(preview)}>{busy ? "Working…" : "Review revised choices"}</button>}
                <button className={`button${needsRePreview ? "" : " primary"}`} disabled={busy || dirty || unresolvedCount > 0} onClick={() => run(apply)}>Apply reviewed import…</button>
            </div>
        </section>}
        {done && <p role="status">{done}</p>}
        {error && <p role="alert">{error}</p>}
        <p>Cold Open does not change your schedule, send call sheets, or run AI breakdown automatically. If Backlot’s own synopsis automation is turned on, it may run after the import.</p>
        <div className="modal-actions"><button className="button" disabled={busy} onClick={close}>Close</button></div>
    </div>;
}

export default Bridge;
