/**
 * A PNG reader for the tests: the inverse of `lib/png.ts`, and deliberately
 * an independent one.
 *
 * `lib/png.ts` writes an image; this reads it back the way any decoder does —
 * walk the chunks, inflate the pixel data, undo the per-scanline filter — so
 * a test can assert on the PIXELS rather than on the bytes the writer chose.
 * Sharing code between the two would make them agree by construction, which
 * is exactly what must not be assumed of an image nothing else in the repo
 * produces.
 */

import { inflateSync } from "node:zlib";

export interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  /** One byte per pixel, row-major (greyscale, which is all lib/png writes). */
  pixels: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The chunk types a PNG carries, in order, so a test can assert on them. */
export function pngChunkTypes(png: Uint8Array): string[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const types: string[] = [];
  let at = SIGNATURE.length;
  while (at < png.length) {
    const length = view.getUint32(at);
    types.push(String.fromCharCode(...png.subarray(at + 4, at + 8)));
    at += length + 12;
  }
  return types;
}

/**
 * The image, or a thrown error naming what is wrong with the file: a bad
 * signature, a truncated chunk, or a colour type this reader does not cover
 * (only 8-bit greyscale, which is what `lib/png.ts` writes).
 */
export function decodePng(png: Uint8Array): DecodedPng {
  for (let i = 0; i < SIGNATURE.length; i += 1) {
    if (png[i] !== SIGNATURE[i]) throw new Error("Not a PNG: bad signature");
  }

  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let at = SIGNATURE.length;
  let header: {
    width: number;
    height: number;
    depth: number;
    color: number;
  } | null = null;
  const idat: Uint8Array[] = [];
  let sawEnd = false;

  while (at < png.length) {
    if (at + 12 > png.length) throw new Error("Truncated PNG chunk");
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    if (at + 8 + length + 4 > png.length) throw new Error("Truncated PNG data");

    if (type === "IHDR") {
      header = {
        width: view.getUint32(at + 8),
        height: view.getUint32(at + 12),
        depth: data[8]!,
        color: data[9]!,
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      sawEnd = true;
    }
    at += length + 12;
  }

  if (!header) throw new Error("PNG has no IHDR");
  if (!sawEnd) throw new Error("PNG has no IEND");
  if (header.depth !== 8 || header.color !== 0) {
    throw new Error(
      `Only 8-bit greyscale is read here, got depth ${header.depth} colour type ${header.color}`,
    );
  }

  const raw = inflateSync(Buffer.concat(idat.map((part) => Buffer.from(part))));
  const { width, height } = header;
  if (raw.length !== height * (width + 1)) {
    throw new Error(
      `Expected ${height * (width + 1)} filtered bytes, got ${raw.length}`,
    );
  }

  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (width + 1)]!;
    if (filter !== 0) throw new Error(`Unsupported scanline filter ${filter}`);
    for (let x = 0; x < width; x += 1) {
      pixels[y * width + x] = raw[y * (width + 1) + 1 + x]!;
    }
  }

  return {
    width,
    height,
    bitDepth: header.depth,
    colorType: header.color,
    pixels,
  };
}

/** The greyscale image as the RGBA buffer a QR decoder wants. */
export function toRgba(image: DecodedPng): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(image.width * image.height * 4);
  for (let i = 0; i < image.pixels.length; i += 1) {
    const grey = image.pixels[i]!;
    rgba[i * 4] = grey;
    rgba[i * 4 + 1] = grey;
    rgba[i * 4 + 2] = grey;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}
