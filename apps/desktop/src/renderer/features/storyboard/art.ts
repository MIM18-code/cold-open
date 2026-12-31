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

/** Why a file can't be a shot's picture, or undefined when it can. */
export function wrongPicture(file: Pick<File, "name" | "type" | "size">): string | undefined {
  if (/^image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name)) return "This is a HEIC photo. Open it in Preview, choose File > Export and save it as a JPEG, then add the JPEG.";
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 20 * 1024 * 1024) return "Choose a JPEG, PNG or WebP picture up to 20 MB.";
}

export async function thumbnail(file: File): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const image = await createImageBitmap(file).catch(() => { throw new Error("This picture could not be opened."); });
  try { fit(canvas, image); return picture(canvas); } finally { image.close(); }
}
