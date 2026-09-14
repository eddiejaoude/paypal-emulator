/**
 * Tests for `scripts/openapi-drift.mjs` — the upstream PayPal OpenAPI
 * freshness check (#338).
 *
 * Two things are worth holding here, and they are not the same thing.
 *
 * The RECORD (`lib/emulator/openapi/specs/upstream.json`) is the pinned side
 * of the comparison. If it names a commit the slices did not come from, or
 * misses a document the emulator validates against, the check runs green
 * while measuring nothing — the exact failure this issue exists to fix, one
 * level down. Those invariants are offline and exact, so they are asserted
 * against the committed files.
 *
 * The SCRIPT's contract is its exit code and what it names: 0 current, 1
 * drift with every changed document named, 2 upstream unreadable. The third is
 * the one that matters most — an unreachable upstream reported as "current"
 * would be a freshness claim nobody made. `run()` takes its world as
 * arguments, so every case below drives it with a fake upstream and no cache
 * file (`stampPath: null`), and nothing here touches the network.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  blobSha,
  compare,
  run,
  size,
  UPSTREAM_REPO,
} from "../../scripts/openapi-drift.mjs";

const SPEC_DIR = "lib/emulator/openapi/specs";
const RECORD = JSON.parse(
  readFileSync(join(SPEC_DIR, "upstream.json"), "utf8"),
) as {
  repository: string;
  commit: string;
  documents: Record<string, string>;
};

/** Every vendored slice, which is what the record has to describe. */
const SLICES = readdirSync(SPEC_DIR)
  .filter((name) => name.endsWith(".json") && name !== "upstream.json")
  .map(
    (name) =>
      JSON.parse(readFileSync(join(SPEC_DIR, name), "utf8")) as {
        source: string;
        commit: string;
      },
  );

// ─────────────────────────────────────────────────────────────── the blob id

describe("blobSha: git's own object id", () => {
  // Not a reimplementation checked against itself: these are the ids
  // `git hash-object --stdin` prints, which is what GitHub's trees API
  // reports. Get the header or the encoding wrong and every document reads as
  // drift forever.
  it.each([
    ["hello\n", "ce013625030ba8dba906f756967f9e9ca394464a"],
    ["", "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"],
    ["paypal", "dad5071f44627f1676220daa0f7d4b0d6d437cab"],
  ])("hashes %j the way git does", (content, id) => {
    expect(blobSha(Buffer.from(content))).toBe(id);
  });

  // The length in the header is BYTES, not characters, so a multi-byte
  // document would hash wrong if a string ever reached the hash undecoded.
  it("counts bytes, not characters", () => {
    const bytes = Buffer.from("café");
    expect(bytes.length).toBe(5);
    expect(blobSha(bytes)).toBe(blobSha(Buffer.from([...bytes])));
    expect(blobSha(bytes)).not.toBe(blobSha(Buffer.from("cafe")));
  });
});

// ──────────────────────────────────────────────────── the committed baseline

describe("upstream.json: the baseline the check compares against", () => {
  it("pins the repository the slices were generated from", () => {
    expect(RECORD.repository).toBe(UPSTREAM_REPO);
    expect(RECORD.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  // One snapshot, or the freshness answer belongs to a different tree than
  // the request gate does.
  it("names the same commit every slice was generated from", () => {
    expect(SLICES.length).toBeGreaterThan(0);
    for (const slice of SLICES) expect(slice.commit).toBe(RECORD.commit);
  });

  // A slice with no entry is a document the check would never look at: the
  // emulator would validate against it and nothing would notice it moving.
  it("describes exactly the documents the slices came from", () => {
    expect(Object.keys(RECORD.documents).sort()).toEqual(
      SLICES.map((slice) => slice.source.replace(/^openapi\//, "")).sort(),
    );
  });

  it("pins each document by a full blob id", () => {
    for (const [file, id] of Object.entries(RECORD.documents)) {
      expect(id, file).toMatch(/^[0-9a-f]{40}$/);
    }
  });
});

// ───────────────────────────────────────────────────────────── the comparison

const RECORD_OF = (documents: Record<string, string>) => ({
  repository: UPSTREAM_REPO,
  commit: "9".repeat(40),
  documents,
});

const PINNED = RECORD_OF({
  "a.json": "a".repeat(40),
  "b.json": "b".repeat(40),
});

describe("compare: changed, gone, and the documents that are not ours", () => {
  it("reports nothing when every pinned document matches", () => {
    const result = compare(PINNED, {
      "openapi/a.json": "a".repeat(40),
      "openapi/b.json": "b".repeat(40),
    });

    expect(result).toEqual({
      changed: [],
      missing: [],
      current: ["a.json", "b.json"],
    });
  });

  it("names a changed document with both ids", () => {
    const result = compare(PINNED, {
      "openapi/a.json": "c".repeat(40),
      "openapi/b.json": "b".repeat(40),
    });

    expect(result.changed).toEqual([
      { file: "a.json", pinned: "a".repeat(40), upstream: "c".repeat(40) },
    ]);
    expect(result.current).toEqual(["b.json"]);
  });

  // Removed is not edited: a renamed or retired document is a different
  // conversation, and one "changed" bucket would hide it.
  it("reports a document that no longer exists upstream separately", () => {
    const result = compare(PINNED, { "openapi/b.json": "b".repeat(40) });

    expect(result.missing).toEqual(["a.json"]);
    expect(result.changed).toEqual([]);
  });

  // The constraint that makes this a check on the emulator rather than on
  // upstream's commit log: a docs-only or unrelated-API commit must not
  // report drift.
  it("ignores upstream documents Studio does not consume", () => {
    const result = compare(PINNED, {
      "openapi/a.json": "a".repeat(40),
      "openapi/b.json": "b".repeat(40),
      "openapi/shipping_shipment_tracking_v1.json": "f".repeat(40),
    });

    expect(result.changed).toEqual([]);
    expect(result.missing).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────── the exit code

const HEAD = "1".repeat(40);

interface Upstream {
  sha?: unknown;
  tree?: Record<string, string>;
  truncated?: boolean;
  status?: number;
  throws?: boolean;
}

/** A fake GitHub, and a log of what was asked of it. */
function upstream(world: Upstream) {
  const calls: string[] = [];
  const reply = (body: unknown) => ({
    ok: (world.status ?? 200) < 400,
    status: world.status ?? 200,
    headers: new Headers(),
    // The script reads the body as text and parses it itself, so it can
    // report the size the request actually cost.
    text: async () => JSON.stringify(body),
  });
  const fetchImpl = async (url: string) => {
    calls.push(url);
    if (world.throws) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    if (url.includes("/git/ref/")) {
      return reply({ object: { sha: "sha" in world ? world.sha : HEAD } });
    }
    return reply({
      truncated: world.truncated ?? false,
      tree: Object.entries(world.tree ?? {}).map(([path, sha]) => ({
        path,
        sha,
        type: "blob",
      })),
    });
  };
  return { calls, fetchImpl };
}

async function drift(world: Upstream, record = PINNED) {
  const out: string[] = [];
  const err: string[] = [];
  const { calls, fetchImpl } = upstream(world);
  const code = await run({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    env: {},
    now: Date.parse("2026-09-14T12:00:00Z"),
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    record,
    stampPath: null,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

const CURRENT = {
  "openapi/a.json": "a".repeat(40),
  "openapi/b.json": "b".repeat(40),
};

describe("run: the three answers a freshness check can give", () => {
  it("exits 0 when upstream serves the pinned documents", async () => {
    const result = await drift({ tree: CURRENT });

    expect(result.code).toBe(0);
    expect(result.out).toContain("current");
  });

  // The whole reason this compares documents instead of commits. Upstream
  // moves for reasons that are not ours, and a checker that cried drift over
  // a README edit is a checker people stop reading.
  it("exits 0 when upstream moved but our documents did not", async () => {
    const result = await drift({ tree: CURRENT });

    expect(result.code).toBe(0);
    expect(result.out).toContain("byte-identical");
  });

  it("exits 1 and names every changed document", async () => {
    const result = await drift({
      tree: { ...CURRENT, "openapi/b.json": "c".repeat(40) },
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain("b.json");
    expect(result.err).toContain("DRIFT");
    // And it does not claim the emulator changed with it.
    expect(result.err).toContain("still validates against");
  });

  it("exits 1 when a pinned document is gone upstream", async () => {
    const result = await drift({ tree: { "openapi/a.json": "a".repeat(40) } });

    expect(result.code).toBe(1);
    expect(result.err).toContain("b.json");
  });

  // 2, not 1 and not 0: "I could not look" is a third answer, and collapsing
  // it into either of the others is the bug.
  it("exits 2 when upstream cannot be reached, and says so", async () => {
    const result = await drift({ throws: true });

    expect(result.code).toBe(2);
    expect(result.err).toContain("UNKNOWN");
    expect(result.err).toContain("no previous successful check");
  });

  it("exits 2 on an API error rather than reporting no drift", async () => {
    const result = await drift({ status: 403, tree: CURRENT });

    expect(result.code).toBe(2);
    expect(result.err).toContain("403");
  });

  // A truncated tree drops entries, and a dropped entry reads as "this
  // document was removed upstream". Refuse the answer instead.
  it("exits 2 on a truncated tree instead of reporting documents gone", async () => {
    const result = await drift({ tree: CURRENT, truncated: true });

    expect(result.code).toBe(2);
    expect(result.err).toContain("truncated");
  });

  it.each([["main"], [""], ["1234"], [null]])(
    "exits 2 when the branch resolves to %j rather than a 40-character SHA",
    async (sha) => {
      const result = await drift({ sha, tree: CURRENT });

      expect(result.code).toBe(2);
      expect(result.err).toContain("40-character SHA");
    },
  );

  // The mixed-snapshot guard: the branch is resolved once, and the documents
  // are read AT that immutable SHA. Reading the tree at `main` would let an
  // upstream push land between the two requests and report a snapshot that
  // never existed.
  it("reads the tree at the resolved SHA, never at the branch", async () => {
    const result = await drift({ tree: CURRENT });

    expect(result.calls).toEqual([
      `https://api.github.com/repos/${UPSTREAM_REPO}/git/ref/heads/main`,
      `https://api.github.com/repos/${UPSTREAM_REPO}/git/trees/${HEAD}?recursive=1`,
    ]);
  });

  // A pass that checked ten documents and a pass that skipped one look
  // identical without this: the run has to account for every pinned document
  // by name, and name every upstream document it deliberately ignored rather
  // than counting them.
  it("accounts for every pinned document, and names the ones it ignores", async () => {
    const result = await drift({
      tree: {
        ...CURRENT,
        "openapi/not_ours.json": "e".repeat(40),
        "openapi/nor_this.json": "f".repeat(40),
      },
    });

    expect(result.code).toBe(0);
    expect(result.err).toContain("ok       a.json");
    expect(result.err).toContain("ok       b.json");
    expect(result.err).toContain("ignored  not_ours.json");
    expect(result.err).toContain("ignored  nor_this.json");
    // The steps it took to get there, so the verdict is not a black box, and
    // the size of the read the whole design is justified by.
    expect(result.err).toContain("step 1/3");
    expect(result.err).toContain("step 2/3");
    expect(result.err).toContain("step 3/3");
    expect(result.err).toMatch(/read in total/);
  });

  // kB above a kilobyte, plain bytes below it: "0.4 kB" for a 372-byte
  // response is a unit conversion pretending to be information.
  it.each([
    [372, "372 bytes"],
    [1023, "1023 bytes"],
    [7013, "6.8 kB (7,013 bytes)"],
  ])("reports %i bytes as %s", (bytes, shown) => {
    expect(size(bytes)).toBe(shown);
  });
});
