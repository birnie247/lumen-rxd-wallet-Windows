import decodeQR from "qr/decode.js";

/** A larger file is refused without being opened. */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** A picture with more pixels is refused before it is decoded: a tiny file can claim a huge picture. */
export const MAX_PIXELS = 50_000_000;
/** The longer side of the largest canvas pixels are taken from. */
export const MAX_SIDE = 4096;
/** Sizes tried after the first: a code that fills a large picture can read better scaled down. */
const SMALLER_SIDES = [1600, 800];

/** RGBA pixels, as a canvas gives them. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function tryDecode(pixels: Pixels): string | null {
  try {
    return decodeQR(pixels);
  } catch {
    return null; // how the decoder says that it found nothing
  }
}

function swapDarkAndLight({ width, height, data }: Pixels): Pixels {
  const swapped = new Uint8ClampedArray(data);
  for (let i = 0; i < swapped.length; i += 4) {
    swapped[i] = 255 - swapped[i];
    swapped[i + 1] = 255 - swapped[i + 1];
    swapped[i + 2] = 255 - swapped[i + 2];
  }
  return { width, height, data: swapped };
}

/** The text of the QR code in these pixels, or null when there is none. Pure: no DOM. */
export function decodePixels(pixels: Pixels): string | null {
  return tryDecode(pixels) ?? tryDecode(swapDarkAndLight(pixels));
}

/** The picture formats the wallet reads. */
export type PictureKind = "png" | "jpeg" | "webp" | "gif" | "bmp";

/** The kind of picture these first bytes start, or null. */
export function pictureKind(firstBytes: Uint8Array): PictureKind | null {
  const text = String.fromCharCode(...firstBytes.subarray(0, 12));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "png";
  if (text.startsWith("\xff\xd8\xff")) return "jpeg";
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a")) return "gif";
  if (text.startsWith("RIFF") && text.startsWith("WEBP", 8)) return "webp";
  if (text.startsWith("BM")) return "bmp";
  return null;
}

/** What the page's own picture decoder does. Tests stand in for it. */
export interface PictureTools {
  /** Width and height, learned without decoding the picture in full. Rejects when it cannot be opened. */
  size(blob: Blob): Promise<{ width: number; height: number }>;
  /** The picture's pixels, scaled down so that its longer side is at most `maxSide`. Never scaled up. */
  pixels(blob: Blob, maxSide: number): Promise<Pixels>;
}

/** The real tools: an image element on a blob address for the size, createImageBitmap and a canvas for the pixels. */
export const browserTools: PictureTools = {
  async size(blob) {
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
        image.onerror = () => reject(new Error("The picture did not load."));
        image.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  },

  async pixels(blob, maxSide) {
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No canvas to draw on.");
      // See-through parts would come back as black, and hide a dark code.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      return { width, height, data: context.getImageData(0, 0, width, height).data };
    } finally {
      bitmap.close();
    }
  },
};

/** What a picture turned out to say, or a sentence for the user. */
export type QrRead = { ok: true; text: string } | { ok: false; reason: string };

const refuse = (reason: string): QrRead => ({ ok: false, reason });

/** Reads the QR code in a picture. Never rejects. */
export async function readQrFromImage(
  blob: Blob,
  tools: PictureTools = browserTools
): Promise<QrRead> {
  if (blob.size > MAX_FILE_BYTES) return refuse("That picture is too large.");
  try {
    const firstBytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (!pictureKind(firstBytes)) return refuse("That is not a picture this wallet can read.");

    const { width, height } = await tools.size(blob);
    if (width * height > MAX_PIXELS) return refuse("That picture is too large.");

    // Its own size first: a small code in a large screenshot is lost when scaled down.
    const first = Math.min(Math.max(width, height), MAX_SIDE);
    for (const side of [first, ...SMALLER_SIDES.filter((smaller) => smaller < first)]) {
      const text = decodePixels(await tools.pixels(blob, side));
      if (text !== null) return { ok: true, text };
    }
  } catch {
    return refuse("That picture could not be opened.");
  }
  return refuse("No QR code was found in that picture.");
}
