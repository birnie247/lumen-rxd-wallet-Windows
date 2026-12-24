import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import encodeQR from "qr";
import {
  browserTools,
  decodePixels,
  HEADER_BYTES,
  MAX_FILE_BYTES,
  pictureKind,
  pixelSize,
  READ_DEADLINE_MS,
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

/** The lowest `count` bytes of `value`, least significant first. */
const little = (value: number, count: number) =>
  Array.from({ length: count }, (_, i) => Math.floor(value / 256 ** i) & 0xff);
const big = (value: number, count: number) => little(value, count).reverse();

// Each header stops at the last byte its size is read from.
const pngHeader = (width: number, height: number) =>
  Uint8Array.of(...PNG, ...big(13, 4), ...ascii("IHDR"), ...big(width, 4), ...big(height, 4));
/** A GIF's signature and logical screen. `packed` says whether a global colour table follows, and its size. */
const gifScreen = (width: number, height: number, packed = 0) => [
  ...ascii("GIF89a"), ...little(width, 2), ...little(height, 2), packed, 0, 0,
];
/** A GIF's image descriptor, up to its height. */
const gifImage = (left: number, top: number, width: number, height: number) => [
  0x2c, ...little(left, 2), ...little(top, 2), ...little(width, 2), ...little(height, 2),
];
const gifHeader = (width: number, height: number) =>
  Uint8Array.of(...gifScreen(width, height), ...gifImage(0, 0, width, height));
/** The extension that most GIFs hold before each image. */
const GRAPHIC_CONTROL = [0x21, 0xf9, 4, 1, 10, 0, 0, 0];
const bmpHeader = (width: number, height: number) =>
  Uint8Array.of(...ascii("BM"), ...Array(12).fill(0), ...little(40, 4), ...little(width, 4), ...little(height, 4));
const shortBmpHeader = (width: number, height: number) =>
  Uint8Array.of(...ascii("BM"), ...Array(12).fill(0), ...little(12, 4), ...little(width, 2), ...little(height, 2));
const webp = (form: string, ...data: number[]) =>
  Uint8Array.of(...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii(form), 0, 0, 0, 0, ...data);
const webpExtended = (width: number, height: number) =>
  webp("VP8X", 0, 0, 0, 0, ...little(width - 1, 3), ...little(height - 1, 3));
const webpLossy = (width: number, height: number) =>
  webp("VP8 ", 0, 0, 0, 0x9d, 0x01, 0x2a, ...little(width, 2), ...little(height, 2));
const webpLossless = (width: number, height: number) =>
  webp("VP8L", 0x2f, ...little(width - 1 + (height - 1) * 2 ** 14, 4));

/** A JPEG segment: its marker, its length, its data. */
const segment = (marker: number, data: ArrayLike<number>) =>
  Uint8Array.of(0xff, marker, ...big(data.length + 2, 2), ...Array.from(data));
/** A frame header for a picture of three components (colour) or one (grey), three bytes each. */
const frame = (marker: number, width: number, height: number, components = 3) =>
  segment(marker, [8, ...big(height, 2), ...big(width, 2), components, ...Array(3 * components).fill(1)]);
/** A JPEG of these parts, up to the marker its picture data begins with. */
const jpeg = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from([0xff, 0xd8, ...parts.flatMap((part) => Array.from(part)), 0xff, 0xda]);

describe("pixelSize", () => {
  const screen = { width: 3840, height: 2160 };

  it("reads a PNG's size", () => {
    expect(pixelSize(pngHeader(3840, 2160), "png")).toEqual(screen);
  });

  it("reads a GIF's size", () => {
    expect(pixelSize(gifHeader(3840, 2160), "gif")).toEqual(screen);
  });

  it("reads a GIF's size past the extensions before its first image", () => {
    const loops = [0x21, 0xff, 11, ...ascii("NETSCAPE2.0"), 3, 1, 0, 0, 0];
    // Its text holds an image descriptor, which is not the picture's, over two sub-blocks.
    const comment = [0x21, 0xfe, 9, ...gifImage(0, 0, 9000, 9000), 2, 0x2c, 0x3b, 0];
    const image = gifImage(0, 0, 3840, 2160);
    for (const before of [GRAPHIC_CONTROL, [...loops, ...comment, ...GRAPHIC_CONTROL], [0x21, 0xfe, 0]]) {
      const bytes = Uint8Array.of(...gifScreen(3840, 2160), ...before, ...image);
      expect(pixelSize(bytes, "gif")).toEqual(screen);
    }
  });

  it("reads a GIF's size past a global colour table of each size", () => {
    for (let n = 0; n < 8; n++) {
      // Filled with the trailer's byte: a table skipped short or long does not lead to the image.
      const table = Array(3 * 2 ** (n + 1)).fill(0x3b);
      const bytes = Uint8Array.of(...gifScreen(3840, 2160, 0x80 | n), ...table, ...gifImage(0, 0, 3840, 2160));
      expect(pixelSize(bytes, "gif"), `size ${n}`).toEqual(screen);
      // The size bits mean nothing when no table is there; the other bits never do.
      const none = Uint8Array.of(...gifScreen(3840, 2160, 0x78 | n), ...gifImage(0, 0, 3840, 2160));
      expect(pixelSize(none, "gif"), `size ${n}, no table`).toEqual(screen);
    }
  });

  it("gives a GIF's logical screen when its first frame lies inside it", () => {
    for (const image of [gifImage(0, 0, 64, 48), gifImage(3776, 2112, 64, 48)]) {
      expect(pixelSize(Uint8Array.of(...gifScreen(3840, 2160), ...image), "gif")).toEqual(screen);
    }
  });

  it("finds no size in a GIF whose first frame is larger than its screen, or placed outside it", () => {
    // Decoders extend the picture to hold such a frame.
    for (const image of [
      gifImage(0, 0, 65, 48),
      gifImage(0, 0, 64, 49),
      gifImage(1, 0, 64, 48),
      gifImage(0, 1, 64, 48),
      gifImage(3000, 2000, 64, 48),
      gifImage(65_535, 65_535, 1, 1),
    ]) {
      const bytes = Uint8Array.of(...gifScreen(64, 48), ...GRAPHIC_CONTROL, ...image);
      expect(pixelSize(bytes, "gif"), String(image)).toBeNull();
    }
  });

  it("finds no size in a GIF whose first frame has no width or no height", () => {
    for (const image of [gifImage(0, 0, 0, 48), gifImage(0, 0, 64, 0)]) {
      expect(pixelSize(Uint8Array.of(...gifScreen(64, 48), ...image), "gif")).toBeNull();
    }
  });

  it("finds no size in a GIF cut off before its first image", () => {
    const table = Array(6).fill(0);
    const whole = Uint8Array.of(...gifScreen(64, 48, 0x80), ...table, ...GRAPHIC_CONTROL, ...gifImage(0, 0, 64, 48));
    expect(pixelSize(whole, "gif")).toEqual({ width: 64, height: 48 });
    for (let length = 0; length < whole.length; length++) {
      expect(pixelSize(whole.subarray(0, length), "gif"), `length ${length}`).toBeNull();
    }
  });

  it("finds no size in a GIF that ends, or holds something else, before its first image", () => {
    for (const block of [0x3b, 0x00, 0x20, 0x2d, 0xff]) {
      const bytes = Uint8Array.of(...gifScreen(64, 48), block, ...gifImage(0, 0, 64, 48));
      expect(pixelSize(bytes, "gif")).toBeNull();
    }
  });

  it("reads a BMP's size, also with the rows stored top down", () => {
    expect(pixelSize(bmpHeader(3840, 2160), "bmp")).toEqual(screen);
    expect(pixelSize(bmpHeader(3840, -2160), "bmp")).toEqual(screen);
  });

  it("reads a BMP's size from the old short header", () => {
    expect(pixelSize(shortBmpHeader(3840, 2160), "bmp")).toEqual(screen);
  });

  it("reads a WebP's size in its three forms", () => {
    expect(pixelSize(webpExtended(3840, 2160), "webp")).toEqual(screen);
    expect(pixelSize(webpLossy(3840, 2160), "webp")).toEqual(screen);
    expect(pixelSize(webpLossless(3840, 2160), "webp")).toEqual(screen);
    // The largest each can say: no bit is lost or taken from the other number.
    expect(pixelSize(webpExtended(2 ** 24, 1), "webp")).toEqual({ width: 2 ** 24, height: 1 });
    expect(pixelSize(webpLossless(1, 16384), "webp")).toEqual({ width: 1, height: 16384 });
  });

  it("leaves the scaling bits out of a lossy WebP's size", () => {
    expect(pixelSize(webpLossy(3840 + 0x4000, 2160 + 0x8000), "webp")).toEqual(screen);
  });

  it("reads a JPEG's size past its metadata", () => {
    // The metadata holds a frame header of its own (a thumbnail has one), which is not the picture's.
    const metadata = new Uint8Array(60_000);
    metadata.set(frame(0xc0, 160, 90), 100);
    const bytes = jpeg(segment(0xe1, metadata), segment(0xc4, [0, 0]), frame(0xc0, 3840, 2160));
    expect(pixelSize(bytes, "jpeg")).toEqual(screen);
  });

  it("reads a JPEG's size past filler bytes", () => {
    const bytes = jpeg([0xff, 0xff], frame(0xc0, 3840, 2160));
    expect(pixelSize(bytes, "jpeg")).toEqual(screen);
  });

  it("reads a progressive JPEG's size", () => {
    expect(pixelSize(jpeg(frame(0xc2, 3840, 2160)), "jpeg")).toEqual(screen);
  });

  it("reads a JPEG's size when its tables come between the frame header and the picture data", () => {
    const start = segment(0xe0, [...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    const quantization = segment(0xdb, new Uint8Array(65));
    const huffman = segment(0xc4, new Uint8Array(29));
    const restart = segment(0xdd, [0, 4]);
    // Baseline, then progressive.
    for (const marker of [0xc0, 0xc2]) {
      const picture = frame(marker, 3840, 2160);
      expect(pixelSize(jpeg(start, quantization, picture, huffman), "jpeg")).toEqual(screen);
      expect(pixelSize(jpeg(start, picture, quantization, huffman, restart), "jpeg")).toEqual(screen);
    }
  });

  it("reads a grey JPEG's size", () => {
    expect(pixelSize(jpeg(frame(0xc0, 3840, 2160, 1)), "jpeg")).toEqual(screen);
  });

  it("finds no size in a JPEG whose frame header is shorter than its format defines", () => {
    const whole = frame(0xc0, 100, 100); // its length is 17
    for (let length = 2; length < 17; length++) {
      const cut = whole.slice(0, 2 + length);
      cut[3] = length;
      // The picture data begins right after it, with bytes that could pass for the rest of a size.
      const bytes = jpeg(cut, [0xff, 0xda], Array(20).fill(1));
      expect(pixelSize(bytes, "jpeg"), `length ${length}`).toBeNull();
    }
  });

  it("finds no size in a JPEG whose frame header is longer than its format defines", () => {
    const long = Uint8Array.of(...frame(0xc0, 100, 100), 0, 0, 0);
    long[3] = 20;
    expect(pixelSize(jpeg(long), "jpeg")).toBeNull();
  });

  it("finds no size in a JPEG with two frame headers", () => {
    const small = frame(0xc0, 100, 100);
    const large = frame(0xc2, 20_000, 20_000);
    expect(pixelSize(jpeg(small, large), "jpeg")).toBeNull();
    expect(pixelSize(jpeg(small, segment(0xc4, [0, 0]), large), "jpeg")).toBeNull();
    expect(pixelSize(jpeg(small, small), "jpeg")).toBeNull();
  });

  it("finds no size in a JPEG whose data begins before any frame header", () => {
    const bytes = jpeg(segment(0xda, [0, 0]), frame(0xc0, 3840, 2160));
    expect(pixelSize(bytes, "jpeg")).toBeNull();
  });

  it("finds no size when a JPEG segment's length does not fit", () => {
    const after = frame(0xc0, 3840, 2160);
    expect(pixelSize(jpeg([0xff, 0xe0, 0, 1], after), "jpeg")).toBeNull();
    expect(pixelSize(jpeg([0xff, 0xe0, 0, 0], after), "jpeg")).toBeNull();
    expect(pixelSize(jpeg([0xff, 0xe0, 0xff, 0xff], after), "jpeg")).toBeNull();
  });

  it("reads a JPEG's size past every segment that may come before the frame header", () => {
    for (const marker of [0xc4, 0xcc, 0xdb, 0xdd, 0xe0, 0xef, 0xfe]) {
      const bytes = jpeg(segment(marker, [0, 0]), frame(0xc0, 3840, 2160));
      expect(pixelSize(bytes, "jpeg")).toEqual(screen);
    }
  });

  it("finds no size in a JPEG that hides its frame header behind a stuffed byte", () => {
    // A decoder passes over FF 00 and finds the large frame. Skipping FF 00 by the "length"
    // after it lands on the small one, inside what the decoder takes for a comment.
    const large = frame(0xc0, 20_000, 20_000);
    const comment = segment(0xfe, frame(0xc0, 100, 100));
    const bytes = jpeg([0xff, 0x00, ...big(2 + large.length + 4, 2)], large, comment);
    expect(pixelSize(bytes, "jpeg")).toBeNull();
  });

  it("finds no size in a JPEG with a marker that has no place before the frame header", () => {
    for (const marker of [0x01, 0x02, 0xbf, 0xc8, 0xd0, 0xd7, 0xd8, 0xd9, 0xdc, 0xde, 0xdf, 0xf0, 0xfd]) {
      const after = frame(0xc0, 3840, 2160);
      expect(pixelSize(jpeg([0xff, marker], after), "jpeg")).toBeNull();
      expect(pixelSize(jpeg(segment(marker, [0, 0]), after), "jpeg")).toBeNull();
    }
  });

  it("finds no size in a JPEG with something else where a segment should start", () => {
    expect(pixelSize(jpeg([0x00], frame(0xc0, 3840, 2160)), "jpeg")).toBeNull();
  });

  it("finds no size in bytes that stop short", () => {
    const whole = [
      pngHeader(3840, 2160),
      gifHeader(3840, 2160),
      bmpHeader(3840, 2160),
      shortBmpHeader(3840, 2160),
      webpExtended(3840, 2160),
      webpLossy(3840, 2160),
      webpLossless(3840, 2160),
      jpeg(segment(0xe0, [1, 2, 3]), frame(0xc0, 3840, 2160)),
    ];
    for (const bytes of whole) {
      const kind = pictureKind(bytes)!;
      expect(pixelSize(bytes, kind)).toEqual(screen);
      for (let length = 0; length < bytes.length; length++) {
        // A view on the whole header: what lies past its end must not be read either.
        expect(pixelSize(bytes.subarray(0, length), kind)).toBeNull();
      }
    }
  });

  it("finds no size when the header is not the one its kind has", () => {
    const noIhdr = pngHeader(3840, 2160);
    noIhdr[12] = 0;
    const oddBmp = bmpHeader(3840, 2160);
    oddBmp[14] = 13;
    const noStartCode = webpLossy(3840, 2160);
    noStartCode[23] = 0;
    const noSignature = webpLossless(3840, 2160);
    noSignature[20] = 0;
    expect(pixelSize(noIhdr, "png")).toBeNull();
    expect(pixelSize(oddBmp, "bmp")).toBeNull();
    expect(pixelSize(noStartCode, "webp")).toBeNull();
    expect(pixelSize(noSignature, "webp")).toBeNull();
    expect(pixelSize(webp("ALPH", ...Array(20).fill(1)), "webp")).toBeNull();
  });

  it("finds no size when the width or the height is zero", () => {
    for (const [width, height] of [[0, 100], [100, 0]]) {
      expect(pixelSize(pngHeader(width, height), "png")).toBeNull();
      expect(pixelSize(gifHeader(width, height), "gif")).toBeNull();
      expect(pixelSize(bmpHeader(width, height), "bmp")).toBeNull();
      expect(pixelSize(shortBmpHeader(width, height), "bmp")).toBeNull();
      expect(pixelSize(webpLossy(width, height), "webp")).toBeNull();
      expect(pixelSize(jpeg(frame(0xc0, width, height)), "jpeg")).toBeNull();
    }
    expect(pixelSize(bmpHeader(-100, 100), "bmp")).toBeNull();
  });
});

describe("readQrFromImage", () => {
  const png = (width: number, height: number) => new Blob([pngHeader(width, height)]);

  /** Stand-in tools for a picture of this size, which shows `at(side)` when asked for `side`. */
  function toolsFor(width: number, height: number, at: (side: number) => Pixels) {
    return {
      size: vi.fn<PictureTools["size"]>(async () => ({ width, height })),
      pixels: vi.fn<PictureTools["pixels"]>(async (_blob, maxSide) => at(maxSide)),
      decode: vi.fn<PictureTools["decode"]>(async (pixels) => decodePixels(pixels)),
    };
  }
  const sidesAsked = (tools: ReturnType<typeof toolsFor>) =>
    tools.pixels.mock.calls.map(([, side]) => side);

  const code = paint(OTHER_ADDRESS);
  const nothing = noise(100, 100);

  it("refuses a file over 40 MB without opening it", async () => {
    const tools = toolsFor(100, 100, () => code);
    const slice = vi.fn(() => png(100, 100));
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
    const full = { size: MAX_FILE_BYTES, slice: () => png(100, 100) } as unknown as Blob;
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
    expect(await readQrFromImage(png(20_000, 20_000), tools)).toEqual({
      ok: false,
      reason: "That picture is too large.",
    });
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("reads a picture of exactly 50 million pixels", async () => {
    const tools = toolsFor(10_000, 5_000, () => code);
    expect(await readQrFromImage(png(10_000, 5_000), tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
  });

  it("says so when the picture cannot be opened", async () => {
    const tools = toolsFor(100, 100, () => code);
    tools.size.mockRejectedValue(new Error("cut short"));
    expect(await readQrFromImage(png(100, 100), tools)).toEqual({
      ok: false,
      reason: "That picture could not be opened.",
    });
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("says so when the picture cannot be decoded", async () => {
    const tools = toolsFor(100, 100, () => code);
    tools.pixels.mockRejectedValue(new Error("damaged"));
    expect(await readQrFromImage(png(100, 100), tools)).toEqual({
      ok: false,
      reason: "That picture could not be opened.",
    });
  });

  it("reads the code", async () => {
    const tools = toolsFor(code.width, code.height, () => code);
    expect(await readQrFromImage(png(code.width, code.height), tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
    expect(sidesAsked(tools)).toEqual([code.width]);
  });

  it("tries smaller sizes when the full size shows nothing", async () => {
    const tools = toolsFor(6000, 4000, (side) => (side === 1600 ? code : nothing));
    expect(await readQrFromImage(png(6000, 4000), tools)).toEqual({ ok: true, text: OTHER_ADDRESS });
    expect(sidesAsked(tools)).toEqual([4096, 1600]);
  });

  it("starts at the picture's own size, where a small code in a screenshot is sharpest", async () => {
    const tools = toolsFor(2160, 3840, () => nothing);
    await readQrFromImage(png(2160, 3840), tools);
    expect(sidesAsked(tools)).toEqual([3840, 1600, 800]);
  });

  it("never asks for a size larger than the picture", async () => {
    const medium = toolsFor(1000, 700, () => nothing);
    await readQrFromImage(png(1000, 700), medium);
    expect(sidesAsked(medium)).toEqual([1000, 800]);

    const small = toolsFor(300, 200, () => nothing);
    await readQrFromImage(png(300, 200), small);
    expect(sidesAsked(small)).toEqual([300]);
  });

  it("refuses a picture whose own header says 20,000 by 20,000, whatever the webview says", async () => {
    const tools = toolsFor(200, 200, () => code);
    const huge = new Blob([jpeg(frame(0xc0, 20_000, 20_000))]);
    expect(await readQrFromImage(huge, tools)).toEqual({
      ok: false,
      reason: "That picture is too large.",
    });
    expect(tools.size).not.toHaveBeenCalled();
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("refuses a picture the webview says is too large, whatever its header says", async () => {
    const tools = toolsFor(20_000, 20_000, () => code);
    expect(await readQrFromImage(png(200, 200), tools)).toEqual({
      ok: false,
      reason: "That picture is too large.",
    });
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("says so when the picture's size cannot be read from the file", async () => {
    const tools = toolsFor(100, 100, () => code);
    expect(await readQrFromImage(new Blob([PNG]), tools)).toEqual({
      ok: false,
      reason: "That picture could not be opened.",
    });
    expect(tools.size).not.toHaveBeenCalled();
    expect(tools.pixels).not.toHaveBeenCalled();
  });

  it("tries a picture at its real size when the webview reports a smaller one", async () => {
    const tools = toolsFor(1920, 1080, () => nothing);
    await readQrFromImage(png(3840, 2160), tools);
    expect(sidesAsked(tools)).toEqual([3840, 1600, 800]);
  });

  it("reads the start of the file once", async () => {
    const file = png(100, 100);
    const slice = vi.spyOn(file, "slice");
    await readQrFromImage(file, toolsFor(100, 100, () => code));
    expect(slice.mock.calls).toEqual([[0, HEADER_BYTES]]);
  });

  it("hands the tools a picture of the kind its bytes are, whatever type the file states", async () => {
    for (const stated of ["image/svg+xml", "application/pdf", "image/jpeg", ""]) {
      const tools = toolsFor(100, 100, () => code);
      const bytes = pngHeader(100, 100);
      await readQrFromImage(new File([bytes], "code.svg", { type: stated }), tools);
      for (const [given] of [...tools.size.mock.calls, ...tools.pixels.mock.calls]) {
        expect(given.type).toBe("image/png");
        expect(new Uint8Array(await given.arrayBuffer())).toEqual(bytes);
      }
      expect(tools.size).toHaveBeenCalledTimes(1);
      expect(tools.pixels).toHaveBeenCalledTimes(1);
    }
    const jpegTools = toolsFor(100, 100, () => code);
    await readQrFromImage(new Blob([jpeg(frame(0xc0, 100, 100))], { type: "image/png" }), jpegTools);
    expect(jpegTools.size.mock.calls[0][0].type).toBe("image/jpeg");
    expect(jpegTools.pixels.mock.calls[0][0].type).toBe("image/jpeg");
  });

  it("says so when there is no code", async () => {
    expect(await readQrFromImage(png(100, 100), toolsFor(100, 100, () => nothing))).toEqual({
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
    expect(await readQrFromImage(png(100, 100), tools)).toEqual(unopened);

    // A file moved or deleted after it was chosen: its bytes can no longer be read.
    const gone = {
      size: 10,
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("gone")) }),
    } as unknown as Blob;
    expect(await readQrFromImage(gone, toolsFor(100, 100, () => code))).toEqual(unopened);
  });

  it("asks the decoder for each size through the tools, and stops at the first answer", async () => {
    // One pixel each: only the decoder's word can make a code of them.
    const dot = (side: number): Pixels => ({ width: side, height: 1, data: new Uint8ClampedArray(4) });
    const tools = toolsFor(6000, 4000, dot);
    tools.decode.mockImplementation(async ({ width }) => (width === 1600 ? "alice.rxd" : null));
    expect(await readQrFromImage(png(6000, 4000), tools)).toEqual({ ok: true, text: "alice.rxd" });
    expect(tools.decode.mock.calls.map(([pixels]) => pixels.width)).toEqual([4096, 1600]);
  });

  describe("the deadline", () => {
    const tooLong = { ok: false, reason: "That picture took too long to read." };
    const never = () => new Promise<never>(() => {});

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    /** Starts a read. Its file answers at once, so that only the tools take time. */
    function start(tools: PictureTools, bytes: () => Promise<unknown> = async () => pngHeader(6000, 4000)) {
      const file = { size: 100, slice: () => ({ arrayBuffer: bytes }) } as unknown as Blob;
      const answered = vi.fn();
      void readQrFromImage(file, tools).then(answered);
      return answered;
    }
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it("says so when the picture takes too long to read", async () => {
      const tools = toolsFor(6000, 4000, () => nothing);
      tools.decode.mockImplementation(never);
      const answered = start(tools);
      await wait(READ_DEADLINE_MS - 1);
      expect(answered).not.toHaveBeenCalled();
      const [, signal] = tools.decode.mock.calls[0];
      expect(signal.aborted).toBe(false);
      await wait(1);
      expect(answered.mock.calls).toEqual([[tooLong]]);
      expect(signal.aborted).toBe(true);
    });

    it("gives up at the deadline when the file's bytes never come", async () => {
      const answered = start(toolsFor(6000, 4000, () => code), never);
      await wait(READ_DEADLINE_MS);
      expect(answered.mock.calls).toEqual([[tooLong]]);
    });

    it("gives up at the deadline when the picture's size never comes", async () => {
      const tools = toolsFor(6000, 4000, () => code);
      let answer!: (size: { width: number; height: number }) => void;
      tools.size.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const answered = start(tools);
      await wait(READ_DEADLINE_MS);
      expect(answered.mock.calls).toEqual([[tooLong]]);
      // Its late answer starts nothing.
      answer({ width: 6000, height: 4000 });
      await wait(0);
      expect(tools.pixels).not.toHaveBeenCalled();
    });

    it("gives up at the deadline when its pixels never come", async () => {
      const tools = toolsFor(6000, 4000, () => code);
      let answer!: (pixels: Pixels) => void;
      tools.pixels.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const answered = start(tools);
      await wait(READ_DEADLINE_MS);
      expect(answered.mock.calls).toEqual([[tooLong]]);
      answer(code);
      await wait(0);
      expect(tools.decode).not.toHaveBeenCalled();
    });

    it("counts the deadline from the start of the read, not per size", async () => {
      const tools = toolsFor(6000, 4000, () => nothing);
      const third = Math.ceil(READ_DEADLINE_MS / 3) + 1;
      tools.decode.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, third, null)));
      const answered = start(tools);
      await wait(READ_DEADLINE_MS - 1);
      expect(tools.decode).toHaveBeenCalledTimes(3);
      expect(answered).not.toHaveBeenCalled();
      await wait(1);
      expect(answered.mock.calls).toEqual([[tooLong]]);
    });

    it.each([
      ["with more sizes to try", 6000, 4000],
      ["at the last size", 300, 200],
    ])("asks for nothing more once the deadline has stopped the decoder, %s", async (_, width, height) => {
      const tools = toolsFor(width, height, () => nothing);
      // As the real decoder does: null when it is stopped.
      tools.decode.mockImplementation(
        (_pixels, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)))
      );
      const answered = start(tools, async () => pngHeader(width, height));
      await wait(READ_DEADLINE_MS);
      expect(answered.mock.calls).toEqual([[tooLong]]);
      expect(tools.pixels).toHaveBeenCalledTimes(1);
    });

    it("leaves no timer behind when the picture is read in time", async () => {
      const answered = start(toolsFor(6000, 4000, () => code));
      await wait(0);
      expect(answered.mock.calls).toEqual([[{ ok: true, text: OTHER_ADDRESS }]]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("browserTools.decode", () => {
  /** Stands in for the browser's Worker: a test answers for it. */
  class StandInWorker {
    static started: StandInWorker[] = [];
    onmessage: ((event: { data: { text: string | null } }) => void) | null = null;
    onerror: (() => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();
    constructor(readonly url: URL, readonly options: WorkerOptions) {
      StandInWorker.started.push(this);
    }
  }
  const pixels = noise(10, 10);

  beforeEach(() => {
    StandInWorker.started = [];
    vi.stubGlobal("Worker", StandInWorker);
  });
  afterEach(() => void vi.unstubAllGlobals());

  it("hands the pixels over to a worker, and ends the worker when it has answered", async () => {
    const decoding = browserTools.decode(pixels, new AbortController().signal);
    const [worker] = StandInWorker.started;
    expect(worker.url.href).toMatch(/\/qrWorker\.ts$/);
    expect(worker.options).toEqual({ type: "module" });
    expect(worker.postMessage.mock.calls).toEqual([[pixels, [pixels.data.buffer]]]);
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.onmessage!({ data: { text: "alice.rxd" } });
    expect(await decoding).toBe("alice.rxd");
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("ends the worker and finds nothing when the read is stopped", async () => {
    const read = new AbortController();
    const decoding = browserTools.decode(pixels, read.signal);
    read.abort();
    expect(StandInWorker.started[0].terminate).toHaveBeenCalledTimes(1);
    expect(await decoding).toBeNull();
  });

  it("starts no worker for a read that is already stopped", async () => {
    expect(await browserTools.decode(pixels, AbortSignal.abort())).toBeNull();
    expect(StandInWorker.started).toEqual([]);
  });

  it("finds nothing when the worker fails", async () => {
    const decoding = browserTools.decode(pixels, new AbortController().signal);
    const [worker] = StandInWorker.started;
    worker.onerror!();
    expect(await decoding).toBeNull();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("finds nothing when no worker can be started", async () => {
    vi.stubGlobal("Worker", function () {
      throw new Error("refused");
    });
    expect(await browserTools.decode(pixels, new AbortController().signal)).toBeNull();
  });
});
