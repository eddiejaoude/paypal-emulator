/**
 * A minimal PNG writer: 8-bit greyscale, no interlacing, one IDAT.
 *
 * PayPal Emulator needs exactly one image at runtime — the invoice QR code the
 * Invoicing v2 emulator answers `generate-qr-code` with — and a QR code is
 * two colours on a square grid. That is the smallest possible PNG subset, and
 * writing it here costs less than an image dependency: the deflate and the
 * CRC-32 both come from `node:zlib`, so this module adds no third-party
 * surface at all and nothing to keep patched.
 *
 * The format is PNG's own specification, which is short and stable:
 * https://www.w3.org/TR/png-3/ — signature, IHDR, IDAT, IEND, each chunk
 * length-prefixed and CRC-32 suffixed, and every scanline prefixed with its
 * filter type (0 = none, which is what makes a two-colour image compress to
 * almost nothing anyway).
 */

import { crc32, deflateSync } from "node:zlib";

/** The eight bytes every PNG starts with. */
const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/** PNG colour type 0: each sample is one grey value. */
const COLOR_TYPE_GREYSCALE = 0;

const BIT_DEPTH = 8;

/** One length-prefixed, CRC-suffixed chunk: `len | type | data | crc`. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  // The CRC covers the type and the data, never the length.
  view.setUint32(data.length + 8, crc32(out.subarray(4, data.length + 8)));
  return out;
}

function ihdr(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = BIT_DEPTH;
  data[9] = COLOR_TYPE_GREYSCALE;
  // Compression 0 (deflate), filter method 0 (adaptive), interlace 0 (none):
  // the only values PNG defines, so they are written as the constants they
  // are rather than offered as options.
  return chunk("IHDR", data);
}

/**
 * A greyscale PNG of `width` × `height`, where `pixels` holds one byte per
 * pixel in row-major order (0 = black, 255 = white).
 *
 * Throws when the buffer does not match the dimensions: a short buffer would
 * otherwise be written as a valid header over truncated image data, which is
 * the kind of file that only fails once it reaches a decoder somewhere else.
 */
export function greyscalePng(
  pixels: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (width < 1 || height < 1) {
    throw new Error(`A PNG needs positive dimensions, got ${width}×${height}`);
  }
  if (pixels.length !== width * height) {
    throw new Error(
      `Expected ${width * height} pixels for a ${width}×${height} PNG, got ${pixels.length}`,
    );
  }

  // Every scanline carries its filter type byte; 0 means "store the bytes".
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0;
    raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }

  const idat = deflateSync(raw, { level: 9 });
  const parts = [
    SIGNATURE,
    ihdr(width, height),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ];

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at += part.length;
  }
  return png;
}
