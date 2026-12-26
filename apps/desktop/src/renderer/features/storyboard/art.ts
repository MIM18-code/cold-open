import { MAX_ART } from "./model.ts";

export const WIDTH = 960, HEIGHT = 540;

/** Fit the whole picture on white paper. Only the flattened thumbnail goes into the document. */
export function fit(canvas: HTMLCanvasElement, image?: ImageBitmap) {
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!image) return;
  const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
  const w = image.width * scale, h = image.height * scale;
  ctx.drawImage(image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
}

export function picture(canvas: HTMLCanvasElement): string {
  for (const quality of [0.88, 0.75, 0.6, 0.42]) {
    const image = canvas.toDataURL("image/jpeg", quality);
    if (image.length <= MAX_ART) return image;
  }
  const smaller = document.createElement("canvas");
  smaller.width = WIDTH / 2;
  smaller.height = HEIGHT / 2;
  smaller.getContext("2d")!.drawImage(canvas, 0, 0, smaller.width, smaller.height);
  return smaller.toDataURL("image/jpeg", 0.7);
}

export async function thumbnail(file: File): Promise<string> {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 20 * 1024 * 1024) {
    throw new Error("Choose a JPEG, PNG or WebP picture up to 20 MB.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const image = await createImageBitmap(file).catch(() => { throw new Error("This picture could not be opened."); });
  try { fit(canvas, image); return picture(canvas); } finally { image.close(); }
}
