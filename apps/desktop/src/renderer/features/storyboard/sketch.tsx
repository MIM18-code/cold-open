import { useEffect, useImperativeHandle, useRef, useState, type PointerEvent } from "react";
import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { messageBox } from "../../core/platform.ts";
import type { DocumentSession } from "../../core/session.ts";
import { edited } from "../rewrite/drafts.ts";
import { fit, HEIGHT, picture, WIDTH } from "./art.ts";
import { setArt, type Shot } from "./model.ts";

type Point = { x: number; y: number };
type Stroke = { color: string; points: Point[] };
interface SketchProps { session: DocumentSession; shot: Shot }

function line(canvas: HTMLCanvasElement, a: Point, b: Point, color: string) {
  const ctx = canvas.getContext("2d")!;
  ctx.strokeStyle = color;
  ctx.lineWidth = color === "#ffffff" ? 26 : 4;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
}

export function Sketch({ props: { session, shot }, close, dismissRef }: ModalProps<SketchProps>) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(!shot.image);
  const [problem, setProblem] = useState("");
  const [color, setColor] = useState("#1b1d1f");
  const base = useRef<ImageBitmap | undefined>(undefined);
  const current = useRef<{ pointer: number; stroke: Stroke } | null>(null);
  const strokes = useRef<Stroke[]>([]);
  const [count, setCount] = useState(0);
  const [clear, setClear] = useState(false);

  function redraw() {
    const el = canvas.current!;
    fit(el, clear ? undefined : base.current);
    for (const { color, points } of strokes.current) {
      points.forEach((point, i) => line(el, points[i - 1] ?? point, point, color));
    }
  }

  useEffect(() => {
    let active = true;
    if (!shot.image) fit(canvas.current!);
    else {
      const binary = Uint8Array.from(atob(shot.image.split(",")[1]!), c => c.charCodeAt(0));
      void createImageBitmap(new Blob([binary], { type: "image/jpeg" })).then(image => {
        if (!active) { image.close(); return; }
        base.current = image;
        fit(canvas.current!, image);
        setReady(true);
      }, () => { if (active) setProblem("The picture could not be opened. Choose a different one."); });
    }
    return () => { active = false; base.current?.close(); };
  }, [shot.image]);

  const asking = useRef(false);
  /** False when the writer keeps the drawing open. */
  async function mayClose(): Promise<boolean> {
    if (asking.current) return false;
    const drawn = strokes.current.length || current.current;
    if (!drawn && !(clear && shot.image)) return true;
    asking.current = true;
    try {
      const answer = await messageBox({ type: "warning", defaultId: 0, cancelId: 0,
        ...(drawn ? { message: "Discard this drawing?", buttons: ["Keep Editing", "Discard"] }
          : { message: "Close without removing the picture?", buttons: ["Go Back", "Close"] }) });
      return answer === 1;
    } catch (error) { setProblem(errorMessage(error)); return false; }
    finally { asking.current = false; }
  }
  const requestClose = async () => { if (await mayClose()) close(); };
  useImperativeHandle(dismissRef, () => requestClose);
  // Closing the window or quitting would lose the drawing too.
  useEffect(() => {
    app.closeGuard = mayClose;
    return () => { if (app.closeGuard === mayClose) app.closeGuard = null; };
  });

  function mark(event: PointerEvent<HTMLCanvasElement>) {
    if (!current.current || current.current.pointer !== event.pointerId) return;
    const el = event.currentTarget, bounds = el.getBoundingClientRect();
    const point = { x: (event.clientX - bounds.left) * WIDTH / bounds.width, y: (event.clientY - bounds.top) * HEIGHT / bounds.height };
    const { points, color } = current.current.stroke;
    line(el, points.at(-1) ?? point, point, color);
    points.push(point);
  }
  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (!current.current || current.current.pointer !== event.pointerId) return;
    strokes.current.push(current.current.stroke);
    current.current = null;
    setCount(strokes.current.length);
  }
  function save() {
    try {
      if (app.session !== session) throw new Error("The open script changed. This drawing was not applied.");
      const image = count ? picture(canvas.current!) : "";
      edited(session, () => setArt(session.doc, shot.id, image, shot.image, session));
      close();
    } catch (error) { setProblem(errorMessage(error)); }
  }
  return <div className="shot-sketch">
    <div className="shot-row">
      <div className="segmented" role="group" aria-label="Drawing tool">
        {Object.entries({ Ink: "#1b1d1f", Red: "#ad3223", Eraser: "#ffffff" }).map(([name, value]) =>
          <button className={value === color ? "on" : ""} key={name} aria-pressed={value === color} onClick={() => setColor(value)}>{name}</button>)}
      </div>
      <button className="button" disabled={!count} onClick={() => { strokes.current.pop(); setCount(strokes.current.length); redraw(); }}>Undo stroke</button>
      <button className="button" disabled={!ready || !(count || shot.image)} onClick={() => {
        strokes.current = []; setCount(0); setClear(true); fit(canvas.current!);
      }}>Clear</button>
    </div>
    <canvas width={WIDTH} height={HEIGHT} ref={canvas} aria-label="Draw the shot" onPointerDown={event => {
      if (!ready || current.current || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      current.current = { pointer: event.pointerId, stroke: { color, points: [] } };
      mark(event);
    }} onPointerMove={mark} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
    {problem && <div role="alert">{problem}</div>}
    <div className="modal-actions">
      <button className="button" onClick={requestClose}>Cancel</button>
      <button className="button primary" disabled={!ready || !(count || (clear && shot.image))} onClick={save}>
        {count || !clear ? "Use drawing" : "Remove picture"}
      </button>
    </div>
  </div>;
}
