import { backlotChanges, castChanges, changedSceneLines, productionSnapshot, withCastNames, type ProductionChange } from "@screenplay/engine";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { backlotPagination, sessionBaseline, subscribeBaseline } from "./baseline.ts";
import { app } from "../../core/app.ts";
import { useApp, useScript, useSession, useSessionState } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { useHeldFocus } from "../../shell/held-focus.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { reviewForChange, type BacklotProductionState, type ProductionStateResult } from "../../../shared/channels/backlot.ts";
import { backlotScript } from "./link.ts";
import { collab } from "../collab/index.tsx";
import { liveProductionState } from "../collab/presence.ts";
import { PRODUCTION_SOURCE_LABELS, asOf, castLines, partialListNote, productionSourceLabel } from "./plan-text.ts";
import "./production.css";

function details(change: ProductionChange, excerpt?: string): string[] {
  const { before, after, kinds } = change;
  if (kinds.includes("omitted")) return [after ? "Omitted" : "Omitted (removed from script)"];
  const lines: string[] = [];
  if (kinds.includes("added")) lines.push("Added");
  if (kinds.includes("restored")) lines.push("Restored");
  if (kinds.includes("moved")) lines.push(`Moved: ${change.previousPosition} → ${change.position}`);
  if (kinds.includes("heading")) lines.push(`Heading: ${before!.heading} → ${after!.heading}`);
  if (change.numberChanged) lines.push(`Scene number: ${before?.number || "Unnumbered"} → ${after?.number || "Unnumbered"}`);
  if (change.textChanged) lines.push(excerpt ? `Scene text changed · ${excerpt}` : "Scene text changed");
  if (kinds.includes("characters")) {
    lines.push(...castLines(castChanges(before!, after!)));
  }
  if (kinds.includes("tags")) {
    const changed = (a: NonNullable<typeof before>, b: NonNullable<typeof before>) => a.tags.filter(t => !b.tags.some(u => t.id === u.id && t.category === u.category && t.label === u.label)).map(t => `${t.category}: ${t.label}`);
    const added = changed(after!, before!), removed = changed(before!, after!);
    if (added.length) lines.push(`Tags added: ${added.join(", ")}`);
    if (removed.length) lines.push(`Tags removed: ${removed.join(", ")}`);
  }
  if (kinds.includes("length")) lines.push(`Length: ${before!.eighths}/8 → ${after!.eighths}/8 (${change.eighthsDelta > 0 ? "+" : ""}${change.eighthsDelta}/8)`);
  return lines;
}

const NONE: never[] = [];
const SNAPSHOT_DEBOUNCE_MS = 300;
type LocalLink = Pick<ProductionStateResult, "linkedProjectId" | "projectTitle">;
interface RunningBacklotProject { id: string; title: string }

function sameProductionState(a: BacklotProductionState, b: BacklotProductionState): boolean {
  if (a.projectId !== b.projectId || a.scenes.length !== b.scenes.length) return false;
  for (let i = 0; i < a.scenes.length; i++) {
    const left = a.scenes[i]!, right = b.scenes[i]!;
    if (left.sceneId !== right.sceneId || left.headingId !== right.headingId || left.scheduled !== right.scheduled || left.issuedCallSheet !== right.issuedCallSheet) return false;
  }
  return true;
}

function sameProductionResult(a: ProductionStateResult | null | undefined, b: ProductionStateResult): boolean {
  if (!a || a.source !== b.source || a.linkedProjectId !== b.linkedProjectId || a.projectTitle !== b.projectTitle) return false;
  if (a.source === "none" && b.source === "none") return a.reason === b.reason && a.message === b.message;
  if (a.source === "service" && b.source === "service") return a.revision === b.revision && sameProductionState(a.state, b.state);
  if (a.source === "file" && b.source === "file") return a.closed === b.closed && sameProductionState(a.state, b.state);
  return false;
}

export function ProductionPanel() {
  const { path, readOnly } = useSessionState();
  const reviewing = useApp(a => a.ui.modal?.id === "backlot.handoff");
  const session = useSession(), script = useScript(), pagination = useMemo(() => backlotPagination(session, script), [session, script]);
  const [state, setState] = useState<{ session: typeof session; result: ProductionStateResult | null; link?: LocalLink | null; last?: { state: BacklotProductionState; label: string; at: Date } } | null>(null);
  const production = state?.session === session ? state : null;
  const link = production?.result ?? production?.link;
  const linkedId = link?.linkedProjectId;
  const baseline = useSyncExternalStore(subscribeBaseline, () => sessionBaseline(session, linkedId));
  const [settled, setSettled] = useState(() => ({ session, script, pagination }));
  const activeSource = settled.session === session ? settled : { session, script, pagination };
  useEffect(() => {
    if (settled.session === session && settled.script === script && settled.pagination === pagination) return;
    if (settled.session !== session) {
      setSettled({ session, script, pagination });
      return;
    }
    const timer = setTimeout(() => setSettled({ session, script, pagination }), SNAPSHOT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [session, script, pagination, settled]);
  const current = useMemo(() => productionSnapshot(withCastNames(activeSource.script, session.doc), activeSource.pagination), [session, activeSource.script, activeSource.pagination]);
  const changes = useMemo(() => backlotChanges(baseline, current), [baseline, current]);
  const excerpts = useMemo(() => changedSceneLines(activeSource.script, baseline, current), [activeSource.script, baseline, current]);
  // Backlot's field in the live session counts only for the project this script was last sent to.
  const lives = useSyncExternalStore((listener) => collab.subscribe(listener), () => collab.state.mode === "idle" ? NONE : collab.state.backlotProduction);
  const live = baseline ? lives.find(field => field.projectId === baseline.projectId) ?? null : null;
  const liveComplete = live?.complete === true;
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<{ session: typeof session; message: string } | null>(null);
  const [running, setRunning] = useState<RunningBacklotProject[]>([]);
  // The latest complete live list is what the panel keeps, with its time, if Backlot later closes and its file can't be read.
  useEffect(() => {
    if (!live || !liveComplete) return;
    const kept = { state: liveProductionState(live), label: PRODUCTION_SOURCE_LABELS.live, at: new Date() };
    setState(previous => ({ session, result: null, link: previous?.session === session ? previous.result ?? previous.link : null, last: kept }));
  }, [session, live, liveComplete]);
  useEffect(() => {
    // A choice in the handoff also changes this panel. Refresh on close and discard older requests.
    if (picking || reviewing) return;
    let stopped = false, reading = false;
    if (liveComplete) {
      // Backlot already sent the schedule in this session. Read just the local project name and ID.
      void desktop.invoke<LocalLink | null>("backlot:linked", backlotScript(session)).then(local => {
        if (!stopped) setState(previous => ({ session, result: null, link: local, last: previous?.session === session ? previous.last : undefined }));
      }).catch(() => {});
      return () => { stopped = true; };
    }
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await desktop.invoke<ProductionStateResult>("backlot:production-state", backlotScript(session));
        if (!stopped) setState(previous => {
          if (previous?.session === session && sameProductionResult(previous.result, result)) return previous;
          // Old flags are kept only while Backlot is closed or a read failed, never for another or an unreadable project.
          const kept = previous?.session === session && (!result.linkedProjectId || previous.last?.state.projectId === result.linkedProjectId) && !(result.source === "none" && (result.reason === "not-chosen" || result.reason === "newer-backlot")) ? previous.last : undefined;
          return { session, result, last: result.source === "none" ? kept : { state: result.state, label: productionSourceLabel(result), at: new Date() } };
        });
      } catch {
        if (!stopped) setState(previous => ({ session, result: { source: "none", reason: "error", message: "Could not read Backlot's schedule." }, ...(previous?.session === session && previous.last ? { last: previous.last } : {}) }));
      } finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void read();
    }, 5000);
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) void read();
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      stopped = true;
      clearInterval(timer);
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, [session, path, liveComplete, reviewing, picking, baseline]);
  const changeProject = async (unlink = false, runningId?: string) => {
    if (picking) return;
    setPicking(true);
    setPickError(null);
    try {
      if (unlink) await desktop.invoke("backlot:unlink", backlotScript(session));
      else if (runningId) {
        if (!await desktop.invoke("backlot:connect-running", runningId, backlotScript(session), "panel")) return;
      } else if (!await desktop.invoke("backlot:choose", backlotScript(session), "panel")) return;
      setState(previous => previous?.session === session ? null : previous);
    } catch (error) {
      setPickError({ session, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setPicking(false);
    }
  };
  const result = liveComplete ? null : production?.result ?? null;
  // Only flags for the handed-off project compete (any project before a first handoff). Live (complete) first, then
  // Backlot on this Mac or the project file, then a partial live list, then what was seen earlier; flags for another
  // project are shown last, only to say the project differs.
  const forProject = (value: BacklotProductionState) => !baseline || value.projectId === baseline.projectId;
  const polled = result && result.source !== "none" ? { value: result.state, label: productionSourceLabel(result) } : null;
  const shown: { value: BacklotProductionState; label: string; note?: string } | null =
    live && liveComplete ? { value: liveProductionState(live), label: PRODUCTION_SOURCE_LABELS.live } :
    polled && forProject(polled.value) ? polled :
    live ? { value: liveProductionState(live), label: PRODUCTION_SOURCE_LABELS.live, note: partialListNote(live.scenes.length, live.total) } :
    result?.source === "none" && result.reason === "not-running" && production?.last ? { value: production.last.state, label: `${production.last.label}, ${asOf(production.last.at)}` } :
    polled;
  const matchingProject = !baseline || shown?.value.projectId === baseline.projectId;
  const unlinked = !live && result?.source === "none" && result.reason === "not-chosen";
  const showChoose = !linkedId && (liveComplete || production?.result?.source === "none");
  useEffect(() => {
    if (!unlinked || picking || reviewing) return;
    let active = true;
    void desktop.invoke<RunningBacklotProject[]>("backlot:running").then(list => {
      if (active) setRunning(Array.isArray(list) ? list : []);
    }).catch(() => {
      if (active) setRunning([]);
    });
    return () => { active = false; };
  }, [unlinked, picking, reviewing, session]);
  const connected = !!(linkedId || shown);
  // The last accepted draft can still be compared on this Mac while Backlot is offline.
  const canCompare = connected || !!baseline;
  const accepted = baseline ? new Date(baseline.sentAt) : null;
  const count = changes.scenes.length;
  const sceneCount = `${count} ${count === 1 ? "scene" : "scenes"}`;
  const olderDraft = !count && baseline?.scenes.some(scene => scene.bodyHash === undefined);
  const panel = useRef<HTMLDivElement>(null);
  useHeldFocus(panel);
  return <div className="production-changes" aria-label="Production Changes" ref={panel}>
    {linkedId && <p className="empty-note">Linked to <strong>{link?.projectTitle || "Backlot"}</strong></p>}
    {shown && <p className="empty-note production-source">{shown.label}</p>}
    <div className="production-changes-actions">
      {connected && <button className="button primary" disabled={readOnly} onClick={() => app.openModal("backlot.handoff")}>Review Draft in Backlot…</button>}
      {showChoose && running.map(project => (
        <button key={project.id} className="button" disabled={picking} onClick={() => void changeProject(false, project.id)}>Connect to “{project.title}”</button>
      ))}
      {(showChoose || linkedId) && <button className="button" disabled={picking} onClick={() => void changeProject()}>{linkedId ? "Change project…" : running.length ? "Choose folder…" : "Choose Backlot project…"}</button>}
      {linkedId && <button className="link-button" disabled={picking} title="Disconnect this script on this Mac. Production data stays in Backlot." onClick={() => void changeProject(true)}>Unlink</button>}
    </div>
    {unlinked && <p className="empty-note">See which edits affect shoot days and call sheets.</p>}
    {result?.source === "none" && !unlinked && !(live && result.reason !== "newer-backlot") && <p role="status" className="empty-note">{result.message}</p>}
    {pickError?.session === session && <p role="alert" className="empty-note">{pickError.message}</p>}
    {shown?.note && <p role="status" className="empty-note">{shown.note}</p>}
    {!matchingProject && shown && <p className="empty-note">This Backlot project isn't the one this draft was last sent to.</p>}
    {canCompare && <div className="production-summary">
      {olderDraft ? <p>This older draft has no text comparison. Review it in Backlot to check for edits.</p>
        : <strong>{!baseline ? `First draft · ${sceneCount}` : count ? `${sceneCount} changed` : "No production changes."}</strong>}
      {accepted && Number.isFinite(accepted.getTime()) && <p>Last accepted {accepted.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</p>}
    </div>}
    {canCompare && count > 0 && <div className="production-changes-list">{changes.scenes.map(change => {
      const scene = change.after ?? change.before!;
      const heading = change.kinds.includes("omitted") ? change.before!.heading : scene.heading;
      const review = reviewForChange(matchingProject ? shown?.value ?? null : null, change);
      return <button key={change.sceneId} className="production-change" disabled={!change.after} onClick={() => change.after && revealScene(change.after.headingId)}>
        <strong>{scene.number ?? change.position ?? change.previousPosition} · {heading || "Untitled scene"}</strong>
        {details(change, excerpts.get(change.sceneId)).map(line => <span key={line}>{line}</span>)}
        {review.needsBacklotReview && <span className="production-review">Needs Backlot review{review.issuedCallSheet ? " · issued call sheet" : " · scheduled"}</span>}
      </button>;
    })}</div>}
  </div>;
}
