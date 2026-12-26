import type { Scene } from "@screenplay/engine";
import type { PrintRequest } from "../../../shared/channels/print.ts";
import { shotScene, type Shot } from "./model.ts";

/** A word wider than the column (a slate or a lens code, for example) can break inside the word. */
function wrap(text: string, measure: (text: string) => number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    if (measure(line ? line + " " + word : word) <= width) {
      line = line ? line + " " + word : word;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const letter of word) {
      if (measure(line + letter) > width) { lines.push(line); line = ""; }
      line += letter;
    }
  }
  if (line) lines.push(line);
  return lines;
}

const clean = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();
type Measure = (text: string) => number;
type PrintPdf = (request: PrintRequest) => Promise<Uint8Array>;

/** Keep the same pagination for the standard PDF and the Mac font renderer. */
function layout(name: string, scenes: Scene[], frames: Shot[], regular: Measure, bold: Measure) {
  const title = clean(name), first = wrap(title, regular, 355)[0] ?? "";
  const rows = frames.map((shot, i) => {
    const heading = wrap(clean(shotScene(shot, scenes)), bold, 216);
    const note = wrap(clean(shot.note), regular, 216);
    const height = Math.max(221, 67 + (heading.length + note.length) * 13);
    if (height > 703) throw new Error(`The heading for shot ${i + 1} is too long for the page. Shorten it before exporting.`);
    const label = `SHOT ${String(i + 1).padStart(2, "0")}    /    ${shot.framing.toUpperCase()}`;
    return { label, heading, note, height, image: shot.image };
  });
  const pages: typeof rows[] = [[]];
  let space = 703;
  for (const row of rows) {
    if (row.height > space) { pages.push([]); space = 703; }
    pages.at(-1)!.push(row);
    space -= row.height;
  }
  return { pages, title: first + (title.length > first.length ? "…" : "") };
}

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** A page is 612 × 792 points. Measure with the same system fonts and size used for printing. */
function systemPages(name: string, scenes: Scene[], frames: Shot[]): PrintRequest {
  const context = document.createElement("canvas").getContext("2d")!;
  const measure = (weight: string) => (text: string) => {
    context.font = `${weight} 10pt Arial, sans-serif`;
    return context.measureText(text).width * 72 / 96;
  };
  const { title, pages } = layout(name, scenes, frames, measure("normal"), measure("bold"));
  const printTitle = name + " • Storyboard";
  const blocks = pages.map((page, i) => `<section>
    <header><b>STORYBOARD</b><span dir="auto">${escape(title)}</span><b>${i + 1}</b></header>
    ${page.map(row => `<article style="height:${row.height}pt">
      <b class="label">${escape(row.label)}</b>
      <figure>${row.image ? `<img alt="" src="${escape(row.image)}">` : ""}</figure>
      <aside><b dir="auto">${escape(row.heading.join("\n"))}</b><div dir="auto">${escape(row.note.join("\n"))}</div></aside>
    </article>`).join("")}
  </section>`).join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escape(printTitle)}</title>
    <style>
      @page { size: 612pt 792pt; margin: 0 }
      * { box-sizing: border-box; margin: 0 }
      body { font: 10pt/13pt Arial, sans-serif; color: #191c1e }
      section { width: 612pt; height: 792pt; padding: 30pt 34pt 32pt; break-after: page }
      section:last-child { break-after: auto }
      header { display: grid; grid-template-columns: 97pt 1fr 22pt; height: 27pt }
      header b:first-child { font-size: 11pt }
      header span { color: #606365; white-space: nowrap }
      article { position: relative; border-top: .6pt solid #d3d5d6; white-space: pre }
      .label { position: absolute; top: 10pt; font-size: 9pt }
      figure, img { width: 304pt; height: 171pt }
      figure { position: absolute; top: 30pt; outline: .6pt solid #d3d5d6 }
      aside { position: absolute; top: 30pt; left: 321pt; right: 0 }
      aside b { display: block; margin-bottom: 10pt }
    </style></head><body>${blocks}</body></html>`;
  return { html, title: printTitle, width: 8.5, height: 11 };
}

export async function storyboardPdf(name: string, scenes: Scene[], frames: Shot[], printPdf?: PrintPdf): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  pdf.setTitle(name + " • Storyboard");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const chars = new Set(regular.getCharacterSet());
  const fields: [string, string][] = [["title", name]];
  frames.forEach((shot, i) => {
    fields.push([`shot ${i + 1} heading`, shotScene(shot, scenes)], [`shot ${i + 1} description`, shot.note]);
  });
  let system = false;
  for (const [field, text] of fields) {
    for (const c of clean(text)) {
      if (chars.has(c.codePointAt(0)!)) continue;
      if (/[\p{Cn}\p{Cs}]/u.test(c))
        throw new Error(`The ${field} contains an invalid character (U+${c.codePointAt(0)!.toString(16).toUpperCase()}). Check that text before exporting.`);
      if (!printPdf) throw new Error(`The ${field} contains “${c}”. Export from Cold Open on Mac to use system fonts.`);
      system = true;
    }
  }
  if (system && printPdf) return printPdf(systemPages(name, scenes, frames));
  const ink = rgb(0.1, 0.11, 0.12), gray = rgb(0.38, 0.39, 0.4), line = rgb(0.83, 0.84, 0.84);
  const { title, pages } = layout(name, scenes, frames, text => regular.widthOfTextAtSize(text, 10), text => bold.widthOfTextAtSize(text, 10));
  for (const rows of pages) {
    const page = pdf.addPage([612, 792]);
    page.drawText("STORYBOARD", { x: 34, y: 751, size: 11, font: bold, color: ink });
    page.drawText(title, { x: 131, y: 751, size: 10, font: regular, color: gray });
    page.drawText(String(pdf.getPageCount()), { x: 556, y: 751, size: 10, font: bold, color: ink });
    let y = 735;
    for (const { label, image, heading, note, height } of rows) {
      page.drawLine({ start: { x: 34, y }, end: { x: 578, y }, thickness: 0.6, color: line });
      page.drawText(label, { x: 34, y: y - 21, size: 9, font: bold, color: ink });
      const box = { x: 34, y: y - 202, width: 304, height: 171 };
      if (image) page.drawImage(await pdf.embedJpg(image), box);
      page.drawRectangle({ ...box, borderWidth: 0.6, borderColor: line });
      page.drawText(heading.join("\n"), { x: 355, y: y - 40, size: 10, lineHeight: 13, font: bold, color: ink });
      page.drawText(note.join("\n"), { x: 355, y: y - 50 - heading.length * 13, size: 10, lineHeight: 13, font: regular, color: ink });
      y -= height;
    }
  }
  return pdf.save();
}
