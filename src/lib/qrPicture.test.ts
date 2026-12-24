import { describe, expect, it, vi } from "vitest";
import encodeQR from "qr";
import {
  decodePixels,
  MAX_FILE_BYTES,
  pictureKind,
  readQrFromImage,
  type PictureTools,
  type Pixels,
} from "./qrPicture";
import { OTHER_ADDRESS } from "../test/fixtures";

const LINK = `radiant:${OTHER_ADDRESS}?amount=12.5`;

interface PaintOptions {
  /** Pixels per module. */
  scale?: number;
  /** Light modules around the code. */
  border?: number;
  /** The whole picture, with the code in its middle. Default: just the code and its border. */
  size?: [number, number];
  lightOnDark?: boolean;
  quarterTurn?: boolean;
}

/** A picture of a QR code that says `text`. */
function paint(text: string, options: PaintOptions = {}): Pixels {
  const { scale = 4, border = 4, lightOnDark = false, quarterTurn = false } = options;
  // The encoder draws a border of at least one module: ask for that one and add the rest here.
  const modules = encodeQR(text, "raw", { border: 1 });
  const side = modules.length * scale;
  const own = side + 2 * (border - 1) * scale;
  const [width, height] = options.size ?? [own, own];
  const left = (width - side) >> 1;
  const top = (height - side) >> 1;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const column = Math.floor((x - left) / scale);
      const row = Math.floor((y - top) / scale);
      const dark = quarterTurn
        ? modules[modules.length - 1 - column]?.[row]
        : modules[row]?.[column];
      const shade = Boolean(dark) !== lightOnDark ? 0 : 255;
      data.set([shade, shade, shade, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** Black and white dots with no code in them, the same on every run. */
function noise(width: number, height: number): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 1;
  for (let i = 0; i < data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const shade = seed >>> 31 ? 255 : 0;
    data.set([shade, shade, shade, 255], i);
  }
  return { width, height, data };
}

describe("decodePixels", () => {
  it("reads an address", () => {
    expect(decodePixels(paint(OTHER_ADDRESS))).toBe(OTHER_ADDRESS);
  });

  it("reads a .rxd name", () => {
    expect(decodePixels(paint("alice.rxd"))).toBe("alice.rxd");
  });

  it("reads a radiant: link with an amount", () => {
    expect(decodePixels(paint(LINK))).toBe(LINK);
  });

  it("reads a long link", () => {
    const long = `${LINK}&message=`.padEnd(400, "abcdefghij");
    expect(decodePixels(paint(long))).toBe(long);
  });

  it("reads a code with a border of one module", () => {
    expect(decodePixels(paint(OTHER_ADDRESS, { border: 1 }))).toBe(OTHER_ADDRESS);
  });

  it("reads a small code inside a large blank picture", () => {
    expect(decodePixels(paint(OTHER_ADDRESS, { size: [3000, 2000] }))).toBe(OTHER_ADDRESS);
  });

  it("reads a light code on a dark ground", () => {
    expect(decodePixels(paint(OTHER_ADDRESS, { lightOnDark: true }))).toBe(OTHER_ADDRESS);
  });

  it("reads a code turned a quarter turn", () => {
    expect(decodePixels(paint(OTHER_ADDRESS, { quarterTurn: true }))).toBe(OTHER_ADDRESS);
  });

  it("finds nothing in noise", () => {
    expect(decodePixels(noise(400, 400))).toBeNull();
  });

  it("finds nothing in an empty picture", () => {
    expect(decodePixels({ width: 0, height: 0, data: new Uint8ClampedArray(0) })).toBeNull();
  });
});

const ascii = (text: string) => new TextEncoder().encode(text);
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const JPEG = Uint8Array.of(0xff, 0xd8, 0xff);

describe("pictureKind", () => {
  it("knows PNG, JPEG, WebP, GIF and BMP by their first bytes", () => {
    expect(pictureKind(PNG)).toBe("png");
    expect(pictureKind(Uint8Array.of(...JPEG, 0xe0, 0x00))).toBe("jpeg");
    expect(pictureKind(ascii("RIFF\x24\x00\x00\x00WEBPVP8 "))).toBe("webp");
    expect(pictureKind(ascii("GIF87a"))).toBe("gif");
    expect(pictureKind(ascii("GIF89a"))).toBe("gif");
    expect(pictureKind(ascii("BM\x36\x00"))).toBe("bmp");
  });

  it("refuses an SVG and a web page, whatever they are called", () => {
    for (const start of ["<svg xmlns=", "<?xml version=", "<!DOCTYPE html>", "<html><body>"]) {
      expect(pictureKind(ascii(start))).toBeNull();
    }
  });

  it("refuses other files that share part of a signature", () => {
    expect(pictureKind(ascii("RIFF\x24\x00\x00\x00WAVEfmt "))).toBeNull();
    expect(pictureKind(ascii("GIF88a"))).toBeNull();
  });

  it("refuses bytes shorter than a signature", () => {
    expect(pictureKind(new Uint8Array(0))).toBeNull();
    for (const whole of [PNG, JPEG, ascii("RIFF\x24\x00\x00\x00WEBP"), ascii("GIF89a"), ascii("BM")]) {
      expect(pictureKind(whole.slice(0, -1))).toBeNull();
    }
  });
});

describe("readQrFromImage", () => {
  const png = new Blob([PNG]);

  /** Stand-in tools for a picture of this size, which shows `at(side)` when asked for `side`. */
  function toolsFor(width: number, height: number, at: (side: number) => Pixels) {
    return {
      size: vi.fn<PictureTools["size"]>(async () => ({ width, height })),
      pixels: vi.fn<PictureTools["pixels"]>(async (_blob, maxSide) => at(maxSide)),
    };
  }
  const sidesAsked = (tools: ReturnType<typeof toolsFor>) =>
    tools.pixels.mock.calls.map(([, side]) => side);

  const code = paint(OTHER_ADDRESS);
  const nothing = noise(100, 100);

  it("refuses a file over 40 MB without opening it", async () => {
    const tools = toolsFor(100, 100, () => code);
    const slice = vi.fn(() => png);
    const huge = { size: MAX_FILE_BYTES + 1, slice } as unknown as Blob;
    expect(await readQrFromImage(huge, tools)).toEqual({
      ok: false,
      reason: "That picture is too large.",
    });
    expect(slice).not.toHaveBeenCalled();
    expect(tools.size).not.toHaveBeenCalled();
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("reads a file of exactly 40 MB", async () => {
    const full = { size: MAX_FILE_BYTES, slice: () => png } as unknown as Blob;
    expect(await readQrFromImage(full, toolsFor(100, 100, () => code))).toEqual({
      ok: true,
      text: OTHER_ADDRESS,
    });
  });

  it("refuses a file that is not a picture without opening it", async () => {
    const tools = toolsFor(100, 100, () => code);
    const page = new File(["<!DOCTYPE html><html></html>"], "code.png", { type: "image/png" });
    expect(await readQrFromImage(page, tools)).toEqual({
      ok: false,
      reason: "That is not a picture this wallet can read.",
    });
    expect(tools.size).not.toHaveBeenCalled();
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("refuses a picture of more than 50 million pixels before it is decoded", async () => {
    const tools = toolsFor(20_000, 20_000, () => code);
    expect(await readQrFromImage(png, tools)).toEqual({
      ok: false,
      reason: "That picture is too large.",
    });
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("reads a picture of exactly 50 million pixels", async () => {
    const tools = toolsFor(10_000, 5_000, () => code);
    expect(await readQrFromImage(png, tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
  });

  it("says so when the picture cannot be opened", async () => {
    const tools = toolsFor(100, 100, () => code);
    tools.size.mockRejectedValue(new Error("cut short"));
    expect(await readQrFromImage(png, tools)).toEqual({
      ok: false,
      reason: "That picture could not be opened.",
    });
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("says so when the picture cannot be decoded", async () => {
    const tools = toolsFor(100, 100, () => code);
    tools.pixels.mockRejectedValue(new Error("damaged"));
    expect(await readQrFromImage(png, tools)).toEqual({
      ok: false,
      reason: "That picture could not be opened.",
    });
  });

  it("reads the code", async () => {
    const tools = toolsFor(code.width, code.height, () => code);
    expect(await readQrFromImage(png, tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
    expect(sidesAsked(tools)).toEqual([code.width]);
  });

  it("tries smaller sizes when the full size shows nothing", async () => {
    const tools = toolsFor(6000, 4000, (side) => (side === 1600 ? code : nothing));
    expect(await readQrFromImage(png, tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
    expect(sidesAsked(tools)).toEqual([4096, 1600]);
  });

  it("starts at the picture's own size, where a small code in a screenshot is sharpest", async () => {
    const tools = toolsFor(2160, 3840, () => nothing);
    await readQrFromImage(png, tools);
    expect(sidesAsked(tools)).toEqual([3840, 1600, 800]);
  });

  it("never asks for a size larger than the picture", async () => {
    const medium = toolsFor(1000, 700, () => nothing);
    await readQrFromImage(png, medium);
    expect(sidesAsked(medium)).toEqual([1000, 800]);

    const small = toolsFor(300, 200, () => nothing);
    await readQrFromImage(png, small);
    expect(sidesAsked(small)).toEqual([300]);
  });

  it("says so when there is no code", async () => {
    expect(await readQrFromImage(png, toolsFor(100, 100, () => nothing))).toEqual({
      ok: false,
      reason: "No QR code was found in that picture.",
    });
  });

  it("never rejects", async () => {
    const unopened = { ok: false, reason: "That picture could not be opened." };
    const tools = toolsFor(100, 100, () => code);
    tools.size.mockImplementation(() => {
      throw new Error("thrown at once");
    });
    expect(await readQrFromImage(png, tools)).toEqual(unopened);

    // A file moved or deleted after it was chosen: its bytes can no longer be read.
    const gone = {
      size: 10,
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("gone")) }),
    } as unknown as Blob;
    expect(await readQrFromImage(gone, toolsFor(100, 100, () => code))).toEqual(unopened);
  });
});
