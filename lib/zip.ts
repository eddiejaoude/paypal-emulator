import "server-only";

/**
 * A store-only (uncompressed) ZIP writer — about eighty lines, no dependency.
 *
 * PayPal Emulator ships one archive: the webhook fixture library (lib/fixture-library.ts),
 * a couple of dozen small JSON files plus a generated `index.ts`. Every
 * general-purpose zip package brings a stream abstraction, a compressor and a
 * transitive tree for that, and PKZIP's stored method (0) needs none of it:
 * local header, bytes, central directory, end-of-central-directory. Deflate
 * would save a few kilobytes on a download that is already small, and cost a
 * dependency in the supply chain of a tool developers point at their payment
 * credentials — so: hand-rolled, and named as such in the docs.
 *
 * Format: APPNOTE.TXT 6.3.10, sections 4.3.7 (local file header), 4.3.12
 * (central directory) and 4.3.16 (end of central directory).
 * https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 *
 * Entries are text: the CRC-32 the format requires is the same checksum
 * PayPal's webhook signature carries, so it comes from the one implementation
 * PayPal Emulator already has (lib/emulator/signature.ts) rather than a second copy.
 */

import { crc32 } from "@/lib/emulator/signature";

export interface ZipEntry {
  /** Path inside the archive, `/` separated. */
  name: string;
  /** UTF-8 text content. */
  text: string;
}

/** Stored, not deflated. */
const METHOD_STORE = 0;

/**
 * The DOS date/time every entry is stamped with. A fixed value, not `now`:
 * the archive is generated from the developer's own data and its bytes should
 * depend on that data alone — a zip that differs between two runs of the same
 * fixture set cannot be diffed or checksummed. 1980-01-01 00:00 is the
 * format's own epoch (year 1980, month 1, day 1 → 0x0021).
 */
const DOS_DATE = 0x0021;
const DOS_TIME = 0x0000;

/** Local file header, section 4.3.7. */
function localHeader(nameBytes: Buffer, crc: number, size: number): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0); // signature
  header.writeUInt16LE(20, 4); // version needed: 2.0
  header.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
  header.writeUInt16LE(METHOD_STORE, 8);
  header.writeUInt16LE(DOS_TIME, 10);
  header.writeUInt16LE(DOS_DATE, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(size, 18); // compressed size == size (stored)
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  header.writeUInt16LE(0, 28); // no extra field
  return header;
}

/** Central-directory entry, section 4.3.12. */
function centralEntry(
  nameBytes: Buffer,
  crc: number,
  size: number,
  offset: number,
): Buffer {
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0); // signature
  entry.writeUInt16LE(20, 4); // version made by
  entry.writeUInt16LE(20, 6); // version needed
  entry.writeUInt16LE(0x0800, 8); // flags: UTF-8 names
  entry.writeUInt16LE(METHOD_STORE, 10);
  entry.writeUInt16LE(DOS_TIME, 12);
  entry.writeUInt16LE(DOS_DATE, 14);
  entry.writeUInt32LE(crc, 16);
  entry.writeUInt32LE(size, 20);
  entry.writeUInt32LE(size, 24);
  entry.writeUInt16LE(nameBytes.length, 28);
  entry.writeUInt16LE(0, 30); // extra field length
  entry.writeUInt16LE(0, 32); // comment length
  entry.writeUInt16LE(0, 34); // disk number start
  entry.writeUInt16LE(0, 36); // internal attributes
  entry.writeUInt32LE(0, 38); // external attributes
  entry.writeUInt32LE(offset, 42); // offset of the local header
  return entry;
}

/**
 * Pack `entries` into a ZIP archive. Names are written as given, so a caller
 * that wants a folder inside the archive writes `fixtures/index.ts`.
 */
export function zipStore(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const content = Buffer.from(entry.text, "utf8");
    const crc = crc32(entry.text);

    const header = localHeader(nameBytes, crc, content.length);
    parts.push(header, nameBytes, content);
    // The central entry is followed by the name it describes (4.3.12): an
    // archive written without it lists the next entry's header bytes as the
    // first entry's name, and `unzip` stops at the second entry.
    central.push(
      centralEntry(nameBytes, crc, content.length, offset),
      nameBytes,
    );
    offset += header.length + nameBytes.length + content.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // signature
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with the directory
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16); // directory offset
  end.writeUInt16LE(0, 20); // archive comment length

  return Buffer.concat([...parts, directory, end]);
}
