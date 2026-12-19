// Reference script: a second script open read-only in the right panel, to read beside the one being written and
// copy from. It is drawn with its own element layout, has a scene jump menu, and Copy puts the selection on the
// clipboard the way the editor does, so Paste in the script keeps every element type. Compare Drafts is separate.
import type { Paragraph, Run } from "@screenplay/engine";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

import { app, type Feature } from "../../core/app.ts";
import { CLIPBOARD_TYPE } from "../editor/clipboard.ts";
import { copySelection, referenceCss, type TextPoint } from "./model.ts";
import { cancelReference, chooseReference, clearReferenceError, closeReference, dropReference, referenceStore, type Reference } from "./store.ts";
import "./reference.css";

const PANEL_ID = "reference";

function RunText({ run }: { run: Run }) {
  let node: ReactNode = run.text;
  if (run.allCaps) node = <span className="reference-allcaps">{node}</span>;
  if (run.strikeout) node = <s>{node}</s>;
  if (run.underline) node = <u>{node}</u>;
  if (run.italic) node = <em>{node}</em>;
  if (run.bold) node = <strong>{node}</strong>;
  if (run.note) node = <span className="reference-note">{node}</span>;
  return <>{node}</>;
}

function ParagraphView({ paragraph, index }: { paragraph: Paragraph; index: number }) {
  const align = paragraph.alignment?.toLowerCase();
  return <p
    className={`reference-p reference-t-${paragraph.type}`}
    data-ref-index={index}
    data-scene-number={paragraph.type === "sceneHeading" && paragraph.sceneNumber ? paragraph.sceneNumber : undefined}
    style={align === "center" || align === "right" ? { textAlign: align } : undefined}
  >{paragraph.runs.map((run, i) => <RunText key={i} run={run} />)}</p>;
}

/** The whole script, with dual-dialogue blocks in two columns. Drawn once per file. */
const ScriptText = memo(function ScriptText({ reference }: { reference: Reference }) {
  const nodes: ReactNode[] = [];
  const paragraphs = reference.script.paragraphs;
  for (let i = 0; i < paragraphs.length;) {
    const first = paragraphs[i]!;
    if (!first.dual) {
      nodes.push(<ParagraphView key={i} paragraph={first} index={i} />);
      i++;
      continue;
    }
    const start = i;
    while (i < paragraphs.length && paragraphs[i]!.dual?.block === first.dual.block) i++;
    const group = paragraphs.slice(start, i).map((paragraph, k) => ({ paragraph, index: start + k }));
    nodes.push(<div key={start} className="reference-dual">{([1, 2] as const).map((side) => (
      <div key={side} className="reference-column">
        {group.filter(({ paragraph }) => paragraph.dual!.side === side).map(({ paragraph, index }) => <ParagraphView key={index} paragraph={paragraph} index={index} />)}
      </div>
    ))}</div>);
  }
  return <div className="reference-text">{nodes}</div>;
});

/** Characters from the start of a paragraph element to a point inside it (CSS capitals don't count). */
function offsetIn(element: HTMLElement, node: Node, offset: number): number {
  const range = document.createRange();
  range.selectNodeContents(element);
  range.setEnd(node, offset);
  return range.toString().length;
}

/**
 * The selection as script positions, or null unless it starts and ends inside `root`. A selection running on into
 * the editor or a field is someone else's to copy.
 */
export function selectionPoints(root: HTMLElement): { from: TextPoint; to: TextPoint } | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  let from: TextPoint | null = null, to: TextPoint | null = null;
  for (const element of root.querySelectorAll<HTMLElement>("[data-ref-index]")) {
    if (!range.intersectsNode(element)) continue;
    const index = Number(element.dataset.refIndex);
    const start = element.contains(range.startContainer) ? offsetIn(element, range.startContainer, range.startOffset) : 0;
    const end = element.contains(range.endContainer) ? offsetIn(element, range.endContainer, range.endOffset) : Infinity;
    if (!from || index < from.index) from = { index, offset: start };
    if (!to || index > to.index) to = { index, offset: end };
  }
  return from && to ? { from, to } : null;
}

function ReferencePanel() {
  const state = useSyncExternalStore(referenceStore.subscribe, referenceStore.get);
  const { reference, error, loading, scene: current } = state;
  const busy = !!loading;
  const [dragging, setDragging] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const textRoot = useRef<HTMLDivElement>(null);
  const css = useMemo(() => reference ? referenceCss(reference.script) : "", [reference]);

  // Come back to the same place after another panel was shown.
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = referenceStore.get().scrollTop;
  }, [reference]);

  // Copy from the panel (Edit > Copy, Cmd+C, the context menu): the editor's own clipboard formats. Only a copy
  // aimed at the panel with the whole selection in the reference text; any other copy goes on as it would.
  useEffect(() => {
    if (!reference) return;
    const onCopy = (event: ClipboardEvent) => {
      const root = textRoot.current;
      if (event.defaultPrevented || !root || !event.clipboardData) return;
      if (!(event.target instanceof Node) || !panel.current?.contains(event.target)) return;
      const points = selectionPoints(root);
      if (!points) return;
      const data = copySelection(reference.script.paragraphs, points.from, points.to);
      if (!data) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", data.text);
      event.clipboardData.setData(CLIPBOARD_TYPE, data.json);
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [reference]);

  const headings = useRef<HTMLElement[]>([]);
  useEffect(() => {
    headings.current = reference ? reference.scenes.map((s) => textRoot.current?.querySelector<HTMLElement>(`[data-ref-index="${s.index}"]`)).filter((e): e is HTMLElement => !!e) : [];
  }, [reference]);

  // A jump keeps its scene in the menu until the writer scrolls: a short last scene can't scroll to the top, and
  // the heading above it would otherwise take over. The scene and the pin live in the store, so they outlast a
  // switch to another panel and back.
  const frame = useRef(0);
  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const scroll = scroller.current;
      if (!scroll) return;
      referenceStore.rememberScroll(scroll.scrollTop);
      const { pinnedTop } = referenceStore.get();
      if (pinnedTop !== null && Math.abs(scroll.scrollTop - pinnedTop) <= 1) return;
      const atBottom = scroll.scrollTop > 0 && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 2;
      const top = scroll.scrollTop + 8;
      let at = 0;
      headings.current.forEach((heading, i) => { if (heading.offsetTop <= top) at = i; });
      referenceStore.showScene(atBottom ? Math.max(0, headings.current.length - 1) : at, null);
    });
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const jump = (scene: number) => {
    const heading = headings.current[scene];
    const scroll = scroller.current;
    if (!heading || !scroll) return;
    scroll.scrollTop = heading.offsetTop - 4;
    referenceStore.rememberScroll(scroll.scrollTop);
    referenceStore.showScene(scene, scroll.scrollTop);
  };

  const onDragOver = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    setDragging(true);
  };
  const onDrop = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) void dropReference(file);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // Select All inside the panel selects the reference script, not the whole window.
    if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a" && textRoot.current) {
      event.preventDefault();
      document.getSelection()?.selectAllChildren(textRoot.current);
    }
  };

  return <div
    ref={panel}
    className={`reference ${dragging ? "reference-dropping" : ""}`}
    onKeyDown={onKeyDown}
    onDragOver={onDragOver}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={onDrop}
  >
    {reference ? <>
      <div className="reference-head">
        <div className="reference-file">
          <strong title={reference.name}>{reference.name}</strong>
          <span className="reference-badge" title="Cold Open never saves this file.">Read-only</span>
        </div>
        <div className="reference-actions">
          <button className="button" disabled={busy} onClick={() => void chooseReference()}>Choose another…</button>
          <button className="button" onClick={() => { closeReference(); app.togglePanel(PANEL_ID, false); }}>Close</button>
        </div>
      </div>
      {reference.scenes.length ? <div className="reference-jump">
        <select aria-label="Jump to scene" value={current} onChange={(event) => jump(Number(event.target.value))}>
          {reference.scenes.map((scene, i) => <option key={scene.index} value={i}>{scene.label}</option>)}
        </select>
      </div> : null}
      {loading ? <Loading text={loading} /> : null}
      {error ? <div className="reference-error" role="alert">
        <span>{error}</span>
        <button className="button" type="button" onClick={clearReferenceError}>Dismiss</button>
      </div> : null}
      <style>{css}</style>
      <div ref={scroller} className="reference-scroll" onScroll={onScroll}>
        <div ref={textRoot} className="reference-page" tabIndex={0} role="document" aria-label={`Reference script ${reference.name}`}>
          <ScriptText reference={reference} />
        </div>
      </div>
    </> : loading ? <div className="reference-empty"><Loading text={loading} /></div> : <div className="reference-empty">
      <p>Open another script here to read and copy from while you write.</p>
      <button className="button primary" disabled={busy} onClick={() => void chooseReference()}>Open script…</button>
      <p className="reference-drop-note">Or drop an .fdx, .fountain, .screenplay, .spmd or .txt file here. It opens read-only and is never saved.</p>
      {error ? <div className="reference-error" role="alert">{error}</div> : null}
    </div>}
  </div>;
}

/** An open in progress, with Cancel, which drops whatever it reads. */
function Loading({ text }: { text: string }) {
  return <div className="reference-loading" role="status">
    <span>{text}</span>
    <button className="button" onClick={cancelReference}>Cancel</button>
  </div>;
}

const feature: Feature = {
  id: "reference",
  panels: [{ id: PANEL_ID, title: "Reference", side: "right", order: 15, component: ReferencePanel }],
  commands: [
    {
      id: "reference.open", label: "Open Reference Script…", menu: "File", group: "reference",
      run: async (a) => {
        const opened = await chooseReference();
        if (opened || referenceStore.get().reference || referenceStore.get().error) {
          a.setFocusMode(false);
          a.togglePanel(PANEL_ID, true);
        }
      },
    },
    {
      id: "reference.close", label: "Close Reference Script", menu: "File", group: "reference",
      enabled: () => { const { reference, loading } = referenceStore.get(); return !!reference || !!loading; },
      run: (a) => { closeReference(); if (a.ui.rightPanel === PANEL_ID) a.togglePanel(PANEL_ID, false); },
    },
  ],
  activate(a) {
    // Only refresh the native menu when Close Reference Script's enabled state changes, not on every scene scroll.
    const canClose = () => { const s = referenceStore.get(); return !!s.reference || !!s.loading; };
    let enabled = canClose();
    return referenceStore.subscribe(() => {
      const next = canClose();
      if (next !== enabled) { enabled = next; a.refreshMenu(); }
    });
  },
};

export default feature;
