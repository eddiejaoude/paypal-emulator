/**
 * A QR code encoder — byte mode, error correction level M, versions 1 to 15 —
 * and the PNG rendering of one.
 *
 * WHY THIS IS HERE RATHER THAN A DEPENDENCY. PayPal Emulator needs one QR code: the
 * invoice code PayPal's Invoicing v2 `generate-qr-code` answers with. A QR
 * code that is not scannable is a fabricated artifact — worse than no image —
 * so the code this produces is a real one, encoded to ISO/IEC 18004, and the
 * tests decode the PNG back to its payload rather than trusting the encoder's
 * word for it. What that costs is this file: the finite fields and the mask
 * scoring of the standard, no runtime dependency, no install script, nothing
 * to keep patched. A `qrcode` dependency would be a smaller diff and a bigger
 * surface (its own transitive tree, in the production bundle, for one
 * endpoint of a development tool).
 *
 * WHAT IS DELIBERATELY NOT HERE: alphanumeric/numeric/Kanji modes (a URL is
 * bytes), the other three error correction levels, versions past 15, and
 * structured append. Level M is the level a QR generator conventionally
 * defaults to (roughly 15% of codewords recoverable) and version 15 holds 412
 * bytes of payload — a URL an order of magnitude longer than any PayPal Emulator
 * emits. Anything longer throws rather than silently encoding a truncation.
 *
 * References: ISO/IEC 18004 (the tables and the mask penalty rules below are
 * its); https://www.thonky.com/qr-code-tutorial/ for a readable restatement
 * of the same tables.
 */

import { greyscalePng } from "@/lib/png";

/**
 * Error correction level M's parameters, indexed by version (1-based, so
 * index 0 is unused). `ECC_CODEWORDS_PER_BLOCK[v]` × `ECC_BLOCKS[v]` is the
 * number of codewords spent on recovery; everything else is payload.
 * ISO/IEC 18004 table 13-22.
 */
const ECC_CODEWORDS_PER_BLOCK = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24,
] as const;

const ECC_BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10] as const;

const MIN_VERSION = 1;
const MAX_VERSION = 15;

/** Byte mode's four-bit mode indicator. */
const MODE_BYTE = 0b0100;

/** Level M's two format-information bits (L=01, M=00, Q=11, H=10). */
const FORMAT_BITS_M = 0b00;

/** PayPal-style padding: the standard's alternating pad codewords. */
const PAD_CODEWORDS = [0xec, 0x11] as const;

/** The mask penalty weights of ISO/IEC 18004 §8.8.2. */
const PENALTY_RUN = 3;
const PENALTY_BOX = 3;
const PENALTY_FINDER_LIKE = 40;
const PENALTY_BALANCE = 10;

/** The quiet zone the standard requires around a code, in modules. */
export const QR_QUIET_ZONE = 4;

// ─── GF(2^8), the field the error correction lives in ────────────────────────

/** The field's primitive polynomial, x^8 + x^4 + x^3 + x^2 + 1. */
const GF_MODULUS = 0x11d;

/** Multiply two field elements. Both are bytes; so is the product. */
function gfMultiply(x: number, y: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    // Double, reducing by the modulus whenever the top bit carries out.
    product = (product << 1) ^ ((product >>> 7) * GF_MODULUS);
    product ^= ((y >>> bit) & 1) * x;
  }
  return product & 0xff;
}

/**
 * The Reed-Solomon generator polynomial of the given degree, as its
 * coefficients from highest to lowest power with the implicit leading 1
 * omitted: the product of (x − α^i) for i in 0…degree−1.
 */
function generatorPolynomial(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < degree) result[j] = (result[j] ?? 0) ^ (result[j + 1] ?? 0);
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

/** The error correction codewords for one block: the polynomial remainder. */
function errorCorrection(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const result = new Uint8Array(generator.length);
  for (const byte of data) {
    const factor = byte ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < result.length; i += 1) {
      result[i] = (result[i] ?? 0) ^ gfMultiply(generator[i] ?? 0, factor);
    }
  }
  return result;
}

// ─── Capacity ────────────────────────────────────────────────────────────────

/**
 * The number of codewords a version holds in total (payload plus error
 * correction): every module of the symbol, less the function patterns —
 * finders and their separators, timing patterns, the format and version
 * information — divided by eight. The leftover bits are the standard's
 * "remainder bits", which are left zero.
 */
function totalCodewords(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignPatterns = Math.floor(version / 7) + 2;
    modules -= (25 * alignPatterns - 10) * alignPatterns - 55;
    // Two 3×6 blocks of version information, from version 7 on.
    if (version >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}

/** The payload codewords a version holds at level M. */
function dataCodewords(version: number): number {
  return (
    totalCodewords(version) -
    ECC_CODEWORDS_PER_BLOCK[version]! * ECC_BLOCKS[version]!
  );
}

/** Byte mode's character-count field is 8 bits to version 9, then 16. */
function characterCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

/** The smallest version that holds `length` payload bytes at level M. */
function versionFor(length: number): number {
  for (let version = MIN_VERSION; version <= MAX_VERSION; version += 1) {
    const capacity = dataCodewords(version) * 8;
    const needed = 4 + characterCountBits(version) + length * 8;
    if (needed <= capacity) return version;
  }
  throw new Error(
    `${length} bytes does not fit a version ${MAX_VERSION} QR code at level M`,
  );
}

// ─── Codewords ───────────────────────────────────────────────────────────────

/**
 * The payload as codewords: mode indicator, character count, the bytes, the
 * terminator, and the alternating pad codewords that fill the version.
 */
function payloadCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const bits: number[] = [];
  const push = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };

  push(MODE_BYTE, 4);
  push(bytes.length, characterCountBits(version));
  for (const byte of bytes) push(byte, 8);

  const capacity = dataCodewords(version) * 8;
  // Terminator: up to four zero bits, then zeroes to the byte boundary.
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);

  const codewords = new Uint8Array(dataCodewords(version));
  for (let i = 0; i < bits.length; i += 1) {
    codewords[i >>> 3]! |= bits[i]! << (7 - (i % 8));
  }
  for (let i = bits.length / 8, pad = 0; i < codewords.length; i += 1) {
    codewords[i] = PAD_CODEWORDS[pad % 2]!;
    pad += 1;
  }
  return codewords;
}

/**
 * The payload split into blocks, each with its error correction codewords
 * appended, then interleaved as the standard specifies: block 0's first
 * codeword, block 1's first, and so on, so a burst of damage is spread across
 * every block instead of destroying one.
 *
 * Versions whose codewords do not divide evenly into blocks have a mix of
 * short and long blocks; the short ones are padded with a placeholder that
 * the interleave step skips.
 */
function interleave(data: Uint8Array, version: number): Uint8Array {
  const blockCount = ECC_BLOCKS[version]!;
  const eccLength = ECC_CODEWORDS_PER_BLOCK[version]!;
  const raw = totalCodewords(version);
  const shortBlocks = blockCount - (raw % blockCount);
  const shortBlockLength = Math.floor(raw / blockCount);
  const generator = generatorPolynomial(eccLength);

  const blocks: number[][] = [];
  for (let i = 0, at = 0; i < blockCount; i += 1) {
    const length = shortBlockLength - eccLength + (i < shortBlocks ? 0 : 1);
    const payload = data.subarray(at, at + length);
    at += length;
    const block = Array.from(payload);
    // The placeholder that keeps the short blocks column-aligned.
    if (i < shortBlocks) block.push(0);
    blocks.push(block.concat(Array.from(errorCorrection(payload, generator))));
  }

  const result = new Uint8Array(raw);
  let out = 0;
  for (let i = 0; i < blocks[0]!.length; i += 1) {
    for (let j = 0; j < blocks.length; j += 1) {
      // Skip the placeholder column of every short block.
      if (i === shortBlockLength - eccLength && j < shortBlocks) continue;
      result[out] = blocks[j]![i]!;
      out += 1;
    }
  }
  return result;
}

// ─── The symbol ──────────────────────────────────────────────────────────────

/** A QR symbol under construction: the modules and which are structural. */
class Symbol_ {
  readonly size: number;
  readonly modules: boolean[][];
  private readonly isFunction: boolean[][];

  constructor(readonly version: number) {
    // 21 modules for version 1, four more per version after it.
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.isFunction = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
  }

  private setFunction(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }

  /**
   * The patterns a decoder finds the symbol by, and which therefore carry no
   * data: the three finders with their separators, the two timing lines, the
   * alignment patterns, the reserved format and version areas, and the one
   * module beside the bottom-left finder that is always dark.
   */
  drawFunctionPatterns(): void {
    for (let i = 0; i < this.size; i += 1) {
      this.setFunction(6, i, i % 2 === 0);
      this.setFunction(i, 6, i % 2 === 0);
    }
    for (const [x, y] of [
      [3, 3],
      [this.size - 4, 3],
      [3, this.size - 4],
    ] as const) {
      this.drawFinder(x, y);
    }

    const positions = alignmentPositions(this.version);
    for (let i = 0; i < positions.length; i += 1) {
      for (let j = 0; j < positions.length; j += 1) {
        // The three corners are already finder patterns.
        const corner =
          (i === 0 && j === 0) ||
          (i === 0 && j === positions.length - 1) ||
          (i === positions.length - 1 && j === 0);
        if (!corner) this.drawAlignment(positions[i]!, positions[j]!);
      }
    }

    // Reserve the format area with a placeholder; the real bits depend on
    // the mask, which is not chosen until the data is in place.
    this.drawFormat(0);
    this.drawVersion();
  }

  private drawFinder(centreX: number, centreY: number): void {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        const x = centreX + dx;
        const y = centreY + dy;
        // Dark at distance 0-1 (the core) and 3 (the ring); light at 2 and
        // at 4, which is the separator.
        const inside = x >= 0 && x < this.size && y >= 0 && y < this.size;
        if (inside) this.setFunction(x, y, distance !== 2 && distance !== 4);
      }
    }
  }

  private drawAlignment(centreX: number, centreY: number): void {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        this.setFunction(
          centreX + dx,
          centreY + dy,
          Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
        );
      }
    }
  }

  /**
   * The 15-bit format information — level and mask, protected by a BCH(15,5)
   * code and masked with 0x5412 — written twice, so a damaged corner does
   * not make the symbol unreadable.
   */
  drawFormat(mask: number): void {
    const data = (FORMAT_BITS_M << 3) | mask;
    let remainder = data;
    for (let i = 0; i < 10; i += 1) {
      remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    }
    const bits = (((data << 10) | remainder) ^ 0x5412) >>> 0;
    const bit = (index: number) => ((bits >>> index) & 1) !== 0;

    for (let i = 0; i <= 5; i += 1) this.setFunction(8, i, bit(i));
    this.setFunction(8, 7, bit(6));
    this.setFunction(8, 8, bit(7));
    this.setFunction(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) this.setFunction(14 - i, 8, bit(i));

    for (let i = 0; i < 8; i += 1) {
      this.setFunction(this.size - 1 - i, 8, bit(i));
    }
    for (let i = 8; i < 15; i += 1) {
      this.setFunction(8, this.size - 15 + i, bit(i));
    }
    // The module above the bottom-left finder is always dark.
    this.setFunction(8, this.size - 8, true);
  }

  /** The 18-bit version information, from version 7 on, written twice. */
  private drawVersion(): void {
    if (this.version < 7) return;
    let remainder = this.version;
    for (let i = 0; i < 12; i += 1) {
      remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    }
    const bits = ((this.version << 12) | remainder) >>> 0;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const far = this.size - 11 + (i % 3);
      const near = Math.floor(i / 3);
      this.setFunction(far, near, dark);
      this.setFunction(near, far, dark);
    }
  }

  /**
   * The codewords, laid out in the standard's boustrophedon: two-module
   * columns from the right edge leftwards, alternating upwards and
   * downwards, skipping every function module and the vertical timing line.
   */
  drawCodewords(codewords: Uint8Array): void {
    let bit = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      // Column 6 is the timing line; the pair steps over it.
      if (right === 6) right = 5;
      for (let vertical = 0; vertical < this.size; vertical += 1) {
        for (let column = 0; column < 2; column += 1) {
          const x = right - column;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? this.size - 1 - vertical : vertical;
          if (!this.isFunction[y]![x] && bit < codewords.length * 8) {
            this.modules[y]![x] =
              ((codewords[bit >>> 3]! >>> (7 - (bit & 7))) & 1) !== 0;
            bit += 1;
          }
          // Any module past the codewords stays light: those are the
          // version's remainder bits, which the standard leaves zero.
        }
      }
    }
  }

  /** XOR the data modules with one of the standard's eight mask patterns. */
  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y += 1) {
      for (let x = 0; x < this.size; x += 1) {
        if (this.isFunction[y]![x]) continue;
        if (maskBit(mask, x, y)) this.modules[y]![x] = !this.modules[y]![x];
      }
    }
  }

  /**
   * The standard's penalty score for the current modules — runs of one
   * colour, same-colour boxes, patterns that look like a finder, and an
   * unbalanced dark/light ratio. The mask with the lowest score wins.
   */
  penalty(): number {
    let score = 0;
    const rows: boolean[][] = this.modules;
    const columns: boolean[][] = Array.from({ length: this.size }, (_, x) =>
      Array.from({ length: this.size }, (_, y) => rows[y]![x]!),
    );

    for (const lines of [rows, columns]) {
      for (const line of lines) {
        score += runPenalty(line);
        score += finderLikePenalty(line);
      }
    }

    for (let y = 0; y < this.size - 1; y += 1) {
      for (let x = 0; x < this.size - 1; x += 1) {
        const corner = rows[y]![x]!;
        if (
          corner === rows[y]![x + 1] &&
          corner === rows[y + 1]![x] &&
          corner === rows[y + 1]![x + 1]
        ) {
          score += PENALTY_BOX;
        }
      }
    }

    const total = this.size * this.size;
    const darkModules = rows.reduce(
      (sum, row) => sum + row.filter((isDark) => isDark).length,
      0,
    );
    // Every 5% away from half dark costs PENALTY_BALANCE.
    const deviation = Math.floor(
      Math.abs(darkModules * 20 - total * 10) / total,
    );
    score += deviation * PENALTY_BALANCE;

    return score;
  }
}

/** Runs of five or more same-coloured modules: 3, plus 1 per extra module. */
function runPenalty(line: boolean[]): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i < line.length; i += 1) {
    if (line[i] === line[i - 1]) {
      run += 1;
      if (run === 5) score += PENALTY_RUN;
      else if (run > 5) score += 1;
    } else {
      run = 1;
    }
  }
  return score;
}

/**
 * The 1:1:3:1:1 finder proportion preceded or followed by four light
 * modules — the pattern a decoder could mistake for a real finder.
 */
const FINDER_LIKE = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
] as const;

function finderLikePenalty(line: boolean[]): number {
  let score = 0;
  for (let at = 0; at + 11 <= line.length; at += 1) {
    for (const pattern of FINDER_LIKE) {
      let hit = true;
      for (let i = 0; i < 11 && hit; i += 1) {
        if (line[at + i] !== pattern[i]) hit = false;
      }
      if (hit) score += PENALTY_FINDER_LIKE;
    }
  }
  return score;
}

/** Whether mask `mask` inverts the module at (x, y). ISO/IEC 18004 §8.8.1. */
function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

/**
 * The centres of a version's alignment patterns: 6, then evenly spaced to
 * the far edge. Version 1 has none.
 */
function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const size = version * 4 + 17;
  const step = Math.floor((version * 4 + count * 2 + 1) / (count * 2 - 2)) * 2;
  const positions = [6];
  for (let position = size - 7; positions.length < count; position -= step) {
    positions.splice(1, 0, position);
  }
  return positions;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * The QR code for `text` as a square matrix of modules, row-major, `true`
 * for dark. No quiet zone: `qrPng` adds it, and a caller rendering the matrix
 * some other way has to add its own anyway.
 *
 * Throws when the payload is longer than a version 15 symbol holds.
 */
export function qrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const version = versionFor(bytes.length);
  const symbol = new Symbol_(version);
  symbol.drawFunctionPatterns();
  symbol.drawCodewords(interleave(payloadCodewords(bytes, version), version));

  // The mask is chosen by score, as the standard specifies: apply each,
  // score it, keep the best. Applying a mask twice undoes it.
  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    symbol.applyMask(mask);
    symbol.drawFormat(mask);
    const score = symbol.penalty();
    if (score < bestScore) {
      bestScore = score;
      best = mask;
    }
    symbol.applyMask(mask);
  }
  symbol.applyMask(best);
  symbol.drawFormat(best);

  return symbol.modules;
}

/**
 * The QR code for `text` as PNG bytes, `width` × `height` pixels, black on
 * white with the standard four-module quiet zone.
 *
 * The matrix is square and the requested rectangle need not be: each pixel
 * takes the colour of the module its own position maps to, so a non-square
 * request stretches the code rather than cropping it — a scanner reads a
 * stretched code, and cropping one destroys it.
 */
export function qrPng(
  text: string,
  { width, height }: { width: number; height: number },
): Uint8Array {
  const matrix = qrMatrix(text);
  const grid = matrix.length + QR_QUIET_ZONE * 2;
  const pixels = new Uint8Array(width * height);

  for (let y = 0; y < height; y += 1) {
    const row = Math.floor((y * grid) / height) - QR_QUIET_ZONE;
    const modules = row >= 0 && row < matrix.length ? matrix[row]! : null;
    for (let x = 0; x < width; x += 1) {
      const column = Math.floor((x * grid) / width) - QR_QUIET_ZONE;
      const dark =
        modules !== null &&
        column >= 0 &&
        column < matrix.length &&
        modules[column]!;
      pixels[y * width + x] = dark ? 0x00 : 0xff;
    }
  }

  return greyscalePng(pixels, width, height);
}
