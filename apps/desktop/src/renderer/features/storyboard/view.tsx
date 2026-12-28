import { scenesOf, type Scene, type ScreenplayDoc } from "@screenplay/engine";
import { memo, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { CHANNELS } from "../../../shared/api.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession, useSessionState } from "../../core/hooks.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import { chooseDestination } from "../../core/save-sheet.ts";
import type { DocumentSession } from "../../core/session.ts";
import { PlanHeader, KeepPlanningNotice, ReadOnlyNotice, SynopsisField } from "../navigator/shared.tsx";
import { caretParagraph, revealScene, useCaretPlace, useCaretScene } from "../navigator/structure-data.ts";
import { edited } from "../rewrite/drafts.ts";
import { thumbnail } from "./art.ts";
import {
  addShot, captionShot, frameShot, FRAMINGS, linkShot, MAX_NOTE, moveShot, removeShot, setArt, SHOT_PREFIX, shots,
  type Framing, type Shot,
} from "./model.ts";
import { storyboardPdf } from "./pdf.ts";

function edit<T>(session: DocumentSession, change: (doc: ScreenplayDoc) => T): T | undefined {
  try {
    if (app.session !== session) throw new Error("The open script changed. The shot was not updated.");
    return edited(session, () => change(session.doc));
  } catch (error) { app.toast(errorMessage(error), "error"); }
}

async function exportBoard(session: DocumentSession) {
  if (!app.flushPending()) throw new Error("Finish the open edit before exporting the storyboard.");
  const scenes = session.doc.scenes(), frames = shots(session.doc, scenes);
  if (!frames.length) return;
  const name = session.name;
  const path = await chooseDestination(session, {
    title: "Export Storyboard", defaultPath: `${name} - Storyboard.pdf`, filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!path) return;
  const bytes = await storyboardPdf(name, scenes, frames,
    isDesktop ? request => desktop.invoke<Uint8Array>("print:pdf", request) : undefined);
  await desktop.invoke(CHANNELS.writeFile, path, bytes);
  app.toast(`Exported ${path.split("/").pop()}`, "success");
}

const Frame = memo(function Frame({ shot, number, scenes, previous, next, readOnly, current }: {
  shot: Shot; number: number; scenes: Scene[]; previous: boolean; next: boolean; readOnly: boolean; current: boolean;
}) {
  const session = useSession();
  const file = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const index = scenes.findIndex(s => s.sceneId === shot.sceneId);
  const scene = scenes[index];
  const id = shot.id;
  async function importPicture(file: File) {
    setLoading(true);
    try {
      const image = await thumbnail(file);
      edit(session, doc => setArt(doc, id, image, shot.image, session));
    } catch (error) { app.toast(errorMessage(error), "error"); }
    finally { setLoading(false); }
  }
  return <article className="shot" data-shot={id} data-scene-id={shot.sceneId} aria-current={current ? "true" : undefined} aria-label={`Shot ${number}`} tabIndex={-1}>
    <header className="shot-row">
      <strong>Shot {number}</strong>
      <select className="input" aria-label={`Framing of shot ${number}`} value={shot.framing} disabled={readOnly}
        onChange={e => edit(session, doc => frameShot(doc, id, e.target.value as Framing))}>
        {FRAMINGS.map(option => <option key={option}>{option}</option>)}
      </select>
      <button className="icon-button" title="Move earlier in this scene" aria-label={`Move shot ${number} earlier`} disabled={!previous || readOnly}
        onClick={() => edit(session, doc => moveShot(doc, id, -1))}>←</button>
      <button className="icon-button" title="Move later in this scene" aria-label={`Move shot ${number} later`} disabled={!next || readOnly}
        onClick={() => edit(session, doc => moveShot(doc, id, 1))}>→</button>
    </header>
    <div className="shot-frame">
      {shot.image ? <img src={shot.image} alt={shot.note || `Shot ${number}`} loading="lazy" /> :
        <span>{readOnly ? "No picture" : "Draw or add a picture"}</span>}
    </div>
    {!readOnly && <div className="shot-row shot-tools">
      <button className="button" disabled={loading} onClick={() => app.openModal("storyboard.sketch", { session, shot })}>
        {shot.image ? "Draw on picture" : "Draw"}
      </button>
      <input hidden type="file" ref={file} accept="image/jpeg,image/png,image/webp" aria-label={`Picture for shot ${number}`}
        onChange={e => {
          const selected = e.target.files?.[0];
          e.target.value = "";
          if (selected) void importPicture(selected);
        }} />
      <button className="button" disabled={loading} onClick={() => file.current?.click()}>
        {loading ? "Opening…" : shot.image ? "Replace…" : "Add picture…"}
      </button>
      <button className="icon-button" disabled={loading} title="Remove shot" aria-label={`Remove shot ${number}`}
        onClick={() => {
          if (edit(session, doc => { removeShot(doc, id); return true; })) app.toast("Shot removed. Undo brings it back.");
        }}>×</button>
    </div>}
    <SynopsisField className="shot-note" value={shot.note} label={`Description of shot ${number}`} placeholder="Action, lens or camera movement"
      maxLength={MAX_NOTE} onCommit={change => edit(session, doc => captionShot(doc, id, change))} />
    <div className="shot-row">
      <select className="input" value={shot.sceneId} aria-label={`Scene of shot ${number}`} title={scene?.heading || undefined} disabled={readOnly}
        onFocus={() => setChoosing(true)} onPointerDown={() => setChoosing(true)} onBlur={() => setChoosing(false)}
        onChange={e => edit(session, doc => linkShot(doc, id, e.target.value))}>
        {(choosing || !shot.sceneId) && <option value="">Unassigned</option>}
        {shot.sceneId && !scene && <option value={shot.sceneId}>Scene removed</option>}
        {choosing ? scenes.map((item, i) => <option key={item.sceneId} value={item.sceneId}>{item.number ?? i + 1} · {item.heading || "Untitled scene"}</option>)
          : scene && <option value={scene.sceneId}>{scene.number ?? index + 1} · {scene.heading || "Untitled scene"}</option>}
      </select>
      {scene && <button className="icon-button" title="Go to scene" aria-label={`Go to scene for shot ${number}`}
        onClick={() => revealScene(scene.headingId)}>↗</button>}
    </div>
  </article>;
});

// Art changes should appear immediately. Refresh scene headings after typing pauses, so each keystroke
// in the script doesn't rebuild a scene picker and revalidate JPEGs for every shot.
function useBoard() {
  const session = useSession(), script = useScript(180);
  const [version, refresh] = useReducer((value: number) => value + 1, 0);
  useLayoutEffect(() => {
    const changed = (event: { keysChanged: Set<string> }) => {
      for (const key of event.keysChanged) if (key.startsWith(SHOT_PREFIX)) { refresh(); break; }
    };
    const { meta } = session.doc;
    meta.observe(changed);
    return () => meta.unobserve(changed);
  }, [session]);
  const scenes = useMemo(() => scenesOf(script.paragraphs), [script]);
  const previous = useRef<Shot[]>([]);
  const frames = useMemo(() => shots(session.doc, scenes, previous.current), [session, scenes, version]);
  useLayoutEffect(() => { previous.current = frames; }, [frames]);
  const structure = useMemo(() => {
    const byParagraph = new Map<string, string>();
    for (const scene of scenes) for (const id of scene.paragraphIds) byParagraph.set(id, scene.sceneId);
    return { sceneOfParagraph: (id: string) => byParagraph.get(id) };
  }, [scenes]);
  // Script snapshots also refresh after a metadata edit. Give the cards a new list
  // only when the scene labels, order or navigation targets changed.
  const last = useRef(scenes);
  const choices = last.current.length === scenes.length && last.current.every((s, i) => {
    const next = scenes[i]!;
    return s.sceneId === next.sceneId && s.headingId === next.headingId && s.number === next.number && s.heading === next.heading;
  }) ? last.current : scenes;
  useLayoutEffect(() => { last.current = choices; }, [choices]);
  return { frames, scenes: choices, current: useCaretScene(structure) };
}

export default function Storyboard() {
  const session = useSession(), { readOnly, format } = useSessionState();
  const { scenes, frames, current } = useBoard();
  const [pending, setPending] = useState("");
  const [exporting, setExporting] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  useCaretPlace("storyboard", container, current, 0);
  function add() {
    const paragraph = caretParagraph(session), now = session.doc.scenes();
    const scene = now.find(s => paragraph && s.paragraphIds.includes(paragraph)) ?? now[0];
    const id = edit(session, doc => addShot(doc, scene?.sceneId ?? ""));
    if (id) setPending(id);
  }
  useLayoutEffect(() => {
    if (!pending) return;
    const card = container.current?.querySelector<HTMLElement>(`[data-shot="${CSS.escape(pending)}"]`);
    card?.scrollIntoView({ block: "nearest" });
    card?.focus({ preventScroll: true });
    setPending("");
  }, [pending]);

  return <div className="storyboard">
    <PlanHeader count={`${frames.length} ${frames.length === 1 ? "shot" : "shots"}`}>
      <button className="button" disabled={!frames.length || exporting} onClick={() => {
        setExporting(true);
        void exportBoard(session).catch(error => app.toast(errorMessage(error), "error")).finally(() => setExporting(false));
      }}>{exporting ? "Exporting…" : "Export storyboard PDF…"}</button>
      <button className="button primary" disabled={readOnly} onClick={add}>New shot</button>
    </PlanHeader>
    <ReadOnlyNotice />
    <KeepPlanningNotice />
    <div className="storyboard-scroll" ref={container}>
      {frames.length === 0 ? <div className="storyboard-intro">
        <svg width="86" height="50" viewBox="0 0 86 50" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="1" y="1" width="84" height="48" rx="2"/><path d="M1 39l24-18 17 12 19-6 24 13M30 32l13-19 11 16" /><circle cx="67" cy="13" r="6" />
        </svg>
        <h2>{readOnly ? "No shots yet" : "Plan your first shot"}</h2>
        {!readOnly && <p>Choose New shot to sketch a frame or add a picture. Move a scene and its shots move with it.</p>}
      </div> : <div className="storyboard-grid">
        {frames.map((shot, i) => <Frame shot={shot} key={shot.id} current={shot.sceneId === current} number={i + 1} scenes={scenes} readOnly={readOnly}
          previous={shot.sceneId === frames[i - 1]?.sceneId} next={shot.sceneId === frames[i + 1]?.sceneId} />)}
      </div>}
    </div>
    {!readOnly && <div className="storyboard-hint">{format === "screenplay" && "Save the script to keep your pictures. "}Co-writers can see pictures you add.</div>}
  </div>;
}
