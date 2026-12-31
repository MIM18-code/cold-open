// The Beats view: a board of index cards the writer places anywhere, or the same beats as a list. A beat's title and
// text are its project record; its place, lane and linked scene are the canvas entry beside it (model.ts).
import { scenesOf, type Scene } from "@screenplay/engine";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

import { app } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { useDocVersion, useScript, useSession, useSessionState, useSetting } from "../../core/hooks.ts";
import { EditableText, leaveField, PlanHeader, PlanningNotice, ReadOnlyNotice, SynopsisField } from "../navigator/shared.tsx";
import { revealScene, useArrivalFocus, useKept, useKeptScroll } from "../navigator/structure-data.ts";
import { edited } from "../rewrite/drafts.ts";
import { RECORD_PREFIX, type ProjectRecord } from "../rewrite/records.ts";
import { arriveAt, useArrival } from "./arrive.ts";
import {
  beatName, beatsInOrder, beatSynopsis, beatToSynopsis, BOARD, CANVAS_PREFIX, createBeat, editBeat, freeSpot, MODE_SETTING, placeBeat, placement, removeBeat, synopsisIsEmpty, takenSpots,
  type BeatPlacement,
} from "./model.ts";
import "./canvas.css";
import { writtenScript } from "../navigator/structure-model.ts";

const ZOOMS = [0.5, 0.75, 1, 1.25];
/** How far to scroll the board this frame for a card held near or past its edge. */
function edgeScroll(at: number, from: number, to: number): number {
  const past = Math.min(0, at - from - 40) || Math.max(0, at - to + 40);
  return Math.max(-16, Math.min(16, past / 4));
}
const STEPS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** Run an edit as its own undo step. A refused one (read-only, a co-writer's change) says why. */
function edit<T>(change: () => T): T | undefined {
  try {
    return edited(app.session, change);
  } catch (error) {
    app.toast(errorMessage(error), "error");
    return undefined;
  }
}

/** The beat's lane. Written when focus leaves it, and on Save, Close or a change of view while it is still being typed. */
function LaneField({ name, position, disabled, onCommit }: { name: string; position: BeatPlacement; disabled: boolean; onCommit(lane: string): void }) {
  const input = useRef<HTMLInputElement>(null), typed = useRef<string | null>(null), startedFrom = useRef("");
  const commit = useRef(() => {});
  commit.current = () => {
    const value = typed.current;
    if (value === null) return;
    typed.current = null;
    // Typed in and put back: nothing to write, so the field takes the latest lane, which a co-writer may have changed.
    if (value === startedFrom.current) { if (input.current) input.current.value = position.lane; }
    else if (value !== position.lane) onCommit(value);
  };
  useEffect(() => {
    const off = app.onFlush(() => commit.current());
    return () => { off(); commit.current(); };
  }, []);
  // The field stays in place while it is being typed in, so a Save does not take the caret out of it. A lane changed
  // elsewhere (undo, a co-writer) shows at once unless the writer has typed here since the last write; only typed
  // text is ever written, so a field merely clicked into cannot put an old lane back.
  useEffect(() => {
    if (input.current && typed.current === null) input.current.value = position.lane;
  }, [position.lane, position.revision]);
  return (
    <input ref={input} className="structure-text beats-lane" aria-label={`Lane for ${name}`} placeholder={disabled ? "" : "Lane"} title="Lane or storyline" maxLength={80}
      defaultValue={position.lane} disabled={disabled} spellCheck={false}
      onInput={(event) => {
        if (typed.current === null) startedFrom.current = position.lane;
        typed.current = event.currentTarget.value;
      }}
      onBlur={() => commit.current()} onKeyDown={(event) => { if (event.key === "Enter") leaveField(event.currentTarget); }} />
  );
}

const Beat = memo(function Beat({ record, stored, index, board, zoom, scenes, bare, sourced, readOnly, focus }: {
  record: ProjectRecord;
  /** The canvas entry as the document holds it; `index` places a beat that has none. */
  stored: unknown;
  index: number;
  board: boolean;
  zoom: number;
  scenes: readonly Scene[];
  /** The scenes with no synopsis. */
  bare: ReadonlySet<string>;
  /** The note this beat was made from is still there. */
  sourced: boolean;
  readOnly: boolean;
  focus: boolean;
}) {
  const position = placement(stored, index);
  const name = beatName(record);
  const [moving, setMoving] = useState<{ x: number; y: number } | null>(null);
  const drag = useRef<{ x: number; y: number; pointer: { x: number; y: number }; area: HTMLElement; left: number; top: number; from: BeatPlacement; moved: boolean } | null>(null);
  const place = (next: BeatPlacement, expected = position.revision) => edit(() => placeBeat(app.session.doc, record.id, next, expected));
  const linked = scenes.find((scene) => scene.sceneId === position.sceneId);

  const at = () => {
    const { x, y, pointer, area, left, top, from } = drag.current!;
    return placement({ ...from, x: from.x + (pointer.x - x + area.scrollLeft - left) / zoom, y: from.y + (pointer.y - y + area.scrollTop - top) / zoom });
  };
  /** Each frame of a drag: scroll near an edge, and keep the card under the pointer however the board was scrolled. */
  const follow = (seen: { left: number; top: number }) => {
    if (!drag.current?.area.isConnected) return;
    const { pointer, area } = drag.current, box = area.getBoundingClientRect();
    area.scrollBy(edgeScroll(pointer.x, box.left, box.right), edgeScroll(pointer.y, box.top, box.bottom));
    const now = { left: area.scrollLeft, top: area.scrollTop };
    if (now.left !== seen.left || now.top !== seen.top) setMoving(at());
    requestAnimationFrame(() => follow(now));
  };
  // A card that a co-writer removes, or that stops being draggable, never hears the pointer let go.
  useEffect(() => () => { drag.current = null; setMoving(null); }, [board, readOnly]);
  const dragging = board && !readOnly ? {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0 || (event.target as HTMLElement).closest("input, textarea, select, button:not(.beats-move)")) return;
      // Pressing here takes focus out of a field, which writes it. Written now, a new lane is part of what the drag starts from.
      app.flushPending();
      const area = event.currentTarget.closest<HTMLElement>(".beats-scroll")!, x = event.clientX, y = event.clientY;
      drag.current = { x, y, pointer: { x, y }, area, left: area.scrollLeft, top: area.scrollTop, from: placement(app.session.doc.meta.get(CANVAS_PREFIX + record.id), index), moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = drag.current;
      if (!start) return;
      start.pointer = { x: event.clientX, y: event.clientY };
      if (!start.moved) {
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 3) return;
        start.moved = true;
        follow({ left: start.area.scrollLeft, top: start.area.scrollTop });
      }
      setMoving(at());
    },
    onPointerUp() {
      const start = drag.current;
      if (start?.moved) place(at(), start.from.revision);
      drag.current = null;
      setMoving(null);
    },
    onPointerCancel() {
      drag.current = null;
      setMoving(null);
    },
  } : {};
  const nudge = (event: KeyboardEvent) => {
    const step = STEPS[event.key];
    if (!step) return;
    event.preventDefault();
    const by = event.shiftKey ? 10 : 1;
    place({ ...position, x: position.x + step[0] * by, y: position.y + step[1] * by });
  };

  const title = (
    <EditableText className="beats-title" value={record.title} label={`Title of ${name}`} placeholder="Untitled beat" autoFocus={focus}
      onCommit={(change) => edit(() => editBeat(app.session.doc, record.id, ({ title }) => ({ title: change(title).trim().slice(0, 160) })))} />
  );
  const text = (
    <SynopsisField className="beats-text" value={record.text} label={`Text of ${name}`} placeholder="What happens" maxLength={20000} {...(board ? {} : { rest: "" })}
      onCommit={(change) => edit(() => editBeat(app.session.doc, record.id, ({ text }) => ({ text: change(text) })))} />
  );
  const remove = (
    <button type="button" className="icon-button beats-remove" aria-label={`Remove ${name}`} title="Remove this beat" disabled={readOnly}
      onClick={(event) => {
        const card = event.currentTarget.closest("[data-beat-id]")!, next = card.nextElementSibling ?? card.previousElementSibling;
        if (!edit(() => removeBeat(app.session.doc, record.id))) return;
        (next as HTMLElement | null)?.focus();
        app.toast("Beat removed. Undo brings it back.");
      }}>×</button>
  );
  const source = sourced ? (
    <button type="button" className="icon-button beats-note" aria-label={`Note behind ${name}`} title="Show the note this came from" onClick={() => arriveAt("brainstorm", record.noteId!)}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 1.5h8v6L7.5 10.5H2zM10 7.5H7.5v3M4 4h4M4 6.2h2.5" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" strokeLinecap="round" /></svg>
    </button>
  ) : null;
  const synopsis = linked && !readOnly && bare.has(linked.sceneId) && beatSynopsis(record) ? (
    <button type="button" className="beats-synopsis" title={`Fill the empty synopsis of ${linked.heading || "this scene"} with this beat`} onClick={(event) => {
      app.flushPending();
      if (!edit(() => { beatToSynopsis(app.session.doc, record.id); return true; })) return;
      // The button goes away with the empty synopsis.
      event.currentTarget.closest<HTMLElement>("[data-beat-id]")?.focus();
      app.toast("Added to the scene as its synopsis.", "success");
    }}>Use as synopsis</button>
  ) : null;
  const links = (
    <>
      <LaneField name={name} position={position} disabled={readOnly} onCommit={(lane) => place({ ...position, lane })} />
      <span className="beats-scene">
        <select className="beats-scene-select" aria-label={`Scene for ${name}`} title={linked?.heading ?? "Link to a scene"} value={position.sceneId ?? ""} disabled={readOnly}
          onChange={(event) => place({ ...position, sceneId: event.target.value || undefined })}>
          <option value="">No scene</option>
          {position.sceneId && !linked ? <option value={position.sceneId} disabled>The linked scene is gone</option> : null}
          {scenes.map((scene, i) => <option key={scene.sceneId} value={scene.sceneId}>{scene.number ?? i + 1}. {scene.heading || "Untitled scene"}</option>)}
        </select>
        {linked ? <button type="button" className="icon-button beats-go" aria-label="Go to linked scene" title="Show the scene in the script" onClick={() => revealScene(linked.headingId)}>→</button> : null}
      </span>
    </>
  );
  if (!board) return <div className="beats-row" role="group" tabIndex={-1} aria-label={name} data-beat-id={record.id}>{title}{text}{synopsis}{links}<span className="beats-end">{source}{remove}</span></div>;
  return (
    <article className={`beats-card ${moving ? "moving" : ""}`} aria-label={name} data-beat-id={record.id} tabIndex={-1}
      style={{ left: `${(moving ?? position).x}px`, top: `${(moving ?? position).y}px` }} {...dragging}>
      <header className="beats-head">
        <button type="button" className="beats-move" disabled={readOnly} aria-label={`Move beat ${name}`} title="Drag, or press an arrow key. Shift moves it farther." onKeyDown={nudge}>
          <svg width="8" height="12" viewBox="0 0 8 12" aria-hidden="true"><path d="M2 2h.01M6 2h.01M2 6h.01M6 6h.01M2 10h.01M6 10h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        </button>
        {title}
      </header>
      <div className="beats-body">{text}</div>
      <footer className="beats-foot">{links}{synopsis}</footer>
      {/* Drawn in the top right corner. Last here, so Tab goes from the title to the text and not to ×. */}
      <span className="beats-corner">{source}{remove}</span>
    </article>
  );
});

export function BeatsView() {
  const version = useDocVersion();
  const session = useSession();
  const { readOnly } = useSessionState();
  const script = useScript(200);
  const [mode, setMode] = useSetting<"board" | "list">(MODE_SETTING, "board");
  const [zoom, setZoom] = useKept("beats.zoom", 1);
  const [filter, setFilter] = useState("");
  const [focusId, setFocusId] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), main = useRef<HTMLDivElement>(null);
  const board = mode !== "list";
  const scrollRef = useKeptScroll("beats.board", scroll);
  const scenes = useMemo(() => scenesOf(writtenScript(script).paragraphs), [script]);
  const bare = useMemo(() => new Set(scenes.filter((scene) => synopsisIsEmpty(script.paragraphs, scene)).map((scene) => scene.sceneId)), [scenes, script]);
  const all = useMemo(() => beatsInOrder(session.doc).map((record, index) => ({ record, index, stored: session.doc.meta.get(CANVAS_PREFIX + record.id), sourced: !!record.noteId && session.doc.meta.has(RECORD_PREFIX + record.noteId) })), [session, version]);
  const query = filter.trim().toLowerCase();
  const items = query ? all.filter(({ record, stored }) => `${record.title} ${record.text} ${placement(stored).lane}`.toLowerCase().includes(query)) : all;
  useEffect(() => setFilter(""), [session]);
  useEffect(() => {
    if (!focusId) return;
    const timer = setTimeout(() => setFocusId(null), 1500);
    return () => clearTimeout(timer);
  }, [focusId]);

  // Opened from the note a beat came from: bring the beat into view and put the keyboard on it.
  const arrival = useArrival("beats");
  useEffect(() => {
    const beat = arrival && main.current?.querySelector<HTMLElement>(`[data-beat-id="${CSS.escape(arrival)}"]`);
    if (!beat) return;
    beat.scrollIntoView({ block: "center", inline: "center" });
    beat.focus({ preventScroll: true });
  }, [arrival]);
  useArrivalFocus(board ? scroll : list);

  const add = useCallback((spot?: { x: number; y: number }) => {
    app.flushPending();
    const { doc } = app.session, view = scroll.current;
    const corner = board && view ? { x: view.scrollLeft / zoom, y: view.scrollTop / zoom } : undefined;
    const id = edit(() => createBeat(doc, spot ?? freeSpot(takenSpots(doc), corner, corner && view!.clientWidth / zoom)));
    if (!id) return;
    setFilter("");
    setFocusId(id);
  }, [board, zoom]);
  const addAt = (event: MouseEvent<HTMLElement>) => {
    if (readOnly || (event.target as HTMLElement).closest(".beats-card, .beats-empty")) return;
    const surface = event.currentTarget.getBoundingClientRect();
    // The click lands on the new card's title.
    add({ x: (event.clientX - surface.left) / zoom - 40, y: (event.clientY - surface.top) / zoom - 16 });
  };

  const beats = items.map(({ record, index, stored, sourced }) => (
    <Beat key={session.id + record.id} record={record} stored={stored} index={index} board={board} zoom={board ? zoom : 1} scenes={scenes} bare={bare} sourced={sourced} readOnly={readOnly} focus={focusId === record.id} />
  ));
  const empty = items.length ? null : (
    <div className="beats-empty">
      <p>{all.length ? "No beats match." : readOnly ? "This script has no beats." : board ? "Double-click the board to add a beat." : "Add a beat to start the list."}</p>
      {all.length || readOnly ? null : <button type="button" className="button" onClick={() => add()}>New beat</button>}
    </div>
  );
  return (
    <section className="beats" aria-label="Beats">
      <PlanHeader count={query ? `${items.length} of ${all.length} beats` : `${all.length} ${all.length === 1 ? "beat" : "beats"}`}>
        {all.length ? <input type="search" className="input beats-filter" aria-label="Filter beats" placeholder="Filter beats" value={filter} onChange={(event) => setFilter(event.target.value)} /> : null}
        {board && all.length ? (
          <select className="input beats-zoom" aria-label="Board zoom" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
            {ZOOMS.map((level) => <option key={level} value={level}>{Math.round(level * 100)}%</option>)}
          </select>
        ) : null}
        <div className="segmented" role="group" aria-label="Show beats as">
          <button type="button" className={board ? "on" : ""} aria-pressed={board} onClick={() => setMode("board")}>Board</button>
          <button type="button" className={board ? "" : "on"} aria-pressed={!board} onClick={() => setMode("list")}>List</button>
        </div>
        {all.length ? <button type="button" className="button" disabled={readOnly} onClick={() => add()}>New beat</button> : null}
      </PlanHeader>
      <ReadOnlyNotice />
      <PlanningNotice />
      <div className="beats-main" ref={main}>
        {board ? (
          <div key="board" className="beats-scroll" tabIndex={-1} ref={scrollRef}>
            <div className="beats-surface" style={{ width: `${BOARD.width * zoom}px`, height: `${BOARD.height * zoom}px` }} onDoubleClick={addAt}>
              <div className="beats-plane" style={{ transform: `scale(${zoom})` }}>{beats}</div>
            </div>
          </div>
        ) : <div key="list" className="beats-list" tabIndex={-1} ref={list}>{beats}</div>}
        {empty}
      </div>
    </section>
  );
}

export default BeatsView;
