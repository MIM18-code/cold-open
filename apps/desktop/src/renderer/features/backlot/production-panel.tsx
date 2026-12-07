import { backlotChanges, productionSnapshot, type ProductionChange } from "@screenplay/engine";
import { useEffect, useState, useSyncExternalStore } from "react";
import { sessionBaseline, subscribeBaseline } from "./baseline.ts";
import { app } from "../../core/app.ts";
import { useScript, useSession, useSessionState } from "../../core/hooks.ts";
import { desktop } from "../../core/platform.ts";
import { useCurrentPagination } from "../print/live.ts";
import { revealScene } from "../navigator/structure-data.ts";
import { reviewForChange, type BacklotProductionState, type ProductionStateResult } from "../../../shared/channels/backlot.ts";
import { AI_CHANNELS, type BacklotInfo } from "../../../shared/channels/ai.ts";
import { collab } from "../collab/index.tsx";
import { liveProductionState } from "../collab/presence.ts";
import { PRODUCTION_SOURCE_LABELS, asOf, partialListNote, productionSourceLabel } from "./plan-text.ts";
import "./production.css";

function details(change: ProductionChange): string[] {
  const { before, after, kinds } = change;
  const lines: string[] = [];
  if (kinds.includes("added")) lines.push("Added");
  if (kinds.includes("omitted")) lines.push(after ? "Omitted" : "Omitted (removed from script)");
  if (kinds.includes("restored")) lines.push("Restored");
  if (kinds.includes("moved")) lines.push(`Moved: ${change.previousPosition} → ${change.position}`);
  if (kinds.includes("heading")) lines.push(`Heading: ${before!.heading} → ${after!.heading}`);
  if (kinds.includes("characters")) {
    const added = after!.characters.filter(c => !before!.characters.includes(c));
    const removed = before!.characters.filter(c => !after!.characters.includes(c));
    if (added.length) lines.push(`Characters added: ${added.join(", ")}`);
    if (removed.length) lines.push(`Characters removed: ${removed.join(", ")}`);
  }
  if (kinds.includes("tags")) {
    const changed = (a: NonNullable<typeof before>, b: NonNullable<typeof before>) => a.tags.filter(t => !b.tags.some(u => JSON.stringify(t) === JSON.stringify(u))).map(t => `${t.category}: ${t.label}`);
    const added = changed(after!, before!), removed = changed(before!, after!);
    if (added.length) lines.push(`Tags added: ${added.join(", ")}`);
    if (removed.length) lines.push(`Tags removed: ${removed.join(", ")}`);
  }
  if (kinds.includes("length")) lines.push(`Length: ${before!.eighths}/8 → ${after!.eighths}/8 (${change.eighthsDelta > 0 ? "+" : ""}${change.eighthsDelta}/8)`);
  return lines;
}

const NONE: never[] = [];

export function ProductionPanel() {
  const { readOnly } = useSessionState();
  const session = useSession(), script = useScript(), pagination = useCurrentPagination(script);
  const baseline = useSyncExternalStore(subscribeBaseline, () => sessionBaseline(session));
  const changes = backlotChanges(baseline, productionSnapshot(script, pagination));
  // Backlot's field in the live session counts only for the project this script was last sent to.
  const lives = useSyncExternalStore((listener) => collab.subscribe(listener), () => collab.state.mode === "idle" ? NONE : collab.state.backlotProduction);
  const live = baseline ? lives.find(field => field.projectId === baseline.projectId) ?? null : null;
  const liveComplete = live?.complete === true;
  const [state, setState] = useState<{ session: typeof session; result: ProductionStateResult | null; last?: { state: BacklotProductionState; label: string; at: Date } } | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState("");
  // The latest complete live list is what the panel keeps, with its time, if Backlot later closes and its file can't be read.
  useEffect(() => {
    if (!live || !liveComplete) return;
    const kept = { state: liveProductionState(live), label: PRODUCTION_SOURCE_LABELS.live, at: new Date() };
    setState(previous => ({ session, result: previous?.session === session ? previous.result : null, last: kept }));
  }, [session, live, liveComplete]);
  useEffect(() => {
    // A complete live list needs no polling, and the last poll stops being current: if the live list goes away, nothing
    // shows as current until a fresh poll lands. Otherwise ask Backlot every five seconds while the panel is open.
    if (liveComplete) {
      setState(previous => previous?.session === session && previous.result ? { ...previous, result: null } : previous);
      return;
    }
    let stopped = false, reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const result = await desktop.invoke<ProductionStateResult>("backlot:production-state");
        if (!stopped) setState(previous => {
          // Old flags are kept only while Backlot is closed or a read failed, never for another or an unreadable project.
          const kept = previous?.session === session && !(result.source === "none" && (result.reason === "not-chosen" || result.reason === "newer-backlot")) ? previous.last : undefined;
          return { session, result, last: result.source === "none" ? kept : { state: result.state, label: productionSourceLabel(result), at: new Date() } };
        });
      } catch {
        if (!stopped) setState(previous => ({ session, result: { source: "none", reason: "error", message: "Backlot production state unavailable." }, ...(previous?.session === session && previous.last ? { last: previous.last } : {}) }));
      } finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => void read(), 5000);
    return () => { stopped = true; clearInterval(timer); };
  }, [session, liveComplete]);
  const chooseProject = async () => {
    if (picking) return;
    setPicking(true);
    setPickError("");
    try {
      const info = await desktop.invoke<BacklotInfo>(AI_CHANNELS.pickBacklot);
      if (!info.ok && info.error) {
        setPickError(info.error);
      } else if (info.ok) {
        const fresh = await desktop.invoke<ProductionStateResult>("backlot:production-state");
        setState(previous => {
          const kept = previous?.session === session && !(fresh.source === "none" && (fresh.reason === "not-chosen" || fresh.reason === "newer-backlot")) ? previous.last : undefined;
          return { session, result: fresh, last: fresh.source === "none" ? kept : { state: fresh.state, label: productionSourceLabel(fresh), at: new Date() } };
        });
      }
    } catch (error) {
      setPickError(error instanceof Error ? error.message : String(error));
    } finally {
      setPicking(false);
    }
  };
  const production = state?.session === session ? state : null;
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
  const showChoose = unlinked || (!live && result?.source === "none" && result.reason === "error");
  return <div className="production-changes" aria-label="Production changes">
    <div className="production-changes-actions">
      <button className="button" disabled={readOnly} onClick={() => app.openModal("backlot.handoff")}>Review in Backlot…</button>
      {showChoose && <button className="button" disabled={picking} onClick={() => void chooseProject()}>Choose Backlot project…</button>}
    </div>
    {unlinked && <p className="empty-note">Backlot is MindInMotion's separate scheduling and production app. Link a Backlot project only if you are syncing this script with production.</p>}
    <p className="empty-note">{baseline ? "Changes since you last sent this script to Backlot." : "Not sent to Backlot yet, so every scene is new."}</p>
    {result?.source === "none" && !unlinked && !(live && result.reason !== "newer-backlot") && <p role="status" className="empty-note">{result.message}</p>}
    {pickError && <p role="alert" className="empty-note">{pickError}</p>}
    {shown && <p className="empty-note production-source">{shown.label}</p>}
    {shown?.note && <p role="status" className="empty-note">{shown.note}</p>}
    {!matchingProject && shown && <p className="empty-note">The selected Backlot project differs from the last handoff.</p>}
    <div className="production-changes-list">{changes.scenes.map(change => {
      const scene = change.after ?? change.before!;
      const review = reviewForChange(matchingProject ? shown?.value ?? null : null, change);
      return <button key={change.sceneId} className="production-change" disabled={!change.after} onClick={() => change.after && revealScene(change.after.headingId)}>
        <strong>{scene.number ?? change.position ?? change.previousPosition} · {scene.heading || "Untitled scene"}</strong>
        {details(change).map(line => <span key={line}>{line}</span>)}
        {review.needsBacklotReview && <span className="production-review">Needs Backlot review{review.issuedCallSheet ? " · issued call sheet" : " · scheduled"}</span>}
        {!change.after && <span>Scene no longer in script.</span>}
      </button>;
    })}</div>
    {!changes.scenes.length && <p className="empty-note">No production changes.</p>}
  </div>;
}
