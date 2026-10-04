/**
 * Tests for `untar` in `scripts/vendor-paypal-sdk.mjs`: the reader that
 * turns the pinned `@paypal/paypal-server-sdk` tarball into the files the
 * SDK operation model is parsed from (#362).
 *
 * The failure it exists to prevent is the quiet one. `readControllers` and
 * `readModels` keep a file only when its path matches
 * `package/src/(controllers|models)/<name>.ts`, so a path read wrong (a pax
 * record's trailing newline left on, a GNU long name with its NUL padding,
 * a long name applied to the wrong entry) does not throw: the file is
 * skipped and the next SDK bump vendors a smaller model with no error. The
 * 2.5.0 tarball holds no long paths, so nothing else in the suite drives
 * these branches.
 *
 * So the cases assert the map a consumer reads: which paths key it and what
 * each holds, and that an entry this reader cannot represent (a symlink)
 * throws naming its path instead of vanishing.
 *
 * The tarballs are built here, 512 byte ustar headers plus `gzipSync`,
 * rather than downloaded: a test that needed the network would run nowhere.
 */
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { untar } from "../../scripts/vendor-paypal-sdk.mjs";

const BLOCK = 512;

interface Entry {
  /** The ustar `name` field, 100 bytes at most. */
  name: string;
  /** The ustar type flag: `0` file, `5` directory, `x` pax, `L` GNU, `2` symlink. */
  type: string;
  data?: Buffer;
  /** The ustar `prefix` field, joined to `name` with a slash. */
  prefix?: string;
}

/** One entry: its header, then its data padded to a whole block. */
function entry({ name, type, data = Buffer.alloc(0), prefix = "" }: Entry) {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0" + "00", 257, "ascii");
  header.write(prefix, 345, 155, "utf8");
  const padded = Buffer.alloc(Math.ceil(data.length / BLOCK) * BLOCK);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

/** A gzipped archive of `entries`, closed by the two zero blocks tar writes. */
function tarball(...entries: Entry[]): Buffer {
  return gzipSync(
    Buffer.concat([...entries.map(entry), Buffer.alloc(BLOCK * 2)]),
  );
}

/**
 * A pax `path` record, "<length> path=<value>\n", where the length counts
 * its own digits and is in BYTES, so a non-ASCII path changes it.
 */
function paxRecord(path: string): Buffer {
  const body = ` path=${path}\n`;
  const bodyBytes = Buffer.byteLength(body, "utf8");
  let length = bodyBytes;
  while (String(length).length + bodyBytes !== length) {
    length = String(length).length + bodyBytes;
  }
  return Buffer.from(`${length}${body}`, "utf8");
}

/** A models path past ustar's 100 byte `name`, with a multibyte character. */
const LONG_MODEL = `package/src/models/${"checkoutPaymentIntentWithAVeryLongName".repeat(5)}Café.ts`;
const LONG_CONTROLLER = `package/src/controllers/${"subscriptionsControllerLongName".repeat(4)}.ts`;

describe("untar", () => {
  it("keys a file by the 200 plus byte path its pax header carries", () => {
    expect(Buffer.byteLength(LONG_MODEL)).toBeGreaterThan(200);
    const files = untar(
      tarball(
        { name: "PaxHeader/model", type: "x", data: paxRecord(LONG_MODEL) },
        {
          name: LONG_MODEL.slice(0, 100),
          type: "0",
          data: Buffer.from("export const a = 1;\n"),
        },
      ),
    );
    expect([...files]).toEqual([[LONG_MODEL, "export const a = 1;\n"]]);
  });

  it("keys a file by the name its GNU long-name entry carries", () => {
    const files = untar(
      tarball(
        {
          name: "././@LongLink",
          type: "L",
          data: Buffer.from(`${LONG_CONTROLLER}\0`),
        },
        {
          name: LONG_CONTROLLER.slice(0, 100),
          type: "0",
          data: Buffer.from("export class C {}\n"),
        },
      ),
    );
    expect([...files]).toEqual([[LONG_CONTROLLER, "export class C {}\n"]]);
  });

  it("applies a long name to the next entry only, skipping directories", () => {
    const files = untar(
      tarball(
        { name: "package/src/", type: "5" },
        { name: "PaxHeader/model", type: "x", data: paxRecord(LONG_MODEL) },
        { name: "truncated", type: "0", data: Buffer.from("long") },
        {
          name: "orders.ts",
          prefix: "package/src/models",
          type: "0",
          data: Buffer.from("short"),
        },
      ),
    );
    expect(Object.fromEntries(files)).toEqual({
      [LONG_MODEL]: "long",
      "package/src/models/orders.ts": "short",
    });
  });

  it("throws on a symlink entry, naming its path", () => {
    const archive = tarball(
      { name: "package/README.md", type: "0", data: Buffer.from("# SDK") },
      { name: "package/src/models/link.ts", type: "2" },
    );
    expect(() => untar(archive)).toThrow(/package\/src\/models\/link\.ts/);
  });
});
