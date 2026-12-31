import { scenesOf, type Scene, type ScreenplayDoc } from "@screenplay/engine";
import { memo, useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { CHANNELS } from "../../../shared/api.ts";
import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useScript, useSession, useSessionState } from "../../core/hooks.ts";
import { desktop, isDesktop } from "../../core/platform.ts";
import { chooseDestination } from "../../core/save-sheet.ts";
import type { DocumentSession } from "../../core/session.ts";
import { PlanHeader, KeepPlanningNotice, ReadOnlyNotice, SynopsisField } from "../navigator/shared.tsx";
import { caretParagraph, revealScene, useArrivalFocus, useCaretPlace, useCaretScene } from "../navigator/structure-data.ts";
import { edited } from "../rewrite/drafts.ts";
import { thumbnail, wrongPicture } from "./art.ts";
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

type Direction = -1 | 1;

const Frame = memo(function Frame({ shot, number, scenes, previous, next, readOnly, current, onMove }: {
  shot: Shot; number: number; scenes: Scene[]; previous: boolean; next: boolean; readOnly: boolean; current: boolean;
  onMove: (id: string, direction: Direction, event: MouseEvent) => void;
}) {
  const session = useSession();
  const file = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [dropping, setDropping] = useState(false);
  const index = scenes.findIndex(s => s.sceneId === shot.sceneId);
  const scene = scenes[index];
  const id = shot.id;
  async function importPicture(file: File) {
    const wrong = wrongPicture(file);
    if (wrong) { app.toast(wrong); return; }
    setLoading(true);
    try {
      const image = await thumbnail(file);
      edit(session, doc => setArt(doc, id, image, shot.image, session));
    } catch (error) { app.toast(errorMessage(error), "error"); }
    finally { setLoading(false); }
  }
  const takes = (event: DragEvent) => !readOnly && !loading && event.dataTransfer.types.includes("Files");
  return <article className="shot" data-shot={id} data-scene-id={shot.sceneId} aria-current={current ? "true" : undefined} aria-label={`Shot ${number}`} tabIndex={-1}>
    <header className="shot-row">
      <strong>Shot {number}</strong>
      <select className="input" aria-label={`Framing of shot ${number}`} value={shot.framing} disabled={readOnly}
        onChange={e => edit(session, doc => frameShot(doc, id, e.target.value as Framing))}>
        {FRAMINGS.map(option => <option key={option}>{option}</option>)}
      </select>
      <button className="icon-button" title="Move earlier in this scene" aria-label={`Move shot ${number} earlier`} disabled={!previous || readOnly}
        data-move={-1} onClick={event => onMove(id, -1, event)}>←</button>
      <button className="icon-button" title="Move later in this scene" aria-label={`Move shot ${number} later`} disabled={!next || readOnly}
        data-move={1} onClick={event => onMove(id, 1, event)}>→</button>
    </header>
    <div className={`shot-frame${dropping ? " dropping" : ""}`}
      onDragOver={event => {
        if (!takes(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDropping(true);
      }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={event => {
        setDropping(false);
        const dropped = event.dataTransfer.files[0];
        if (!takes(event) || !dropped) return;
        event.preventDefault();
        void importPicture(dropped);
      }}>
      {shot.image ? <img src={shot.image} alt={shot.note || `Shot ${number}`} loading="lazy" draggable={false} /> :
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
        onClick={event => {
          const card = event.currentTarget.closest(".shot")!;
          const next = card.nextElementSibling ?? card.previousElementSibling ?? card.closest(".storyboard")!.querySelector(".plan-controls .primary");
          if (!edit(session, doc => { removeShot(doc, id); return true; })) return;
          (next as HTMLElement).focus();
          app.toast("Shot removed. Undo brings it back.");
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
  useArrivalFocus(container);
  // Two shots trade places under a still pointer. A second click there is meant for the shot that just moved, not for
  // the one now under it.
  const pressed = useRef<{ id: string; direction: Direction; x: number; y: number } | null>(null);
  const near = (x: number, y: number) => !!pressed.current && Math.hypot(x - pressed.current.x, y - pressed.current.y) < 5;
  const move = useCallback((target: string, direction: Direction, event: MouseEvent) => {
    const { clientX: x, clientY: y, detail } = event, clicked = detail > 0, last = pressed.current;
    const id = clicked && last?.direction === direction && near(x, y) ? last.id : target;
    pressed.current = clicked ? { id, direction, x, y } : null;
    flushSync(() => { edit(session, doc => moveShot(doc, id, direction)); });
    const card = container.current?.querySelector(`[data-shot="${CSS.escape(id)}"]`);
    // At the end of its scene that arrow is off, so the keyboard goes to the other one.
    const arrow = card?.querySelector<HTMLElement>(`[data-move="${direction}"]:enabled`) ?? card?.querySelector<HTMLElement>("[data-move]:enabled");
    arrow?.focus({ preventScroll: clicked });
  }, [session]);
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
    <div className="storyboard-scroll" tabIndex={-1} ref={container} onWheel={() => { pressed.current = null; }}
      onPointerMove={event => { if (!near(event.clientX, event.clientY)) pressed.current = null; }}>
      {frames.length === 0 ? <div className="storyboard-intro">
        <svg width="86" height="50" viewBox="0 0 86 50" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="1" y="1" width="84" height="48" rx="2"/><path d="M1 39l24-18 17 12 19-6 24 13M30 32l13-19 11 16" /><circle cx="67" cy="13" r="6" />
        </svg>
        <h2>{readOnly ? "No shots yet" : "Plan your first shot"}</h2>
        {!readOnly && <p>Choose New shot to sketch a frame or add a picture. Move a scene and its shots move with it.</p>}
      </div> : <div className="storyboard-grid">
        {frames.map((shot, i) => <Frame shot={shot} key={shot.id} current={shot.sceneId === current} number={i + 1} scenes={scenes} readOnly={readOnly} onMove={move}
          previous={shot.sceneId === frames[i - 1]?.sceneId} next={shot.sceneId === frames[i + 1]?.sceneId} />)}
      </div>}
    </div>
    {!readOnly && <div className="storyboard-hint">{format === "screenplay" && "Save the script to keep your pictures. "}Co-writers can see pictures you add.</div>}
  </div>;
}
