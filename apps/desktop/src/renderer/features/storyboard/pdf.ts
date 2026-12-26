import type { Scene } from "@screenplay/engine";
import type { PDFFont } from "pdf-lib";
import { shotScene, type Shot } from "./model.ts";

/** A word wider than the column (a slate or a lens code, for example) can break inside the word. */
function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/)) {
    if (font.widthOfTextAtSize(line ? line + " " + word : word, size) <= width) {
      line = line ? line + " " + word : word;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const letter of word) {
      if (font.widthOfTextAtSize(line + letter, size) > width) { lines.push(line); line = ""; }
      line += letter;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** Three shots per sheet unless the writing needs the space. Never drop a long description. */
export async function storyboardPdf(name: string, scenes: Scene[], frames: Shot[]): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  pdf.setTitle(name + " • Storyboard");
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.11, 0.12), gray = rgb(0.38, 0.39, 0.4), line = rgb(0.83, 0.84, 0.84);
  const chars = new Set(regular.getCharacterSet());
  function printable(value: string) {
    const clean = value.replace(/\s+/g, " ");
    const missing = Array.from(clean).find(c => !chars.has(c.codePointAt(0)!));
    if (missing) throw new Error(`The storyboard PDF font cannot print “${missing}”. Change that character before exporting.`);
    return clean;
  }
  function sheet() {
    const page = pdf.addPage([612, 792]);
    page.drawText("STORYBOARD", { x: 34, y: 751, size: 11, font: bold, color: ink });
    const title = printable(name);
    const first = wrap(title, regular, 10, 355)[0] ?? "";
    page.drawText(first + (title.length > first.length ? "…" : ""), { x: 131, y: 751, size: 10, font: regular, color: gray });
    page.drawText(String(pdf.getPageCount()), { x: 556, y: 751, size: 10, font: bold, color: ink });
    return page;
  }
  let page = sheet(), y = 735;
  for (const [i, shot] of frames.entries()) {
    const heading = wrap(printable(shotScene(shot, scenes)), bold, 10, 216);
    const note = wrap(printable(shot.note), regular, 10, 216);
    const height = Math.max(221, 67 + (heading.length + note.length) * 13);
    if (height > 703) throw new Error(`The heading for shot ${i + 1} is too long for the page. Shorten it before exporting.`);
    if (y - height < 32) { page = sheet(); y = 735; }
    page.drawLine({ start: { x: 34, y }, end: { x: 578, y }, thickness: 0.6, color: line });
    page.drawText(`SHOT ${String(i + 1).padStart(2, "0")}    /    ${shot.framing.toUpperCase()}`, { x: 34, y: y - 21, size: 9, font: bold, color: ink });
    const box = { x: 34, y: y - 202, width: 304, height: 171 };
    if (shot.image) page.drawImage(await pdf.embedJpg(shot.image), box);
    page.drawRectangle({ ...box, borderWidth: 0.6, borderColor: line });
    page.drawText(heading.join("\n"), { x: 355, y: y - 40, size: 10, lineHeight: 13, font: bold, color: ink });
    page.drawText(note.join("\n"), { x: 355, y: y - 50 - heading.length * 13, size: 10, lineHeight: 13, font: regular, color: ink });
    y -= height;
  }
  return pdf.save();
}
