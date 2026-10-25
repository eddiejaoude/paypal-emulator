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
 * arguments, so most cases drive it with a fake upstream and no cache file
 * (`stampPath: null`); the stamp's own block uses a temp directory, and
 * nothing here touches the network.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  blobSha,
  cli,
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
  it("ignores upstream documents PayPal Emulator does not consume", () => {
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
  headers?: Record<string, string>;
  throws?: boolean;
  /** A body that is not the JSON the script expects. */
  garbage?: boolean;
}

/**
 * A fake GitHub, and a log of what was asked of it.
 *
 * Real `Response` objects, so `ok`, `status`, `headers` and `text()` behave
 * the way the script's caller will find them, and the fake needs no cast to
 * pass as a `fetch`.
 */
function upstream(world: Upstream) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (world.throws) throw new Error("getaddrinfo ENOTFOUND api.github.com");
    const body = url.includes("/git/ref/")
      ? { object: { sha: "sha" in world ? world.sha : HEAD } }
      : {
          truncated: world.truncated ?? false,
          tree: Object.entries(world.tree ?? {}).map(([path, sha]) => ({
            path,
            sha,
            type: "blob",
          })),
        };
    return new Response(
      world.garbage ? "<html>nope</html>" : JSON.stringify(body),
      { status: world.status ?? 200, headers: world.headers ?? {} },
    );
  };
  return { calls, fetchImpl };
}

async function drift(
  world: Upstream,
  record = PINNED,
  stampPath: string | null = null,
  now = Date.parse("2026-09-14T12:00:00Z"),
) {
  const out: string[] = [];
  const err: string[] = [];
  const { calls, fetchImpl } = upstream(world);
  const code = await run({
    fetchImpl,
    env: {},
    now,
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    record,
    stampPath,
    // Deterministic output: whether the runner gave vitest a terminal is not
    // this suite's business. The colouring itself has its own case.
    color: false,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

const CURRENT = {
  "openapi/a.json": "a".repeat(40),
  "openapi/b.json": "b".repeat(40),
};

describe("run: the three answers a freshness check can give", () => {
  // Pinned at what `main` is: the plain case, and the only one where the
  // verdict may say the pin IS the branch.
  it("exits 0 when the pin is what main resolves to", async () => {
    const result = await drift({ sha: PINNED.commit, tree: CURRENT });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`pinned at ${PINNED.commit.slice(0, 8)}`);
    expect(result.out).toContain("which is main");
  });

  // The whole reason this compares documents instead of commits. Upstream
  // moves for reasons that are not ours, and a checker that cried drift over
  // a README edit is a checker people stop reading. `HEAD` is not the pinned
  // commit, so this is the moved-but-identical case and the one above is not.
  it("exits 0 when upstream moved but our documents did not", async () => {
    const result = await drift({ tree: CURRENT });

    expect(result.code).toBe(0);
    expect(result.out).toContain("byte-identical");
    expect(result.out).toContain(HEAD.slice(0, 8));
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

  // A quota is not a bug in the request, and the message has to carry the fix
  // or the reader has no next step.
  it("names the rate limit, and the way out of it, on an exhausted quota", async () => {
    const result = await drift({
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
      tree: CURRENT,
    });

    expect(result.code).toBe(2);
    expect(result.err).toContain("rate limit exhausted");
    expect(result.err).toContain("GITHUB_TOKEN");
  });

  it("exits 2 when the response is not the JSON it expects", async () => {
    const result = await drift({ garbage: true, tree: CURRENT });

    expect(result.code).toBe(2);
    expect(result.err).toContain("UNKNOWN");
  });

  // The largest possible drift, and it must not read as "could not be read":
  // a complete, untruncated tree that no longer carries our documents is an
  // answer, and the answer is that every one of them is gone.
  it("exits 1, not 2, when a complete tree carries none of our documents", async () => {
    const result = await drift({ tree: { "docs/readme.md": "d".repeat(40) } });

    expect(result.code).toBe(1);
    expect(result.err).toContain("GONE     a.json");
    expect(result.err).toContain("GONE     b.json");
  });

  // An empty tree is a shape this code does not understand, which is the
  // other side of the case above.
  it("exits 2 when the tree comes back with no entries at all", async () => {
    const result = await drift({ tree: {} });

    expect(result.code).toBe(2);
    expect(result.err).toContain("no entries");
  });

  // The baseline names the repository it describes, so a baseline generated
  // against a fork cannot be compared against PayPal's tree and called
  // current.
  it("exits 2 when the baseline describes another repository", async () => {
    const result = await drift(
      { tree: CURRENT },
      {
        ...PINNED,
        repository: "someone/their-fork",
      },
    );

    expect(result.code).toBe(2);
    expect(result.err).toContain("someone/their-fork");
    expect(result.calls).toEqual([]);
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

  // The tally: a reader should not have to count the lines above to learn
  // whether every pinned document was answered for, and the score has to move
  // with the answer rather than reprint the pinned total.
  it("closes with a tick and the full score when nothing drifted", async () => {
    const result = await drift({
      tree: { ...CURRENT, "openapi/not_ours.json": "e".repeat(40) },
    });

    expect(result.err).toContain(
      "\u2713 2/2 pinned documents are what main serves, 1 ignored",
    );
  });

  it("closes with a cross and the breakdown when something drifted", async () => {
    const result = await drift({ tree: { "openapi/a.json": "c".repeat(40) } });

    expect(result.err).toContain(
      "\u2717 0/2 pinned documents are what main serves: 1 changed, 1 gone",
    );
  });

  // Green in a terminal, nothing in a redirected file or an Actions log: an
  // escape sequence in a log nobody colours is noise in the one line that has
  // to be readable.
  it("colours the tick only when it is asked to", async () => {
    const err: string[] = [];
    const { fetchImpl } = upstream({ tree: CURRENT });
    await run({
      fetchImpl,
      env: {},
      record: PINNED,
      stampPath: null,
      out: () => {},
      err: (line: string) => err.push(line),
      color: true,
    });

    expect(err.join("\n")).toContain("\u001b[32m\u2713\u001b[0m 2/2");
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

// ──────────────────────────────────────────────────────────────────── the stamp

/**
 * The local record of the last successful answer.
 *
 * It exists for one message: the one printed when upstream cannot be read,
 * where "freshness is unknown" is far more useful with "and the last real
 * answer was three days ago" attached. So the cases here are the ones that
 * message can get wrong: a stamp that is missing, corrupt, half-written, or
 * about to be overwritten by a run that learned nothing.
 */
describe("the stamp: how old the last real answer was", () => {
  const dir = mkdtempSync(join(tmpdir(), "paypal-emulator-openapi-drift-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let stamps = 0;
  /** A fresh, nested path per case: the run has to create the directory too. */
  const fresh = () => join(dir, `run-${stamps++}`, "openapi-drift.json");

  const NOON = Date.parse("2026-09-14T12:00:00Z");

  it("records the answer it reached, under a directory it creates", async () => {
    const path = fresh();

    expect(await drift({ tree: CURRENT }, PINNED, path)).toMatchObject({
      code: 0,
    });

    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      checkedAt: "2026-09-14T12:00:00.000Z",
      pinnedCommit: PINNED.commit,
      upstreamCommit: HEAD,
      drift: [],
    });
  });

  it("records which documents drifted, not merely that some did", async () => {
    const path = fresh();

    await drift(
      { tree: { ...CURRENT, "openapi/b.json": "c".repeat(40) } },
      PINNED,
      path,
    );

    expect(JSON.parse(readFileSync(path, "utf8")).drift).toEqual(["b.json"]);
  });

  it("quotes the age and the drift of that answer when upstream is unreadable", async () => {
    const path = fresh();
    await drift(
      { tree: { ...CURRENT, "openapi/b.json": "c".repeat(40) } },
      PINNED,
      path,
    );

    const later = await drift(
      { throws: true },
      PINNED,
      path,
      NOON + 3 * 24 * 3_600_000,
    );

    expect(later.code).toBe(2);
    expect(later.err).toContain("3 days ago");
    expect(later.err).toContain("drift in b.json");
    expect(later.err).toContain(HEAD.slice(0, 8));
  });

  // Half an hour is not an hour. `Math.round` made it one, which overstates
  // how much this machine knows (review of #406).
  it.each([
    [30 * 60_000, "under an hour ago"],
    [90 * 60_000, "1 hour ago"],
    [5 * 3_600_000, "5 hours ago"],
  ])("reports a stamp %i ms old as %s", async (elapsed, shown) => {
    const path = fresh();
    await drift({ tree: CURRENT }, PINNED, path);

    const later = await drift({ throws: true }, PINNED, path, NOON + elapsed);

    expect(later.err).toContain(shown);
  });

  // Both used to be a crash rather than a message, and a crash exits 1, which
  // the pre-push note reads as drift (review of #406).
  it.each([
    ["corrupt", "{not json"],
    ["missing its fields", '{"checkedAt":"2026-09-14T12:00:00.000Z"}'],
    ["holding the wrong types", '{"checkedAt":1,"upstreamCommit":2,"drift":3}'],
  ])("survives a stamp that is %s", async (_case, content) => {
    const path = fresh();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);

    const result = await drift({ throws: true }, PINNED, path);

    expect(result.code).toBe(2);
    expect(result.err).toContain("no previous successful check");
  });

  // A run that learned nothing must not erase what the last one knew, or the
  // age in that message walks backwards every time the network blips.
  it("leaves the previous answer alone when it could not look", async () => {
    const path = fresh();
    await drift({ tree: CURRENT }, PINNED, path);
    const before = readFileSync(path, "utf8");

    await drift({ throws: true }, PINNED, path, NOON + 3_600_000);

    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("writes nothing at all when there is no stamp path", async () => {
    const path = fresh();

    await drift({ tree: CURRENT }, PINNED, null);

    expect(existsSync(path)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────── the cli

describe("cli: anything it did not compute is exit 2", () => {
  // Node exits 1 on an uncaught rejection, and 1 is the code that means
  // DRIFT: an unreadable baseline used to be reported by .husky/pre-push as
  // "the pinned PayPal documents are behind upstream" (review of #406).
  it("reports a crash as unknown rather than as drift", async () => {
    const err: string[] = [];
    // A baseline that parsed and is not a baseline. `run()` reads
    // `record.documents` before it enters any try, so this is exactly the
    // crash the cli has to absorb rather than let node exit 1 over.
    const notABaseline = { commit: PINNED.commit } as unknown as typeof PINNED;
    const code = await cli({
      record: notABaseline,
      stampPath: null,
      err: (line: string) => err.push(line),
    });

    expect(code).toBe(2);
    expect(err.join("\n")).toContain("crashed before it could answer");
    expect(err.join("\n")).toContain("not drift");
  });

  it("passes a computed verdict straight through", async () => {
    const { fetchImpl } = upstream({ tree: CURRENT });

    expect(
      await cli({
        fetchImpl,
        env: {},
        record: PINNED,
        stampPath: null,
        out: () => {},
        err: () => {},
      }),
    ).toBe(0);
  });
});
