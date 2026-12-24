import decodeQR from "qr/decode.js";

/** A larger file is refused without being opened. */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** A picture with more pixels is refused before it is decoded: a tiny file can claim a huge picture. */
export const MAX_PIXELS = 50_000_000;
/** How much of the start of a file is read to find its size. */
export const HEADER_BYTES = 1024 * 1024;
/** The longer side of the largest canvas pixels are taken from. */
export const MAX_SIDE = 4096;
/** Sizes tried after the first: a code that fills a large picture can read better scaled down. */
const SMALLER_SIDES = [1600, 800];
/** A read that takes longer is stopped: a crafted picture can keep the decoder busy for minutes. */
export const READ_DEADLINE_MS = 8_000;

/** RGBA pixels, as a canvas gives them. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** The text of the QR code in these pixels, or null when there is none. Pure: no DOM. */
export function decodePixels(pixels: Pixels): string | null {
  try {
    return decodeQR(pixels);
  } catch {
    return null; // how the decoder says that it found nothing
  }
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

interface Size {
  width: number;
  height: number;
}

/** The segments that may stand beside the frame header before a JPEG's picture data: tables, application data, comments. */
const besideFrame = (marker: number) =>
  [0xc4, 0xcc, 0xdb, 0xdd, 0xfe].includes(marker) || (marker >= 0xe0 && marker <= 0xef);

/**
 * The size in a JPEG's frame header, found by walking the segments up to the picture data. The walk
 * is strict: a file that it and a real decoder could read differently must be refused, not guessed
 * at. So a second frame header gives null, and so does not reaching the picture data in these bytes.
 */
function jpegSize(view: DataView): Size | null {
  let size: Size | null = null;
  let at = 2;
  while (view.getUint8(at) === 0xff) {
    while (view.getUint8(at + 1) === 0xff) at++;
    const marker = view.getUint8(at + 1);
    if (marker === 0xda) return size; // the picture data begins
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size) return null;
      // Its length: 8 bytes, and 3 for each component. Any other, and the size may not be its own bytes.
      if (view.getUint16(at + 2) !== 8 + 3 * view.getUint8(at + 9)) return null;
      size = { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    } else if (!besideFrame(marker)) {
      return null;
    }
    const length = view.getUint16(at + 2);
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/** The size in the header of a WebP's first chunk. */
function webpSize(view: DataView): Size | null {
  switch (view.getUint32(12)) {
    case 0x56503858: // "VP8X"
      return {
        width: 1 + view.getUint16(24, true) + view.getUint8(26) * 0x10000,
        height: 1 + view.getUint16(27, true) + view.getUint8(29) * 0x10000,
      };
    case 0x56503820: // "VP8 "
      if (view.getUint16(23) !== 0x9d01 || view.getUint8(25) !== 0x2a) return null;
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    case 0x5650384c: { // "VP8L"
      if (view.getUint8(20) !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    default:
      return null;
  }
}

/**
 * A GIF's logical screen, given only when its first frame lies inside it: decoders extend the
 * picture to hold a frame that does not. The walk to that frame is strict, as in a JPEG.
 */
function gifSize(view: DataView): Size | null {
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const packed = view.getUint8(10);
  let at = 13;
  if (packed & 0x80) at += 3 * 2 ** ((packed & 7) + 1); // the global colour table
  while (view.getUint8(at) === 0x21) {
    at += 2; // an extension: past its label, then sub-blocks up to an empty one
    while (view.getUint8(at) !== 0) at += 1 + view.getUint8(at);
    at++;
  }
  if (view.getUint8(at) !== 0x2c) return null;
  const frameWidth = view.getUint16(at + 5, true);
  const frameHeight = view.getUint16(at + 7, true);
  if (frameWidth === 0 || frameHeight === 0) return null;
  if (view.getUint16(at + 1, true) + frameWidth > width) return null;
  if (view.getUint16(at + 3, true) + frameHeight > height) return null;
  return { width, height };
}

function bmpSize(view: DataView): Size | null {
  const headerSize = view.getUint32(14, true);
  if (headerSize === 12) {
    return { width: view.getUint16(18, true), height: view.getUint16(20, true) };
  }
  if (headerSize < 40) return null;
  // A negative height means that the rows are stored top down.
  return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)) };
}

function statedSize(view: DataView, kind: PictureKind): Size | null {
  switch (kind) {
    case "png":
      if (view.getUint32(12) !== 0x49484452) return null; // "IHDR"
      return { width: view.getUint32(16), height: view.getUint32(20) };
    case "gif":
      return gifSize(view);
    case "bmp":
      return bmpSize(view);
    case "webp":
      return webpSize(view);
    case "jpeg":
      return jpegSize(view);
  }
}

/** Width and height in pixels as the file's own header states them, or null when they cannot be read. Pure. */
export function pixelSize(
  bytes: Uint8Array,
  kind: PictureKind
): { width: number; height: number } | null {
  try {
    const size = statedSize(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), kind);
    return size && size.width > 0 && size.height > 0 ? size : null;
  } catch {
    return null; // a DataView throws on a read past the end: the header is cut short
  }
}

/** What the page's own picture decoder does. Tests stand in for it. */
export interface PictureTools {
  /** Width and height, learned without decoding the picture in full. Rejects when it cannot be opened. */
  size(blob: Blob): Promise<{ width: number; height: number }>;
  /** The picture's pixels, scaled down so that its longer side is at most `maxSide`. Never scaled up. */
  pixels(blob: Blob, maxSide: number): Promise<Pixels>;
  /** The text of the QR code in these pixels, or null when there is none, or once the signal aborts. Takes the pixels' buffer. */
  decode(pixels: Pixels, signal: AbortSignal): Promise<string | null>;
}

/**
 * The real tools: an image element on a blob address for the size, createImageBitmap and a canvas for
 * the pixels, and a worker for the decoder, which would freeze the window and can be stopped there.
 */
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

  decode(pixels, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(null);
      let worker: Worker;
      try {
        worker = new Worker(new URL("./qrWorker.ts", import.meta.url), { type: "module" });
      } catch {
        return resolve(null);
      }
      const finish = (text: string | null) => {
        worker.terminate();
        signal.removeEventListener("abort", stop);
        resolve(text);
      };
      const stop = () => finish(null);
      signal.addEventListener("abort", stop);
      worker.onmessage = (e: MessageEvent<{ text: string | null }>) => finish(e.data.text);
      worker.onerror = stop;
      worker.postMessage(pixels, [pixels.data.buffer]);
    });
  },
};

/** What a picture turned out to say, or a sentence for the user. */
export type QrRead = { ok: true; text: string } | { ok: false; reason: string };

const refuse = (reason: string): QrRead => ({ ok: false, reason });

/** Reads the QR code in a picture, within READ_DEADLINE_MS. Never rejects. */
export async function readQrFromImage(
  blob: Blob,
  tools: PictureTools = browserTools
): Promise<QrRead> {
  const read = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<QrRead>((resolve) => {
    timer = setTimeout(() => {
      // The answer first: what the abort ends may answer too.
      resolve(refuse("That picture took too long to read."));
      read.abort();
    }, READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([readPicture(blob, tools, read.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The read itself. Never rejects. Starts nothing more once the signal has aborted: its answer is not used then. */
async function readPicture(blob: Blob, tools: PictureTools, signal: AbortSignal): Promise<QrRead> {
  if (blob.size > MAX_FILE_BYTES) return refuse("That picture is too large.");
  try {
    const header = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
    signal.throwIfAborted();
    const kind = pictureKind(header);
    if (!kind) return refuse("That is not a picture this wallet can read.");

    // The file's own numbers: a webview may work an image's size out from its stated resolution.
    const size = pixelSize(header, kind);
    if (!size) return refuse("That picture could not be opened.");
    if (size.width * size.height > MAX_PIXELS) return refuse("That picture is too large.");
    // A webview picks its image reader by the stated type: state the kind that the bytes have.
    const picture = new Blob([blob], { type: `image/${kind}` });
    const shown = await tools.size(picture);
    signal.throwIfAborted();
    if (shown.width * shown.height > MAX_PIXELS) return refuse("That picture is too large.");

    // Its own size first: a small code in a large screenshot is lost when scaled down.
    const first = Math.min(Math.max(size.width, size.height), MAX_SIDE);
    for (const side of [first, ...SMALLER_SIDES.filter((smaller) => smaller < first)]) {
      const pixels = await tools.pixels(picture, side);
      signal.throwIfAborted();
      const text = await tools.decode(pixels, signal);
      signal.throwIfAborted();
      if (text !== null) return { ok: true, text };
    }
  } catch {
    return refuse("That picture could not be opened.");
  }
  return refuse("No QR code was found in that picture.");
}
