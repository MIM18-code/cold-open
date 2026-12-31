// The Script view: a sheet of paper drawn with the script's own geometry (its FDX element settings and page
// margins, and the paper size chosen for printing, as printing resolves them), the find bar and the SmartType
// popup. The ProseMirror view inside is owned by an EditorController.
import { DUAL_COLUMN, MARKS, dualElement, paragraphOverrides, resolveLayout, plainText, returnKeyFlow, storedFdx, type ElementType, type Mark, type Marks, type Pagination } from "@screenplay/engine";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";

import { app } from "../../core/app.ts";
import { fileName, type DocumentSession } from "../../core/session.ts";
import { useApp, useDocVersion, useEditor, useSession, useSessionState, useSetting, useScript } from "../../core/hooks.ts";
import { takeReveal } from "../../core/reveal.ts";
import { PageRoomContext } from "../../shell/PageRoomContext.ts";
import { pageFit, readablePageRoom } from "../../shell/page-room.ts";
import { formatAccelerator } from "../../shell/Shell.tsx";
import { SETTINGS, printOptions, readPrintSettings } from "../print/options.ts";
import { EditorController } from "./controller.ts";
import { watchGroupLayout } from "./group-view.ts";
import { find } from "./find.ts";
import { BeforeChange, PlaceKeeper, readableBottom, type Place } from "./place.ts";
import type { Held } from "./positions.ts";
import type { SearchScope } from "./search-scope.ts";
import { ELEMENT_LABELS, ELEMENT_SHORTCUTS, typedText, writingTip } from "./rules.ts";

export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

type Layout = Pagination["layout"];

const inches = (value: number) => String(Math.round(value * 1e4) / 1e4);

/**
 * Per-element CSS from a resolved layout: margins in inches from the paper edge, the first line's hang, blank
 * lines above, line spacing, caps, alignment and style.
 */
export function layoutCss(layout: Layout): string {
  const rules: string[] = [];
  for (const [type, element] of Object.entries(layout.elements) as [ElementType, Layout["elements"][ElementType]][]) {
    rules.push(`.editor-t-${type} {
      --editor-left: ${element.left};
      margin-left: calc(var(--editor-in) * var(--editor-left));
      width: calc(var(--editor-in) * var(--editor-width, ${element.right - element.left}));
      margin-top: calc(var(--editor-line) * var(--editor-before, ${element.spaceBefore}));
      text-align: ${element.align};
      text-indent: calc(var(--editor-in) * var(--editor-first, ${element.firstIndent ?? 0}));
      line-height: calc(var(--editor-line) * var(--editor-spacing, ${element.spacing ?? 1}));
      ${element.caps ? "text-transform: uppercase;" : ""}
      ${element.bold ? "font-weight: bold;" : ""}
      ${element.italic ? "font-style: italic;" : ""}
      ${element.underline ? "text-decoration: underline;" : ""}
    }
    .editor-t-${type} > .editor-pagebreak-inline { margin-left: calc(var(--editor-in) * -1 * var(--editor-left)); text-indent: 0; }`);
    // Dual dialogue: the same indents squeezed into each column, as pagination does. Each line keeps its column's
    // full width, so a highlight behind a speech is one even band.
    for (const side of [1, 2] as const) {
      const dual = dualElement(element, side), origin = DUAL_COLUMN.left[side - 1]!;
      const indent = dual.left - origin, outdent = Math.min(0, indent);
      rules.push(`.editor-dual .editor-column-${side} .editor-t-${type} {
        --editor-left: ${inches(origin + outdent)};
        margin-left: calc(var(--editor-in) * ${inches(outdent)});
        padding-left: calc(var(--editor-in) * ${inches(indent - outdent)});
        padding-right: calc(var(--editor-in) * ${inches(origin + DUAL_COLUMN.width - dual.right)});
      }
      .editor-column-${side} .editor-t-${type} > .editor-pagebreak-inline { margin-left: calc(var(--editor-in) * ${inches(-dual.left)}); }`);
    }
  }
  const cue = layout.elements.character;
  rules.push(`.editor-scene-bottom { width: calc(var(--editor-in) * ${layout.elements.transition.right}); text-align: right; }
    .editor-scene-top { padding-left: calc(var(--editor-in) * ${layout.elements.action.left}); }`);
  rules.push(`.editor-pagebreak-more, .editor-pagebreak-contd { padding-left: calc(var(--editor-in) * ${cue.left}); }`);
  // A name at the left margin does not move for its automatic (CONT'D), which printing never wraps either.
  if (cue.align === "left") rules.push(".editor-t-character[data-continued]::after { position: absolute; }");
  return rules.join("\n");
}

/**
 * The open script's layout as printing resolves it, so the screen matches the printed page. Re-read when the FDX
 * data or the paper setting changes, not on every keystroke.
 */
function useScriptLayout(): Layout {
  const session = useSession();
  const fdx = useSyncExternalStore((onChange) => {
    const meta = session.doc.meta;
    const observer = (event: { keysChanged: Set<string> }) => event.keysChanged.has("fdx") && onChange();
    meta.observe(observer);
    return () => meta.unobserve(observer);
    // The guarded read: the value is shared, and a wrong-shaped one would throw here, in the editor's render.
  }, () => storedFdx(session.doc));
  const [paper] = useSetting(SETTINGS.paper, "letter");
  return useMemo(() => resolveLayout(printOptions({ titlePage: [], paragraphs: [], ...(fdx ? { fdx } : {}) }, readPrintSettings({ [SETTINGS.paper]: paper }))), [fdx, paper]);
}

const viewPositions = new WeakMap<DocumentSession, { selection: Held | null; place: Place | null }>();

export function ScriptView() {
  const mount = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const keeper = useRef<PlaceKeeper>(null), held = useRef<Place>(null);
  const [zoom] = useSetting("editor.zoom", 1);
  const [zoomMode] = useSetting<"fit" | "fixed">("editor.zoomMode", "fit");
  const [typewriter] = useSetting("editor.typewriter", false);
  const [continuous] = useSetting("editor.continuous", false);
  const layout = useScriptLayout();
  const css = useMemo(() => layoutCss(layout), [layout]);
  const fit = useFitZoom(scroller, layout, zoomMode === "fit", keeper);
  // Fixed zoom is an explicit readability choice; fit mode alone follows sidebar/window width.
  const page = zoomMode === "fit" ? fit : { zoom, left: 0, right: 0 };
  // Anything that can move or rewrap the lines of the script.
  const look = useMemo(() => ({ css, zoom: page.zoom, continuous }), [css, page.zoom, continuous]);
  const [controller, setController] = useState<EditorController | null>(null);

  // Pagination can finish in another view. Remember where the caret was on screen
  // before the sheet detaches, but keep the scroll position if the writer scrolled away.
  useLayoutEffect(() => {
    if (!controller) return;
    return () => { viewPositions.set(controller.session, { selection: controller.hold(), place: keeper.current?.find() ?? null }); };
  }, [controller]);

  useEffect(() => {
    const editor = new EditorController(mount.current!, app.session, {
      // Handle cross-feature shortcuts before ProseMirror consumes modified Enter/Tab.
      commands: () => app.commands,
      activePanel: () => app.ui.rightPanel,
    });
    keeper.current = new PlaceKeeper(editor.view, scroller.current!);
    setController(editor);
    app.setEditor(editor);
    const saved = viewPositions.get(editor.session);
    editor.restore(saved?.selection);
    // A jump from another view (revealScene) replaces the place the writer left.
    const target = takeReveal(editor.session);
    if (target) editor.revealParagraph(target.paragraphId, { select: true, ...(target.offset === undefined ? {} : { offset: target.offset }) });
    editor.focus();
    const selection = editor.view.state.selection;
    const restore = requestAnimationFrame(() => {
      if (target) {
        if (editor.currentParagraphId() === target.paragraphId) editor.revealParagraph(target.paragraphId);
        return;
      }
      if (saved?.place && editor.view.state.selection === selection) keeper.current?.restore(saved.place);
    });
    return () => {
      cancelAnimationFrame(restore);
      if (app.editor === editor) app.setEditor(null);
      editor.destroy();
    };
  }, []);

  useLayoutEffect(() => {
    const stop = watchGroupLayout(mount.current!);
    if (held.current) keeper.current?.restore(held.current);
    held.current = null;
    return stop;
  }, [look]);

  useEffect(() => {
    if (find.state.open) find.refresh();
  }, [controller]);

  useEffect(() => {
    if (!controller || !typewriter) return;
    let frame = 0;
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const scroll = scroller.current;
        if (!scroll || !controller.view.hasFocus()) return;
        const caret = controller.view.coordsAtPos(controller.view.state.selection.head);
        const desired = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.45;
        if (Math.abs(caret.top - desired) > 2) scroll.scrollTop += caret.top - desired;
      });
    };
    const off = controller.onSelectionChange(follow);
    follow();
    return () => { off(); cancelAnimationFrame(frame); };
  }, [controller, typewriter]);

  const { readOnly, opening } = useSessionState();
  // A script takes no keyboard while its file is read, so the focus on mount did nothing. Give it the caret once it can.
  const waited = useRef(false);
  useEffect(() => {
    if (opening) waited.current = true;
    if (opening || !waited.current || !controller) return;
    waited.current = false;
    const frame = requestAnimationFrame(() => {
      const now = document.activeElement;
      if (!app.ui.modal && !app.ui.paletteOpen && (!now || now === document.body)) controller.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [opening, controller]);
  const style = {
    "--editor-zoom": String(page.zoom),
    "--editor-trim-left": String(page.left),
    "--editor-trim-right": String(page.right),
    "--editor-paper-width": String(layout.page.width),
    "--editor-paper-height": String(layout.page.height),
    "--editor-top": String(layout.page.top),
    "--editor-bottom": String(layout.page.bottom),
    "--editor-cpi": String(layout.page.charsPerInch),
  } as CSSProperties;
  return (
    <div className="editor-view" style={style}>
      <BeforeChange look={look} run={() => { held.current = keeper.current?.find() ?? null; }} />
      <style>{css}</style>
      <FindBar />
      {opening ? <div className="editor-banner" role="status">Opening {fileName(opening)}…</div>
        : readOnly ? <div className="editor-banner" role="status">Read-only. You can follow this script but not change it.</div> : null}
      <div ref={scroller} className={`editor-scroll ${typewriter ? "editor-typewriter" : ""}`} onMouseDown={(event) => {
        // Clicks on the desk around the paper put the caret back in the script.
        if (event.target === event.currentTarget) (event.preventDefault(), controller?.focus());
      }}>
        <FirstRunHint key={app.session.id} />
        <div className="editor-frame">
          <div className="editor-sheet">
            <div ref={mount} className="editor-mount" />
          </div>
        </div>
      </div>
      {controller ? <SmartTypePopup controller={controller} /> : null}
    </div>
  );
}

/** Fit the scrolling area, allowing horizontal scrolling below the readable width. */
function useFitZoom(scroller: RefObject<HTMLDivElement | null>, layout: Layout, enabled: boolean, keeper: RefObject<PlaceKeeper | null>) {
  const [fit, setFit] = useState({ zoom: 1, left: 0, right: 0 });
  const reportPageRoom = useContext(PageRoomContext);
  const script = useScript();
  const [left, right] = useMemo(() => {
    const elements = Object.values(layout.elements);
    let min = Math.min(...elements.map(e => e.left + Math.min(0, e.firstIndent ?? 0)));
    let max = Math.max(...elements.map(e => e.right));
    for (const p of script.paragraphs) if (p.fdx?.attrs) {
      const e = { ...layout.elements[p.type], ...paragraphOverrides(p) };
      min = Math.min(min, e.left + Math.min(0, e.firstIndent ?? 0));
      max = Math.max(max, e.right);
    }
    return [min - 0.08, max + 0.12] as const;
  }, [layout, script]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const gutters = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const scrollbar = element.offsetWidth - element.clientWidth;
      reportPageRoom(enabled ? readablePageRoom(layout.page.width, gutters + scrollbar, left, right) : 0);
      const next = pageFit(element.clientWidth - gutters, layout.page.width, left, right);
      setFit((now) => now.zoom === next.zoom && now.left === next.left && now.right === next.right ? now : next);
    };
    measure();
    const observer = new ResizeObserver(() => {
      // Before this frame is painted, so the page never shows at its old size in the new width.
      flushSync(measure);
      keeper.current?.resized();
    });
    observer.observe(element);
    return () => { observer.disconnect(); reportPageRoom(0); };
  }, [scroller, layout, left, right, enabled, reportPageRoom, keeper]);
  return fit;
}

/** Stop observing the document after the first exchange or immediately for existing scripts. */
function FirstRunHint() {
  const [finished, setFinished] = useState(false);
  const { readOnly } = useSessionState();
  return finished || readOnly ? null : <StartWriting onFinish={() => setFinished(true)} />;
}

function StartWriting({ onFinish }: { onFinish(): void }) {
  useDocVersion();
  const paragraphs = app.session.doc.paragraphs();
  const empty = paragraphs.length === 1 && !plainText(paragraphs[0]!.runs);
  const [startedBlank] = useState(empty);
  const [tips, setTips] = useSetting("editor.writingTips", true);
  const finished = !startedBlank || (!empty && !tips) || paragraphs.length > 8 ||
    paragraphs.some((p) => p.type === "dialogue" && plainText(p.runs).trim());
  useEffect(() => {
    if (finished) onFinish();
  }, [finished, onFinish]);
  if (finished) return null;
  // A blank page is left blank. The page shows an example heading, and the Scenes sidebar lists recent scripts.
  return empty ? null : <WritingTip hide={() => setTips(false)} />;
}

function WritingTip({ hide }: { hide(): void }) {
  const editor = useEditor();
  const [next] = useSetting<Partial<Record<ElementType, ElementType>>>("editor.nextElement", {});
  const script = app.session.script();
  const last = script.paragraphs.at(-1);
  const length = last ? plainText(last.runs).length : 0;
  const atEnd = useSyncExternalStore((listener) => editor?.onSelectionChange(listener) ?? (() => {}), () => {
    const cursor = editor?.getSelection();
    return !!last && !!cursor && cursor.head.paragraphId === last.id && cursor.head.offset === length &&
      cursor.anchor.paragraphId === last.id && cursor.anchor.offset === length;
  });
  if (!last || !atEnd) return null;
  const tip = writingTip(last.type, !length, { ...returnKeyFlow(script), ...next });
  return tip && <div className="editor-hint" onMouseDown={(event) => event.preventDefault()}>
    <span role="status">{tip}</span>
    <button className="link-button" title="Turn tips back on in Settings > Writing"
      onClick={() => { hide(); editor?.focus(); }}>Hide tips</button>
  </div>;
}

function SmartTypePopup({ controller }: { controller: EditorController }) {
  const smart = useSyncExternalStore((listener) => controller.onSmartChange(listener), () => controller.smart);
  const list = useRef<HTMLUListElement>(null);
  // Under the line being typed, or above it when there is no room, and with that line while the page scrolls.
  useLayoutEffect(() => {
    const popup = list.current, scroll = controller.view.dom.closest(".editor-scroll");
    if (!smart || !popup || !scroll) return;
    const place = () => {
      const area = scroll.getBoundingClientRect(), caret = controller.view.coordsAtPos(controller.view.state.selection.head);
      if (caret.bottom <= area.top || caret.top >= area.bottom) return controller.closeSmart();
      const { offsetWidth: width, offsetHeight: height } = popup;
      const below = caret.bottom + 4;
      popup.style.top = `${below + height <= readableBottom(scroll) ? below : Math.max(area.top, caret.top - 4 - height)}px`;
      popup.style.left = `${Math.max(4, Math.min(caret.left, window.innerWidth - width - 4))}px`;
    };
    place();
    scroll.addEventListener("scroll", place);
    window.addEventListener("resize", place);
    return () => {
      scroll.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [controller, smart]);
  // Keep focus in the script. The active-descendant relationship lets VoiceOver discover the currently
  // highlighted suggestion without moving focus away from the typing position.
  useEffect(() => {
    const editor = controller.view.dom;
    if (smart) {
      editor.setAttribute("aria-autocomplete", "list");
      editor.setAttribute("aria-haspopup", "listbox");
      editor.setAttribute("aria-expanded", "true");
      editor.setAttribute("aria-controls", "editor-smarttype-options");
      if (smart.index >= 0) editor.setAttribute("aria-activedescendant", `editor-smarttype-item-${smart.index}`);
    } else {
      for (const name of ["aria-autocomplete", "aria-haspopup", "aria-expanded", "aria-controls", "aria-activedescendant"]) editor.removeAttribute(name);
    }
    return () => {
      for (const name of ["aria-expanded", "aria-controls", "aria-activedescendant"]) editor.removeAttribute(name);
    };
  }, [controller, smart]);
  if (!smart) return null;
  return (
    <ul ref={list} id="editor-smarttype-options" className="editor-smarttype" role="listbox" aria-label="Suggestions">
      {smart.items.map((item, i) => (
        <li key={item} id={`editor-smarttype-item-${i}`} role="option" aria-selected={i === smart.index} className={i === smart.index ? "on" : ""}
          onMouseDown={(event) => (event.preventDefault(), controller.acceptSmart(i))}>{item}</li>
      ))}
    </ul>
  );
}

function useFind() {
  return useSyncExternalStore((listener) => find.subscribe(listener), () => find.state);
}

function FindBar() {
  const state = useFind();
  const input = useRef<HTMLInputElement>(null), replacement = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState(false);
  useEffect(() => {
    if (state.open) input.current?.select();
  }, [state.open, state.focusRequest]);
  if (!state.open) return null;
  const count = state.matches.length;
  const position = state.current >= 0 ? `${state.current + 1} of ${count}` : `${count} match${count === 1 ? "" : "es"}`;
  const keys = (event: KeyboardEvent, enter: () => void) => {
    if (event.key === "Enter") (event.preventDefault(), event.shiftKey ? find.next(true) : enter());
  };
  // With nothing left to replace, the button that was clicked goes dead and would take the keyboard with it.
  const replace = (run: () => void) => {
    run();
    if (!find.state.matches.length) replacement.current?.focus();
  };
  return (
    <div className="editor-find" role="search" onKeyDown={(event) => { if (event.key === "Escape") (event.preventDefault(), find.close()); }}>
      <div className="editor-find-row">
        <input ref={input} className="input editor-find-input" placeholder="Find" aria-label="Find" value={state.query}
          onChange={(event) => find.type({ query: event.target.value })} onKeyDown={(event) => {
            keys(event, () => find.next());
            // Straight to the other field, past the search options. Shift+Tab from there still reaches them.
            if (event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && replacement.current) (event.preventDefault(), replacement.current.select());
          }} />
        <span className="editor-find-count" role="status">{state.query ? position : ""}</span>
        <button className="icon-button" title="Previous match" aria-label="Previous match" onClick={() => find.next(true)}>‹</button>
        <button className="icon-button" title="Next match" aria-label="Next match" onClick={() => find.next()}>›</button>
        <label className="editor-find-option" title="Match case"><input type="checkbox" aria-label="Match case" checked={state.matchCase}
          onChange={(event) => find.update({ matchCase: event.target.checked })} /><span className="editor-find-long">Match case</span><span className="editor-find-short">Case</span></label>
        <label className="editor-find-option" title="Whole word"><input type="checkbox" aria-label="Whole word" checked={state.wholeWord}
          onChange={(event) => find.update({ wholeWord: event.target.checked })} /><span className="editor-find-long">Whole word</span><span className="editor-find-short">Word</span></label>
        <select aria-label="Search scope" title="Where to search" value={state.scope} onChange={(e) => find.update({ scope: e.target.value as SearchScope })}>
          <option value="all">Whole script</option><option value="scene">This scene</option>{state.hasSelectionScope ? <option value="selection">Selected text</option> : null}<option value="dialogue">Dialogue</option><option value="character">One character’s dialogue</option><option value="action">Action</option>
        </select>
        {state.scope === "character" && <input className="input" aria-label="Search character" placeholder="Character" value={state.character} onChange={(e) => find.type({ character: e.target.value })} />}
        <button className="icon-button editor-find-toggle" aria-expanded={state.replacing} onClick={() => find.update({ replacing: !state.replacing })}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M3 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>Replace</button>
        <button className="icon-button" aria-label="Close find" title="Close" onClick={() => find.close()}>×</button>
      </div>
      {state.replacing ? <>
        <div className="editor-find-row">
          <input ref={replacement} className="input editor-find-input" placeholder="Replace with" aria-label="Replace with" value={state.replacement}
            onChange={(event) => find.type({ replacement: event.target.value })} onKeyDown={(event) => keys(event, () => find.replace())} />
          <button className="button" disabled={!count} onClick={() => replace(() => find.replace())}>Replace</button>
          <button className="button" disabled={!count} onClick={() => replace(() => find.replaceAll())}>Replace all</button>
          <button className="icon-button" aria-expanded={preview} aria-controls="replace-preview" disabled={!count} onClick={() => setPreview(!preview)}>{preview ? "Hide preview" : "Preview"}</button>
        </div>
        {preview && count ? <ReplacePreview /> : null}
      </> : null}
    </div>
  );
}

const PREVIEWED = 200;
/** Every change Replace All would make, in its own scrolling list. Choosing a row shows the match on the page. */
function ReplacePreview() {
  const { matches, current, replacement } = useFind(), { doc } = app.session;
  return <ul id="replace-preview" className="replace-preview" aria-label="Replacements">
    {matches.slice(0, PREVIEWED).map((match, i) => {
      if (!doc.has(match.paragraphId)) return null;
      const paragraph = doc.paragraph(match.paragraphId), text = plainText(paragraph.runs);
      const start = Math.max(0, match.from - 40), end = Math.min(text.length, match.to + 60);
      return <li key={`${match.paragraphId}:${match.from}`}><button type="button" aria-current={i === current ? "true" : undefined} onClick={() => find.reveal(i)}>
        {start ? "…" : ""}{text.slice(start, match.from)}<del>{text.slice(match.from, match.to)}</del>{replacement ? <ins>{typedText(paragraph.type, replacement)}</ins> : null}{text.slice(match.to, end)}{end < text.length ? "…" : ""}
      </button></li>;
    })}
    {matches.length > PREVIEWED ? <li className="replace-more">And {matches.length - PREVIEWED} more</li> : null}
  </ul>;
}

/** The element type at the caret, updated as the caret moves and the script changes. */
export function useElementType(): ElementType | null {
  const editor = useEditor();
  const [type, setType] = useState<ElementType | null>(() => editor?.currentElementType() ?? null);
  useEffect(() => {
    if (!editor) return setType(null);
    const update = () => setType(editor.currentElementType());
    update();
    return editor.onSelectionChange(update);
  }, [editor]);
  return type;
}

export function ElementPicker() {
  const editor = useEditor();
  const type = useElementType();
  const { readOnly } = useSessionState();
  if (!editor) return null;
  return (
    <select className="editor-element-picker" aria-label="Element" title="Screenplay element (see Help > Keyboard Shortcuts…)" disabled={readOnly} value={type ?? ""}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => {
        editor.setElementType(event.target.value as ElementType);
        editor.focus();
      }}>
      {type === null ? <option value="">Element</option> : null}
      {(Object.keys(ELEMENT_LABELS) as ElementType[]).map((value) => <option key={value} value={value}>{ELEMENT_LABELS[value]}{app.commands.find((c) => c.id === `editor.element.${value}`)?.accelerator ? `  ${formatAccelerator(app.commands.find((c) => c.id === `editor.element.${value}`)!.accelerator!)}` : ""}</option>)}
    </select>
  );
}

const MARK_BUTTONS: { mark: Mark; label: string; letter: string; command: string }[] = [
  { mark: "bold", label: "Bold", letter: "B", command: "editor.bold" },
  { mark: "italic", label: "Italic", letter: "I", command: "editor.italic" },
  { mark: "underline", label: "Underline", letter: "U", command: "editor.underline" },
];

/** Bold, italic and underline at the caret, as the editor reports them. Empty while no editor is mounted. */
export function useActiveMarks(): Marks {
  const editor = useEditor();
  const [marks, setMarks] = useState<Marks>({});
  useEffect(() => {
    if (!editor) return setMarks({});
    // Stand-in editors in tests may not implement activeMarks. Same marks keep the same object: no re-render per key.
    const key = (marks: Marks) => MARKS.map((mark) => (marks[mark] ? 1 : 0)).join("");
    const read = () => {
      const next = editor.activeMarks?.() ?? {};
      setMarks((current) => (key(current) === key(next) ? current : next));
    };
    read();
    return editor.onSelectionChange(read);
  }, [editor]);
  return marks;
}

/** B, I and U in the title bar: pressed when the caret's text has the mark. */
export function MarkButtons() {
  const editor = useEditor();
  const marks = useActiveMarks();
  const { readOnly } = useSessionState();
  if (!editor) return null;
  return (
    <div className="editor-marks" role="group" aria-label="Text style">
      {MARK_BUTTONS.map(({ mark, label, letter, command }) => {
        const accelerator = app.commands.find((c) => c.id === command)?.accelerator;
        return (
          <button key={mark} className={`icon-button editor-mark editor-mark-${mark} ${marks[mark] ? "on" : ""}`} aria-pressed={!!marks[mark]}
            aria-label={label} title={accelerator ? `${label} (${formatAccelerator(accelerator)})` : label} disabled={readOnly}
            // Keep the caret in the script: a click must not move focus away from the editor.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void app.runCommand(command)}>{letter}</button>
        );
      })}
    </div>
  );
}
