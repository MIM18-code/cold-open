// Page Layout: the script's margins and each element's position and style, beside a page of the script drawn with them.
import {
  applyDocumentStyle, applyDocumentTemplate, captureScriptNotes, ELEMENT_TYPES, FDX_STYLE_NAMES, pageLocks, readStyle, TEMPLATE_IDS,
  TEMPLATE_NAMES, TEMPLATE_NOTES, templateStyle, writeStyle, type DocumentStyle, type ElementType, type Pagination, type Script, type TemplateId,
} from "@screenplay/engine";
import { useEffect, useMemo, useState } from "react";

import { app, type ModalProps } from "../../core/app.ts";
import { errorMessage } from "../../core/errors.ts";
import { paginateForPrint, readPrintSettings } from "../print/options.ts";
import { drawPages, pageSvg, POINTS } from "../print/pages.ts";
import "./layout-dialog.css";

/** A number field that keeps what is typed and passes up only valid numbers. */
function NumField({ value, onValue, onEmpty, ...rest }: { value: number; onValue: (n: number) => void; onEmpty?: (empty: boolean) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type">) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText((t) => (t.trim() !== "" && Number(t) === value ? t : String(value))); }, [value]);
  return <input {...rest} type="number" value={text}
    onChange={(e) => { setText(e.target.value); onEmpty?.(!e.target.value.trim()); const n = Number(e.target.value); if (e.target.value.trim() !== "" && Number.isFinite(n)) onValue(n); }}
    onBlur={() => { setText(String(value)); onEmpty?.(false); }} />;
}

const MARGINS = { top: "Top", bottom: "Bottom", header: "Header", footer: "Footer" } as const;
const POSITIONS = { left: "Left edge", right: "Right edge", firstIndent: "First line indent" } as const;
const SPACING = { spaceBefore: "Blank lines before", spacing: "Line spacing" } as const;
const ALIGN_LABELS = { left: "Left", center: "Center", right: "Right" } as const;
const FLAGS = { caps: "All caps", bold: "Bold", italic: "Italic", underline: "Underline" } as const;
const PRINTED = ELEMENT_TYPES.filter((t) => !["section", "synopsis", "note"].includes(t));

/** The page to show: the first from the cursor's page on that has this element, or the cursor's page. */
function pageWith(pagination: Pagination, type: ElementType, paragraphId: string | null): number {
  const here = (paragraphId && pagination.positions.get(paragraphId)?.page) || 0, { pages } = pagination;
  for (let i = 0; i < pages.length; i++) {
    const at = (here + i) % pages.length;
    if (pages[at]!.lines.some((line) => line.type === type)) return at;
  }
  return Math.min(here, pages.length - 1);
}

function PagePreview({ script, pagination, type, onPick }: { script: Script; pagination: Pagination; type: ElementType; onPick: (type: ElementType) => void }) {
  const [caret] = useState(() => app.editor?.currentParagraphId() ?? null);
  const { page, elements } = pagination.layout, index = pageWith(pagination, type, caret), sheet = pagination.pages[index]!;
  const svg = useMemo(() => {
    // Two pages at most: the first page of a script prints no number, and the drawing goes by its place in the list.
    const pages = pagination.pages.slice(Math.max(0, index - 1), index + 1), settings = readPrintSettings(app.settings);
    return pageSvg(drawPages(script, { ...pagination, pages }, { sceneNumbers: settings.sceneNumbers, header: settings.header, titlePage: null }).at(-1)!, page);
  }, [script, pagination, index, page]);
  const height = POINTS / page.linesPerInch, element = elements[type];
  const top = (y: number) => page.top * POINTS + y * height;
  const found = sheet.lines.some((line) => line.type === type);
  return <figure className="layout-preview">
    <div className="layout-page">
      <div aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />
      <svg viewBox={`0 0 ${page.width * POINTS} ${page.height * POINTS}`} aria-hidden="true">
        <path className="layout-margin" d={`M0 ${page.top * POINTS}H${page.width * POINTS}M0 ${(page.height - page.bottom) * POINTS}H${page.width * POINTS}`} />
        <path className="layout-edge" d={`M${element.left * POINTS} 0V${page.height * POINTS}M${element.right * POINTS} 0V${page.height * POINTS}`} />
        {sheet.lines.map((line, i) => <rect key={i} className={line.type === type ? "layout-line on" : "layout-line"}
          x={elements[line.type].left * POINTS} width={Math.max(0, (elements[line.type].right - elements[line.type].left) * POINTS)}
          y={top(line.y)} height={height} onClick={() => onPick(line.type)} />)}
      </svg>
    </div>
    <figcaption>{found ? `Page ${sheet.number}` : `No ${FDX_STYLE_NAMES[type]} lines in this script yet`}</figcaption>
  </figure>;
}

export function PageLayoutDialog({ close }: ModalProps) {
  const [session] = useState(app.session), [source] = useState(() => app.session.script());
  const [style, setStyle] = useState<DocumentStyle>(() => readStyle(source)), [type, setType] = useState<ElementType>("action"), [error, setError] = useState("");
  const [template, setTemplate] = useState<TemplateId | "">(source.template ?? "");
  const [underline, setUnderline] = useState(false), [parenthesize, setParenthesize] = useState(false);
  /** The margin whose field has been cleared and is still being typed in. */
  const [cleared, setCleared] = useState<keyof typeof MARGINS | null>(null);
  const current = style.elements[type];
  const effectiveTemplate = template || source.template;
  const baseline = useMemo(() => paginateForPrint(source, readPrintSettings(app.settings)), [source]);
  const preview = useMemo(() => {
    try {
      const script: Script = { ...source, fdx: writeStyle(source, style), ...(effectiveTemplate ? { template: effectiveTemplate } : {}) };
      return { script, pagination: paginateForPrint(script, readPrintSettings(app.settings)), error: "" };
    } catch (e) {
      return { script: null, pagination: null, error: errorMessage(e) };
    }
  }, [source, style, effectiveTemplate]);
  // While a number is out of range the page keeps showing the layout before it.
  const [shown, setShown] = useState({ script: source, pagination: baseline });
  useEffect(() => { if (preview.script) setShown(preview); }, [preview]);

  const update = (key: string, value: unknown) => setStyle({ ...style, elements: { ...style.elements, [type]: { ...current, [key]: value } } });
  const chooseTemplate = (value: TemplateId | "") => {
    setTemplate(value);
    setStyle(value ? templateStyle(value) : readStyle(source));
    setUnderline(value === "multiCamera");
    setParenthesize(value === "stage");
  };
  const apply = () => {
    try {
      const now = session.script();
      if (app.session !== session || now.template !== source.template || JSON.stringify(readStyle(now)) !== JSON.stringify(readStyle(source))) throw new Error("The page layout changed. Reopen Page Layout and try again.");
      if (pageLocks(session.doc)?.length) throw new Error("Unlock production pages before changing the page layout.");
      if (!preview.script) throw new Error(preview.error);
      session.undo.stopCapturing();
      session.edit(() => {
        if (template) {
          applyDocumentTemplate(session.doc, template, { style, underlineEntrances: underline, parenthesizeStageDirections: parenthesize });
          captureScriptNotes(session.doc);
        } else applyDocumentStyle(session.doc, style);
      });
      session.undo.stopCapturing();
      close();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const before = baseline.pages.length, after = preview.pagination?.pages.length ?? 0;
  const problem = cleared ? `Enter a ${MARGINS[cleared].toLowerCase()} margin.` : preview.error;
  const pages = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;
  return <div className="layout-dialog">
    <div className="layout-body">
      <div className="layout-form">
        <section>
          <label className="layout-field layout-wide"><span>Template</span><select className="input" aria-label="Layout template" value={template} onChange={(e) => chooseTemplate(e.target.value as TemplateId | "")}>
            <option value="">This script’s layout</option>{TEMPLATE_IDS.map((id) => <option value={id} key={id}>{TEMPLATE_NAMES[id]}</option>)}
          </select></label>
          {template && <p className="layout-note">{TEMPLATE_NOTES[template]}</p>}
          {template === "multiCamera" && <label className="check"><input type="checkbox" checked={underline} onChange={(e) => setUnderline(e.target.checked)} /><span>Underline entrances and exits in action</span></label>}
          {template === "stage" && <label className="check"><input type="checkbox" checked={parenthesize} onChange={(e) => setParenthesize(e.target.checked)} /><span>Put stage directions in parentheses</span></label>}
        </section>
        <section role="group" aria-labelledby="layout-margins">
          <h3 id="layout-margins">Page margins <small>inches</small></h3>
          <div className="layout-grid">{(Object.keys(MARGINS) as (keyof typeof MARGINS)[]).map((key) => <label className="layout-field" key={key}><span>{MARGINS[key]}</span>
            <NumField className="input" aria-label={`${MARGINS[key]} margin`} min={0} max={3} step={0.05} value={style.page[key]} onValue={(n) => setStyle({ ...style, page: { ...style.page, [key]: n } })} onEmpty={(empty) => setCleared(empty ? key : null)} /></label>)}</div>
        </section>
        <section role="group" aria-labelledby="layout-element">
          <h3 id="layout-element">Element</h3>
          <label className="layout-field layout-wide"><select className="input" aria-label="Layout element" value={type} onChange={(e) => setType(e.target.value as ElementType)}>{PRINTED.map((t) => <option value={t} key={t}>{FDX_STYLE_NAMES[t]}</option>)}</select></label>
          <div className="layout-grid">
            {(Object.keys(POSITIONS) as (keyof typeof POSITIONS)[]).map((key) => <label className="layout-field" key={key}><span>{POSITIONS[key]}</span>
              <NumField className="input" step={0.05} value={current[key] ?? 0} onValue={(n) => update(key, n)} /></label>)}
            <label className="layout-field"><span>Alignment</span><select className="input" value={current.align} onChange={(e) => update("align", e.target.value)}>{(Object.keys(ALIGN_LABELS) as (keyof typeof ALIGN_LABELS)[]).map((align) => <option key={align} value={align}>{ALIGN_LABELS[align]}</option>)}</select></label>
            {(Object.keys(SPACING) as (keyof typeof SPACING)[]).map((key) => <label className="layout-field" key={key}><span>{SPACING[key]}</span>
              <NumField className="input" step={key === "spacing" ? 0.5 : 1} value={current[key] ?? (key === "spacing" ? 1 : 0)} onValue={(n) => update(key, n)} /></label>)}
            <label className="layout-field layout-two"><span>Return starts</span><select className="input" value={style.returns[type] ?? ""} onChange={(e) => setStyle({ ...style, returns: { ...style.returns, [type]: e.target.value as ElementType } })}><option value="" disabled>Default next element</option>{ELEMENT_TYPES.map((t) => <option key={t} value={t}>{FDX_STYLE_NAMES[t]}</option>)}</select></label>
          </div>
          <div className="layout-flags">{(Object.keys(FLAGS) as (keyof typeof FLAGS)[]).map((key) => <label className="check" key={key}><input type="checkbox" checked={!!current[key]} onChange={(e) => update(key, e.target.checked)} /><span>{FLAGS[key]}</span></label>)}</div>
          <p className="layout-note">Edges are measured in inches from the left edge of the page. Imported lines with custom formatting keep it.</p>
        </section>
      </div>
      <PagePreview script={shown.script} pagination={shown.pagination} type={type} onPick={setType} />
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="modal-actions">
      <span role="status" className={problem ? "layout-status layout-error" : "layout-status"}>{problem || (before === after ? `Stays at ${pages(before)}` : `${pages(before)} now, ${after} with this layout`)}</span>
      <button className="button" onClick={close}>Cancel</button><button className="button primary" disabled={!!preview.error || session.readOnly} onClick={apply}>Apply layout</button>
    </div>
  </div>;
}
