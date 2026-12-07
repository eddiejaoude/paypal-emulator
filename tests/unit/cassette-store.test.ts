import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  CASSETTE_VERSION,
  cassetteFileName,
  freeCassetteFileName,
  isCassetteFileName,
} from "@/lib/cassette";
import type * as CassetteStore from "@/lib/cassette-store";
import type * as CassetteActions from "@/app/actions/cassette";
import type * as StateStore from "@/lib/state-store";
import { tempDataDir } from "../support/temp-data-dir";
import { clearStoredProfiles } from "../support/credential-profiles";
import { at } from "../support/at";

/**
 * Narrows a listing to the readable summary an assertion is about, failing
 * with the store's own reason when the entry turned out to be unreadable
 * (#254). A type guard, so the `.entries`/`.bytes` reads below stay typed.
 */
function readable(
  listing: CassetteStore.CassetteListing,
): CassetteStore.CassetteSummary {
  if (listing.status !== "readable") {
    throw new Error(`Expected a readable cassette, got: ${listing.reason}`);
  }
  return listing;
}

/**
 * Writing and reading cassettes on disk (lib/cassette-store).
 *
 * The load-bearing claim is redaction ON WRITE: a cassette is a file a
 * developer commits, so a token that reaches it is a token in git. Both bodies
 * AND the match key go through redactForStorage first, which is also what makes
 * a replay match — the key is computed from the masked bytes on both sides.
 */

// A credentialed sandbox process: recording is only allowed off the emulator.
const DATA_DIR = tempDataDir("cassette-store", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

// The actions revalidate; nothing here needs a Next request context.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

let store: typeof CassetteStore;
let actions: typeof CassetteActions;
let state: typeof StateStore;

const TOKEN_RESPONSE = JSON.stringify({
  access_token: "A21AA-real-token",
  token_type: "Bearer",
  expires_in: 32400,
});

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function cassetteFiles(): string[] {
  // Absent until the first exchange is written.
  return existsSync(join(DATA_DIR, "cassettes"))
    ? readdirSync(join(DATA_DIR, "cassettes"))
    : [];
}

function onlyCassette(): string {
  return readFileSync(
    join(DATA_DIR, "cassettes", at(cassetteFiles(), 0)),
    "utf8",
  );
}
// Deferred so the data dir above is in place before these modules first read
// it. Belt and braces since #285 (see tests/support/temp-data-dir):
// lib/state-store and lib/env-flags resolve the data directory per use.

beforeAll(async () => {
  store = await import("@/lib/cassette-store");
  actions = await import("@/app/actions/cassette");
  state = await import("@/lib/state-store");
});

describe("mode and session", () => {
  it("starts off, with no session and no directory", async () => {
    expect(await store.getCassetteMode()).toBe("off");
    expect(await store.currentSession()).toBe(null);
    expect(await store.listCassettes()).toEqual([]);
  });

  it("opens one cassette per recording session", async () => {
    const first = await store.setCassetteMode("record");
    expect(first.session).toMatch(/\.json$/);
    // Re-entering record without leaving it keeps the same file: a dev-server
    // restart mid-recording must not orphan the cassette.
    expect((await store.setCassetteMode("record")).session).toBe(first.session);

    await store.setCassetteMode("off");
    expect(await store.currentSession()).toBe(null);

    const second = await store.setCassetteMode("record");
    expect(second.session).not.toBe(first.session);
  });

  it("persists strict replay", async () => {
    expect(await store.isStrictReplay()).toBe(false);
    await store.setStrictReplay(true);
    expect(await store.isStrictReplay()).toBe(true);
    await store.setStrictReplay(false);
  });
});

/**
 * #206: a session used to be named for the millisecond it opened and nothing
 * else, so record → off → record inside one tick handed the second session the
 * first one's file. The clock is FROZEN here on purpose — every assertion below
 * has to hold without time passing, which is what the old workaround (nudging
 * the clock a second forward) was hiding.
 */
describe("session names within one millisecond", () => {
  const FROZEN = new Date("2026-03-17T14:23:45.123Z");
  const STAMP = "2026-03-17T14-23-45-123Z";
  const CASSETTES = join(DATA_DIR, "cassettes");

  beforeEach(async () => {
    vi.useRealTimers();
    for (const name of cassetteFiles()) await store.deleteCassette(name);
    await store.setCassetteMode("off");
    // Each test starts as a fresh install would: nothing on disk and no
    // earlier session name remembered, so the names below are the store's
    // first, second and third choices rather than a neighbour test's leftovers.
    await state.setConfig("cassette_last_session_file", "");
    vi.useFakeTimers({ toFake: ["Date"], now: FROZEN });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Open a session and write one exchange to it. Returns the session name. */
  async function session(path: string): Promise<string> {
    const opened = await store.setCassetteMode("record");
    const exchange = {
      method: "GET",
      path,
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    expect(
      await store.recordExchange({
        exchange,
        key: store.keyFor(exchange),
        status: 200,
        headers: {},
        responseBytes: bytes("{}"),
        responseContentType: "application/json",
        environment: "sandbox",
      }),
    ).toBe("recorded");
    await store.setCassetteMode("off");
    return opened.session ?? "";
  }

  it("opens a session before the cassette directory exists", async () => {
    // The premise, asserted rather than assumed: nothing has been written yet,
    // so the name is resolved with no directory to read.
    expect(existsSync(CASSETTES)).toBe(false);
    const opened = await store.setCassetteMode("record");
    expect(opened.session).toBe(`${STAMP}.json`);
    expect(isCassetteFileName(opened.session ?? "")).toBe(true);
    expect(cassetteFiles()).toEqual([]);
  });

  it("gives the second session in the same tick its own file", async () => {
    const before = Date.now();
    const first = await session("/v1/a");
    const second = await session("/v1/b");
    // The clock never moved, so a second file cannot be the clock's doing.
    expect(Date.now()).toBe(before);

    expect(first).toBe(`${STAMP}.json`);
    expect(second).toBe(`${STAMP}_001.json`);
    expect(existsSync(join(CASSETTES, first))).toBe(true);
    expect(existsSync(join(CASSETTES, second))).toBe(true);
    expect(cassetteFiles().sort()).toEqual([first, second]);

    // Newest first, and one entry each: neither session appended to the other.
    const summaries = await store.listCassettes();
    expect(summaries.map((s) => s.name)).toEqual([second, first]);
    expect(summaries.map((s) => readable(s).entries)).toEqual([1, 1]);
    expect([first, second].map(isCassetteFileName)).toEqual([true, true]);
  });

  it("does not reuse the name of a session that recorded nothing", async () => {
    const first = await store.setCassetteMode("record");
    await store.setCassetteMode("off");
    const second = await store.setCassetteMode("record");
    // Nothing reached disk, so only the remembered previous name can have
    // moved the second session off it.
    expect(cassetteFiles()).toEqual([]);
    expect(first.session).toBe(`${STAMP}.json`);
    expect(second.session).toBe(`${STAMP}_001.json`);
  });

  it("keeps one file per session through three collisions", async () => {
    const names = [
      await session("/v1/a"),
      await session("/v1/b"),
      await session("/v1/c"),
      await session("/v1/d"),
    ];
    expect(names).toEqual([
      `${STAMP}.json`,
      `${STAMP}_001.json`,
      `${STAMP}_002.json`,
      `${STAMP}_003.json`,
    ]);
    const summaries = await store.listCassettes();
    expect(summaries.map((s) => s.name)).toEqual([...names].reverse());
    expect(summaries.map((s) => readable(s).entries)).toEqual([1, 1, 1, 1]);
  });

  it("opens a fresh cassette when the session config was cleared by hand", async () => {
    const first = await session("/v1/a");
    await state.setConfig("cassette_mode", "record");
    await state.setConfig("cassette_session_file", "");
    const exchange = {
      method: "GET",
      path: "/v1/recovered",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    expect(
      await store.recordExchange({
        exchange,
        key: store.keyFor(exchange),
        status: 200,
        headers: {},
        responseBytes: bytes("{}"),
        responseContentType: "application/json",
        environment: "sandbox",
      }),
    ).toBe("recorded");
    expect(await store.currentSession()).toBe(`${STAMP}_001.json`);
    // The recovered exchange went to its own cassette, not into the closed
    // session's file.
    const summaries = await store.listCassettes();
    expect(summaries.map((s) => s.name)).toEqual([`${STAMP}_001.json`, first]);
    expect(summaries.map((s) => readable(s).entries)).toEqual([1, 1]);
  });

  it("refuses a session name it would never write", async () => {
    const first = await session("/v1/a");
    await state.setConfig("cassette_mode", "record");
    for (const hand of ["   ", "../escape.json", "notes.txt"]) {
      await state.setConfig("cassette_session_file", hand);
      const exchange = {
        method: "GET",
        path: `/v1/${encodeURIComponent(hand)}`,
        requestBytes: new Uint8Array(),
        contentType: null,
      };
      expect(
        await store.recordExchange({
          exchange,
          key: store.keyFor(exchange),
          status: 200,
          headers: {},
          responseBytes: bytes("{}"),
          responseContentType: "application/json",
          environment: "sandbox",
        }),
      ).toBe("recorded");
      expect(isCassetteFileName((await store.currentSession()) ?? "")).toBe(
        true,
      );
      expect(existsSync(join(DATA_DIR, "escape.json"))).toBe(false);
    }
    // Three refused names, three fresh cassettes beside the first session's.
    expect(cassetteFiles().sort()).toEqual([
      first,
      `${STAMP}_001.json`,
      `${STAMP}_002.json`,
      `${STAMP}_003.json`,
    ]);
  });

  it("refuses to hand back a name that is already taken", () => {
    // The control: nothing taken, so the instant's own name is free.
    expect(freeCassetteFileName(() => false, FROZEN)).toBe(`${STAMP}.json`);
    expect(() => freeCassetteFileName(() => true, FROZEN)).toThrow();
  });

  it("leaves the mode alone when no name is free", async () => {
    // Every name this instant can carry, already on disk. The files need no
    // contents: cassetteNames() decides by name.
    mkdirSync(CASSETTES, { recursive: true });
    const taken = [
      `${STAMP}.json`,
      ...Array.from(
        { length: 999 },
        (_, n) => `${STAMP}_${String(n + 1).padStart(3, "0")}.json`,
      ),
    ];
    for (const name of taken) writeFileSync(join(CASSETTES, name), "");

    await expect(store.setCassetteMode("record")).rejects.toThrow();
    // Mode and session move together or not at all: a stored "record" with no
    // session would have the proxy recording into nothing on every call.
    expect(await store.getCassetteMode()).toBe("off");
    expect(await store.currentSession()).toBe(null);

    // The control: free one name back and the same call succeeds, taking
    // exactly the freed name.
    rmSync(join(CASSETTES, `${STAMP}_500.json`));
    expect((await store.setCassetteMode("record")).session).toBe(
      `${STAMP}_500.json`,
    );
    expect(await store.getCassetteMode()).toBe("record");

    rmSync(CASSETTES, { recursive: true, force: true });
  });

  it("refuses a name it could not read back", () => {
    // Not hypothetical, and no mocking: ISO 8601 expanded years carry a
    // leading "+", which isCassetteFileName refuses, and `now` is a public
    // parameter. openSession only ever passes `new Date()`, so this is
    // unreachable there until the year 10000 — but the guard is what makes
    // that a fact rather than an assumption.
    const expanded = new Date(Date.UTC(10000, 0, 1));
    expect(expanded.toISOString()).toBe("+010000-01-01T00:00:00.000Z");
    expect(isCassetteFileName(cassetteFileName(expanded))).toBe(false);
    expect(() => freeCassetteFileName(() => false, expanded)).toThrow();
    // The control: an ordinary instant resolves to a name it can read back.
    expect(isCassetteFileName(freeCassetteFileName(() => false, FROZEN))).toBe(
      true,
    );
  });
});

describe("recording", () => {
  beforeEach(async () => {
    for (const name of cassetteFiles()) await store.deleteCassette(name);
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
  });

  it("masks the minted token before it reaches disk", async () => {
    const exchange = {
      method: "POST",
      path: "/v1/oauth2/token",
      requestBytes: bytes("grant_type=client_credentials&client_secret=shh"),
      contentType: "application/x-www-form-urlencoded",
    };
    const outcome = await store.recordExchange({
      exchange,
      key: store.keyFor(exchange),
      status: 200,
      headers: { "content-type": "application/json" },
      responseBytes: bytes(TOKEN_RESPONSE),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    expect(outcome).toBe("recorded");

    const raw = onlyCassette();
    expect(raw).not.toContain("A21AA-real-token");
    expect(raw).not.toContain("shh");
    expect(raw).toContain("••••••••");
    // The metadata the allow-list keeps is still there — a masked cassette is
    // still a useful fixture.
    expect(raw).toContain("expires_in");
  });

  it("masks bank coordinates before they reach a committable cassette", async () => {
    const exchange = {
      method: "POST",
      path: "/v2/checkout/orders",
      requestBytes: bytes(
        JSON.stringify({
          payment_source: {
            bank: {
              ach_debit: {
                account_number: "123456789",
                routing_number: "021000021",
              },
            },
          },
        }),
      ),
      contentType: "application/json",
    };
    const outcome = await store.recordExchange({
      exchange,
      key: store.keyFor(exchange),
      status: 201,
      headers: { "content-type": "application/json" },
      responseBytes: bytes(JSON.stringify({ id: "ORD-1", status: "CREATED" })),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    expect(outcome).toBe("recorded");

    const raw = onlyCassette();
    expect(raw).not.toContain("123456789");
    expect(raw).not.toContain("021000021");
    expect(raw).toContain("••••••••");
  });

  it("keys a request on its REDACTED body, so a replay matches", async () => {
    const withSecret = {
      method: "POST",
      path: "/v1/oauth2/token",
      requestBytes: bytes("client_secret=shh&grant_type=client_credentials"),
      contentType: "application/x-www-form-urlencoded",
    };
    const key = store.keyFor(withSecret);
    expect(key).not.toContain("shh");
    // Replay recomputes the key from the caller's raw body — same key.
    expect(store.keyFor({ ...withSecret })).toBe(key);
    // And the already-masked form of the same body keys identically, because
    // redaction is idempotent.
    expect(
      store.keyFor({
        ...withSecret,
        requestBytes: bytes(
          "client_secret=••••••••&grant_type=client_credentials",
        ),
      }),
    ).toBe(key);
  });

  it("keys a non-textual body by digest, not by its length", async () => {
    const png = (byte: number) => ({
      method: "POST",
      path: "/v1/upload",
      requestBytes: new Uint8Array([137, 80, 78, 71, byte]),
      contentType: "image/png",
    });
    expect(store.keyFor(png(1))).toContain("sha256:");
    expect(store.keyFor(png(1))).toBe(store.keyFor(png(1)));
    expect(store.keyFor(png(1))).not.toBe(store.keyFor(png(2)));
  });

  it("stores a binary response base64 and replays the exact bytes", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const exchange = {
      method: "GET",
      path: "/v2/invoicing/invoices/INV-1/generate-qr-code",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const key = store.keyFor(exchange);
    await store.recordExchange({
      exchange,
      key,
      status: 200,
      headers: { "content-type": "image/png" },
      responseBytes: png,
      responseContentType: "image/png",
      environment: "sandbox",
    });
    const entry = store.findRecording(key)!;
    expect(entry.encoding).toBe("base64");
    expect([...Buffer.from(entry.body, "base64")]).toEqual([...png]);
  });

  // #283 item 3 replaced the contract this test used to pin ("supersedes an
  // earlier take of the same call": one entry per key, and replay serving the
  // newest). Both takes are now kept, and what is asserted instead is the
  // order replay walks them in, plus the settled answer repeating once the
  // sequence runs out.
  it("keeps both takes of the same call, and replays them in order", async () => {
    const exchange = {
      method: "POST",
      path: "/v2/checkout/orders",
      requestBytes: bytes('{"intent":"CAPTURE"}'),
      contentType: "application/json",
    };
    const key = store.keyFor(exchange);
    for (const value of ["first", "second"]) {
      await store.recordExchange({
        exchange,
        key,
        status: 201,
        headers: {},
        responseBytes: bytes(JSON.stringify({ id: value })),
        responseContentType: "application/json",
        environment: "sandbox",
      });
    }
    const summary = readable(at(await store.listCassettes(), 0));
    expect(summary.entries).toBe(2);
    expect(store.findRecording(key)?.body).toContain("first");
    expect(store.findRecording(key)?.body).toContain("second");
    // Exhausted: the last take is what a settled resource keeps answering.
    expect(store.findRecording(key)?.body).toContain("second");
  });

  it("refuses to record a response too large to replay exactly", async () => {
    const exchange = {
      method: "GET",
      path: "/v1/reporting/transactions",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const outcome = await store.recordExchange({
      exchange,
      key: store.keyFor(exchange),
      status: 200,
      headers: {},
      responseBytes: new Uint8Array(store.MAX_CASSETTE_BODY_BYTES + 1),
      responseContentType: "application/octet-stream",
      environment: "sandbox",
    });
    expect(outcome).toBe("skipped-too-large");
    expect(cassetteFiles()).toEqual([]);
  });

  it("summarises what is on disk, newest first", async () => {
    const record = async (path: string) => {
      const exchange = {
        method: "GET",
        path,
        requestBytes: new Uint8Array(),
        contentType: null,
      };
      await store.recordExchange({
        exchange,
        key: store.keyFor(exchange),
        status: 200,
        headers: {},
        responseBytes: bytes("{}"),
        responseContentType: "application/json",
        environment: "sandbox",
      });
    };
    await record("/v1/a");
    await store.setCassetteMode("off");
    // No clock nudge: the store resolves a session name against what is
    // already taken, so two sessions in one tick still get a file each
    // ("session names within one millisecond" pins that directly).
    await store.setCassetteMode("record");
    await record("/v1/b");

    const summaries = await store.listCassettes();
    expect(summaries).toHaveLength(2);
    expect(at(summaries, 0).name > at(summaries, 1).name).toBe(true);
    const newest = readable(at(summaries, 0));
    expect(newest.entries).toBe(1);
    expect(newest.environment).toBe("sandbox");
    expect(newest.bytes).toBeGreaterThan(0);
  });
});

describe("lookup and deletion", () => {
  it("finds nothing for an unrecorded key", () => {
    expect(store.findRecording("GET /nothing/here")).toBe(null);
  });

  it("refuses a name that could escape the cassette directory", async () => {
    expect(await store.deleteCassette("../state.json")).toBe(false);
    expect(await store.deleteCassette("nope.json")).toBe(false);
  });

  it("stops replaying an entry once its cassette is deleted", async () => {
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
    const exchange = {
      method: "GET",
      path: "/v1/gone",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const key = store.keyFor(exchange);
    await store.recordExchange({
      exchange,
      key,
      status: 200,
      headers: {},
      responseBytes: bytes("{}"),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    expect(store.findRecording(key)).not.toBe(null);

    for (const name of cassetteFiles()) {
      expect(await store.deleteCassette(name)).toBe(true);
    }
    expect(store.findRecording(key)).toBe(null);
  });
});

describe("the mode gate", () => {
  it("refuses replay while PayPal Emulator is not offline", async () => {
    const result = await actions.updateCassetteMode("replay");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(
      /only\s+runs offline|Switch PayPal Emulator to Offline/,
    );
  });

  it("refuses an unknown mode", async () => {
    expect((await actions.updateCassetteMode("rewind")).error).toContain(
      "Unknown cassette mode",
    );
  });

  it("accepts record here, because this process has credentials", async () => {
    expect((await actions.updateCassetteMode("record")).success).toBe(true);
    expect(await store.getCassetteMode()).toBe("record");
    expect((await actions.updateCassetteStrict(true)).success).toBe(true);
    expect(await store.isStrictReplay()).toBe(true);
    await actions.updateCassetteStrict(false);
  });

  it("reports a deletion that matched nothing", async () => {
    expect((await actions.removeCassette("never.json")).error).toContain(
      "No such cassette",
    );
  });

  it("deletes through the action", async () => {
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
    const exchange = {
      method: "GET",
      path: "/v1/deleted-by-action",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    await store.recordExchange({
      exchange,
      key: store.keyFor(exchange),
      status: 200,
      headers: {},
      responseBytes: bytes("{}"),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    const summary = at(await store.listCassettes(), 0);
    expect((await actions.removeCassette(summary.name)).success).toBe(true);
    expect(await store.listCassettes()).toEqual([]);
  });

  it("refuses record once the process is offline", async () => {
    // The other side of the gate: same action, same call, no stored profile —
    // which is the whole of "PayPal Emulator cannot go online" now.
    await clearStoredProfiles();
    const result = await actions.updateCassetteMode("record");
    expect(result.success).toBe(false);
    expect(result.error).toContain("Switch PayPal Emulator to Sandbox");
    // …and replay is the one that is now allowed.
    expect((await actions.updateCassetteMode("replay")).success).toBe(true);
  });
});

/**
 * #283 item 4: a cassette write is atomic. `appendEntry` rewrites the whole
 * file on every append, so a direct writeFileSync over the target would leave
 * a truncated, no-longer-parseable file if the process died mid-write. It now
 * writes a uniquely named tmp beside the target and renames it into place.
 *
 * This is the CRASH story, not the concurrency story: the promise chain in
 * `recordExchange` still orders concurrent appends. These tests pin the crash
 * guarantee (the previous file survives an interrupted write) and the tmp
 * naming (each append gets its own fragment, which is what keeps two PayPal Emulator instances
 * on one data directory from clobbering each other).
 *
 * A failed append also has to leave the store usable: `writes` is the chain
 * every later recording queues behind, so `recordExchange` parks a settled
 * promise there rather than the rejected one, and the last test below records
 * again after the interruption to prove it.
 */
describe("atomic writes", () => {
  const CASSETTES = join(DATA_DIR, "cassettes");

  beforeEach(async () => {
    for (const name of cassetteFiles()) await store.deleteCassette(name);
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
  });

  function record(path: string, id: string) {
    const exchange = {
      method: "GET",
      path,
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    return store.recordExchange({
      exchange,
      key: store.keyFor(exchange),
      status: 200,
      headers: {},
      responseBytes: bytes(JSON.stringify({ id })),
      responseContentType: "application/json",
      environment: "sandbox",
    });
  }

  function tmpFragments(): string[] {
    return cassetteFiles().filter((name) => name.endsWith(".tmp"));
  }

  it("lands the entry and leaves no temporary fragment behind", async () => {
    const exchange = {
      method: "GET",
      path: "/v1/atomic-happy",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const key = store.keyFor(exchange);
    const outcome = await store.recordExchange({
      exchange,
      key,
      status: 200,
      headers: {},
      responseBytes: bytes(JSON.stringify({ id: "happy" })),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    expect(outcome).toBe("recorded");
    expect(store.findRecording(key)).not.toBe(null);
    // The rename replaced the target outright; no half-written tmp is left.
    expect(tmpFragments()).toEqual([]);
  });

  it.each([
    {
      label: "truncated JSON",
      raw: '{"version":1,"entries":[',
      expectsCause: true,
    },
    {
      label: "structurally invalid JSON",
      raw: '{"version":999,"entries":[]}',
      expectsCause: false,
    },
  ])(
    "boundary: refuses $label unchanged and can append after repair",
    async ({ raw, expectsCause }) => {
      const name = await store.currentSession();
      if (!name) throw new Error("Expected an open recording session.");
      const path = join(CASSETTES, name);
      const malformed = Buffer.from(raw, "utf8");
      mkdirSync(CASSETTES, { recursive: true });
      writeFileSync(path, malformed);

      let caught: unknown;
      try {
        await record("/v1/malformed", "refused");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(store.MalformedCassetteError);
      if (!(caught instanceof store.MalformedCassetteError)) {
        throw new Error("Expected a malformed cassette error.");
      }
      expect(caught.message).toBe(
        `PayPal Emulator could not append to malformed cassette ${path}.`,
      );
      expect("cause" in caught).toBe(expectsCause);
      if (expectsCause) expect(caught.cause).toBeInstanceOf(SyntaxError);
      expect(readFileSync(path)).toEqual(malformed);
      expect(tmpFragments()).toEqual([]);

      const createdAt = "2026-09-21T00:00:00.000Z";
      writeFileSync(
        path,
        `${JSON.stringify(
          {
            version: CASSETTE_VERSION,
            createdAt,
            environment: "sandbox",
            entries: [],
          },
          null,
          2,
        )}\n`,
      );
      await expect(record("/v1/repaired", "appended")).resolves.toBe(
        "recorded",
      );
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
        version: CASSETTE_VERSION,
        createdAt,
        environment: "sandbox",
        entries: [{ path: "/v1/repaired" }],
      });
    },
  );

  it("boundary: every append writes its own temporary file, so a second PayPal Emulator cannot clobber this one", async () => {
    // The clobber a fixed `<name>.tmp` allows is cross-process: two PayPal Emulator instances
    // on one data directory, which `writes` cannot order and no in-process
    // test can stage. What is asserted here is therefore the property that
    // rules it out, a distinct fragment per append, rather than the race
    // itself; in this process the chain already serialises these two
    // appends. The spy delegates to the real writeFileSync (vi.spyOn calls
    // through) and only records the tmp targets it is handed;
    // syncBuiltinESMExports rebinds the module's live `writeFileSync` import
    // to the spy, then back on restore.
    const spy = vi.spyOn(fs, "writeFileSync");
    syncBuiltinESMExports();
    let tmpWrites: string[] = [];
    try {
      const keyA = store.keyFor({
        method: "GET",
        path: "/v1/tick-a",
        requestBytes: new Uint8Array(),
        contentType: null,
      });
      const keyB = store.keyFor({
        method: "GET",
        path: "/v1/tick-b",
        requestBytes: new Uint8Array(),
        contentType: null,
      });
      await Promise.all([record("/v1/tick-a", "a"), record("/v1/tick-b", "b")]);
      tmpWrites = spy.mock.calls
        .map((call) => String(call[0]))
        .filter((path) => path.startsWith(CASSETTES) && path.endsWith(".tmp"));
      expect(store.findRecording(keyA)).not.toBe(null);
      expect(store.findRecording(keyB)).not.toBe(null);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    // Two appends, two distinct fragments, none left on disk afterwards.
    expect(tmpWrites).toHaveLength(2);
    expect(new Set(tmpWrites).size).toBe(2);
    expect(tmpFragments()).toEqual([]);
    // Both takes landed in the one session file, which listCassettes reads
    // back (a broken file would not be listed).
    const summaries = await store.listCassettes();
    expect(summaries).toHaveLength(1);
    expect(readable(at(summaries, 0)).entries).toBe(2);
  });

  it("boundary: an interrupted write keeps the previous file intact and surfaces the error", async () => {
    // A first append lands normally; this is the file the crash must not lose.
    const first = {
      method: "GET",
      path: "/v1/atomic-keep",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const firstKey = store.keyFor(first);
    await store.recordExchange({
      exchange: first,
      key: firstKey,
      status: 200,
      headers: {},
      responseBytes: bytes(JSON.stringify({ id: "kept" })),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    expect(readable(at(await store.listCassettes(), 0)).entries).toBe(1);

    // The rename fails, exactly as a crash between write and rename would: the
    // tmp is written, then the swap never completes.
    const name = await store.currentSession();
    if (!name) throw new Error("Expected an open recording session.");
    const target = join(CASSETTES, name);
    const boom = Object.assign(new Error("EIO: i/o error, rename"), {
      code: "EIO",
    });
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();
    try {
      const second = {
        method: "GET",
        path: "/v1/atomic-lost",
        requestBytes: new Uint8Array(),
        contentType: null,
      };
      // The error propagates rather than being swallowed: a caller must never
      // be told a recording landed when it did not.
      await expect(
        store.recordExchange({
          exchange: second,
          key: store.keyFor(second),
          status: 200,
          headers: {},
          responseBytes: bytes(JSON.stringify({ id: "lost" })),
          responseContentType: "application/json",
          environment: "sandbox",
        }),
      ).rejects.toMatchObject({
        message: `PayPal Emulator could not write cassette ${target}.`,
        cause: boom,
      });
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }

    // The earlier cassette is untouched: listCassettes still reads it back and
    // it still holds exactly its earlier entry.
    const summaries = await store.listCassettes();
    expect(summaries).toHaveLength(1);
    expect(readable(at(summaries, 0)).entries).toBe(1);
    expect(store.findRecording(firstKey)).not.toBe(null);
    // The failed write's fragment was cleaned up, not orphaned.
    expect(tmpFragments()).toEqual([]);

    // The store still records: a rejected append must not be left parked on
    // the serialising chain, or one disk error would end the session.
    const third = {
      method: "GET",
      path: "/v1/atomic-after",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const thirdKey = store.keyFor(third);
    await expect(
      store.recordExchange({
        exchange: third,
        key: thirdKey,
        status: 200,
        headers: {},
        responseBytes: bytes(JSON.stringify({ id: "after" })),
        responseContentType: "application/json",
        environment: "sandbox",
      }),
    ).resolves.toBe("recorded");
    expect(store.findRecording(thirdKey)).not.toBe(null);
  });
});

/**
 * #283 item 3: a cassette records every take of a call and replay walks them
 * in order, because a polled resource answers PENDING before it answers
 * COMPLETED and a retry answers 201 after the 500 that caused it. Replaying
 * only the newest take made both of those unreproducible offline.
 *
 * The cursor is per key and per process, rewound when the index reloads (the
 * cassette directory changed under it) and when cassette mode is set. Once a
 * sequence is exhausted the last take repeats, which is what polling a settled
 * resource really returns.
 */
describe("ordered replay", () => {
  beforeEach(async () => {
    for (const name of cassetteFiles()) await store.deleteCassette(name);
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
  });

  /** Record one take of `path`, answering `status` with `body`. */
  async function take(
    path: string,
    status: number,
    body: unknown,
  ): Promise<string> {
    const exchange = {
      method: "GET",
      path,
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const key = store.keyFor(exchange);
    await store.recordExchange({
      exchange,
      key,
      status,
      headers: { "content-type": "application/json" },
      responseBytes: bytes(JSON.stringify(body)),
      responseContentType: "application/json",
      environment: "sandbox",
    });
    return key;
  }

  /** The next `count` replays of `key`, as `status body` pairs. */
  function replays(key: string, count: number): string[] {
    const served: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const entry = store.findRecording(key);
      served.push(entry === null ? "miss" : `${entry.status} ${entry.body}`);
    }
    return served;
  }

  it("replays a polled call in the order it was recorded", async () => {
    let key = "";
    for (const status of ["PENDING", "PENDING", "COMPLETED"]) {
      key = await take("/v2/payments/captures/CAP-1", 200, { status });
    }
    expect(replays(key, 3)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
    ]);
  });

  it("replays a failure and the retry that succeeded, in that order", async () => {
    await take("/v2/checkout/orders/ORD-RETRY", 500, {
      name: "INTERNAL_SERVER_ERROR",
    });
    const key = await take("/v2/checkout/orders/ORD-RETRY", 201, {
      id: "ORD-RETRY",
    });
    expect(replays(key, 2)).toEqual([
      '500 {"name":"INTERNAL_SERVER_ERROR"}',
      '201 {"id":"ORD-RETRY"}',
    ]);
  });

  it("boundary: keeps serving the last take once the sequence is exhausted", async () => {
    await take("/v2/payments/captures/CAP-2", 200, { status: "PENDING" });
    const key = await take("/v2/payments/captures/CAP-2", 200, {
      status: "COMPLETED",
    });
    expect(replays(key, 4)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
      '200 {"status":"COMPLETED"}',
      '200 {"status":"COMPLETED"}',
    ]);
  });

  it("boundary: a cassette recorded before ordering replays its one take every time", async () => {
    // What every file written before #283 item 3 looks like: one entry per
    // key. It is a length-one sequence, which is why nothing needs migrating.
    await store.setCassetteMode("off");
    for (const name of cassetteFiles()) await store.deleteCassette(name);
    const key = "GET /v1/legacy";
    mkdirSync(join(DATA_DIR, "cassettes"), { recursive: true });
    writeFileSync(
      join(DATA_DIR, "cassettes", "2026-03-17T14-23-45-123Z.json"),
      JSON.stringify({
        version: 1,
        createdAt: "2026-03-17T14:23:45.123Z",
        environment: "sandbox",
        entries: [
          {
            key,
            method: "GET",
            path: "/v1/legacy",
            status: 200,
            headers: { "content-type": "application/json" },
            body: '{"id":"one-take"}',
            encoding: "utf8",
            recordedAt: "2026-03-17T14:23:45.456Z",
          },
        ],
      }),
    );
    expect(replays(key, 3)).toEqual([
      '200 {"id":"one-take"}',
      '200 {"id":"one-take"}',
      '200 {"id":"one-take"}',
    ]);
  });

  it("boundary: a later cassette holding no entries leaves the recorded takes alone", async () => {
    // The empty sequence, which is a real file: a session that was switched on
    // and off, or one a developer emptied by hand. A later cassette replaces
    // an earlier one's takes PER KEY, so an empty one replaces nothing, and
    // the key it does not mention is neither blanked nor made a miss.
    await take("/v1/still-there", 200, { status: "PENDING" });
    const key = await take("/v1/still-there", 200, { status: "COMPLETED" });
    mkdirSync(join(DATA_DIR, "cassettes"), { recursive: true });
    writeFileSync(
      join(DATA_DIR, "cassettes", "2099-03-17T14-24-00-000Z.json"),
      JSON.stringify({
        version: 1,
        createdAt: "2099-03-17T14:24:00.000Z",
        environment: "sandbox",
        entries: [],
      }),
    );
    expect(replays(key, 2)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
    ]);
    // And a key nothing ever recorded is still a miss, which is what strict
    // replay refuses and non-strict falls through to the emulator on.
    expect(store.findRecording("GET /v1/never-recorded")).toBe(null);
  });

  it("rewinds to the first take when the cassette directory changes", async () => {
    await take("/v1/rewound", 200, { status: "PENDING" });
    const key = await take("/v1/rewound", 200, { status: "COMPLETED" });
    expect(replays(key, 1)).toEqual(['200 {"status":"PENDING"}']);

    // Recording anything rewrites the session file, so the index the cursor
    // was counting against is gone: the next replay starts the sequence again.
    await take("/v1/unrelated", 200, { ok: true });
    expect(replays(key, 2)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
    ]);
  });

  it("rewinds to the first take when cassette mode is set", async () => {
    await take("/v1/re-run", 200, { status: "PENDING" });
    const key = await take("/v1/re-run", 200, { status: "COMPLETED" });
    expect(replays(key, 2)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
    ]);

    // Nothing on disk changes here: picking a mode is the other rewind, and
    // it is what makes a second test run replay the poll from PENDING again.
    await store.setCassetteMode("off");
    expect(replays(key, 1)).toEqual(['200 {"status":"PENDING"}']);
  });

  it("boundary: two interleaved calls keep their own cursors", async () => {
    await take("/v1/poll-a", 200, { call: "a", take: 1 });
    await take("/v1/poll-b", 200, { call: "b", take: 1 });
    const a = await take("/v1/poll-a", 200, { call: "a", take: 2 });
    const b = await take("/v1/poll-b", 200, { call: "b", take: 2 });

    expect([
      ...replays(a, 1),
      ...replays(b, 1),
      ...replays(a, 1),
      ...replays(b, 1),
    ]).toEqual([
      '200 {"call":"a","take":1}',
      '200 {"call":"b","take":1}',
      '200 {"call":"a","take":2}',
      '200 {"call":"b","take":2}',
    ]);
  });

  it("boundary: concurrent takes of one call both land, in the order the chain accepted them", async () => {
    // The promise chain in recordExchange is what orders these; before
    // ordering, the second take simply overwrote the first.
    const exchange = {
      method: "GET",
      path: "/v1/concurrent",
      requestBytes: new Uint8Array(),
      contentType: null,
    };
    const key = store.keyFor(exchange);
    const record = (id: string) =>
      store.recordExchange({
        exchange,
        key,
        status: 200,
        headers: { "content-type": "application/json" },
        responseBytes: bytes(JSON.stringify({ id })),
        responseContentType: "application/json",
        environment: "sandbox",
      });
    await Promise.all([record("queued-first"), record("queued-second")]);

    expect(readable(at(await store.listCassettes(), 0)).entries).toBe(2);
    expect(replays(key, 2)).toEqual([
      '200 {"id":"queued-first"}',
      '200 {"id":"queued-second"}',
    ]);
  });

  it("rewinds the cursors the OTHER module instance reads, which is what a production build has", async () => {
    // `next start` loads this module twice: the proxy route resolves it
    // through chunks/[turbopack]_runtime.js, the Settings page and its
    // updateCassetteMode action through chunks/ssr/[turbopack]_runtime.js.
    // A module-level cursor map means Settings clears a copy the route never
    // reads, so picking a mode does not rewind replay at all. resetModules
    // gives a second instance the same way, and globalThis is what makes the
    // two agree.
    await take("/v1/two-instances", 200, { status: "PENDING" });
    const key = await take("/v1/two-instances", 200, { status: "COMPLETED" });
    expect(replays(key, 2)).toEqual([
      '200 {"status":"PENDING"}',
      '200 {"status":"COMPLETED"}',
    ]);

    vi.resetModules();
    const settingsInstance = await import("@/lib/cassette-store");
    // Without this the test would pass on a module-local map by accident.
    expect(settingsInstance).not.toBe(store);

    await settingsInstance.setCassetteMode("off");
    expect(replays(key, 1)).toEqual(['200 {"status":"PENDING"}']);
  });
});

describe("cassette filesystem read errors", () => {
  const CASSETTES = join(DATA_DIR, "cassettes");
  const NAME = "2026-09-18T09-00-00-000Z.json";

  function failure(
    code: "EACCES" | "EIO" | "ENOENT",
    syscall: "open" | "scandir",
    path: string,
  ): NodeJS.ErrnoException {
    const error: NodeJS.ErrnoException = new Error(
      `${code}: ${syscall} failed, ${path}`,
    );
    error.code = code;
    error.syscall = syscall;
    error.path = path;
    return error;
  }

  function cassette(key: string): string {
    return JSON.stringify({
      version: 1,
      createdAt: "2026-09-18T09:00:00.000Z",
      environment: "sandbox",
      entries: [
        {
          key,
          method: "GET",
          path: key.slice(key.indexOf(" ") + 1),
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "recovered" }),
          encoding: "utf8",
          recordedAt: "2026-09-18T09:00:01.000Z",
        },
      ],
    });
  }

  beforeEach(async () => {
    rmSync(CASSETTES, { recursive: true, force: true });
    // findRecording caches the directory signature, so every injected read
    // starts with a fresh index and cannot inherit a neighbour's result.
    vi.resetModules();
    store = await import("@/lib/cassette-store");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(CASSETTES, { recursive: true, force: true });
  });

  it("boundary: a missing cassette directory returns an empty list", async () => {
    expect(await store.listCassettes()).toEqual([]);
  });

  it("propagates a cassette directory permission failure with its cause", async () => {
    const boom = failure("EACCES", "scandir", CASSETTES);
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();

    await expect(store.listCassettes()).rejects.toMatchObject({
      message: `PayPal Emulator could not read cassette directory ${CASSETTES}.`,
      cause: boom,
    });
  });

  it("boundary: ignores a cassette that vanishes before it is read", async () => {
    mkdirSync(CASSETTES, { recursive: true });
    const path = join(CASSETTES, NAME);
    writeFileSync(path, "{}");
    const boom = failure("ENOENT", "open", path);
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();

    expect(await store.listCassettes()).toEqual([]);
  });

  it("keeps an unparseable cassette out of the list", async () => {
    mkdirSync(CASSETTES, { recursive: true });
    writeFileSync(join(CASSETTES, NAME), "{");

    expect(await store.listCassettes()).toEqual([]);
  });

  it("surfaces a cassette file I/O failure as an unreadable listing", async () => {
    mkdirSync(CASSETTES, { recursive: true });
    const path = join(CASSETTES, NAME);
    writeFileSync(path, "{}");
    const boom = failure("EIO", "open", path);
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();

    expect(await store.listCassettes()).toEqual([
      {
        status: "unreadable",
        name: NAME,
        reason: "PayPal Emulator could not read it",
      },
    ]);
  });

  it("surfaces a cassette file permission failure to replay with its cause", () => {
    mkdirSync(CASSETTES, { recursive: true });
    const path = join(CASSETTES, NAME);
    writeFileSync(path, "{}");
    const boom = failure("EACCES", "open", path);
    vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(store.findRecording("GET /v1/anything")).toBe(null);
    expect(store.unreadableCassettes()).toEqual([NAME]);
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const call = at(warn.mock.calls, 0);
    expect(call[0]).toBe("%s");
    expect(String(call[1])).toContain(NAME);
    expect(call[2]).toBe(boom);
    expect(store.findRecording("GET /v1/anything")).toBe(null);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("boundary: a permissions change reloads a cached unreadable cassette", () => {
    mkdirSync(CASSETTES, { recursive: true });
    const path = join(CASSETTES, NAME);
    const key = "GET /v1/recovered";
    writeFileSync(path, cassette(key));
    const boom = failure("EACCES", "open", path);
    const read = vi.spyOn(fs, "readFileSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(store.findRecording(key)).toBe(null);
    expect(store.unreadableCassettes()).toEqual([NAME]);
    expect(warn).toHaveBeenCalledTimes(1);
    const before = fs.statSync(path);

    read.mockRestore();
    syncBuiltinESMExports();
    const permissions = before.mode & 0o777;
    fs.chmodSync(path, permissions === 0o600 ? 0o644 : 0o600);
    const after = fs.statSync(path);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ctimeMs).not.toBe(before.ctimeMs);

    expect(store.findRecording(key)?.body).toBe(
      JSON.stringify({ id: "recovered" }),
    );
    expect(store.unreadableCassettes()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/**
 * #254: an entry the store cannot read must not fail replay, and must be
 * surfaced so Settings can delete it. The signature keeps the entry's NAME
 * and leaves out only the size, mtime and ctime it cannot read, replacing them
 * with the literal `unreadable`; what the entry does not do is contribute
 * takes, so the readable cassettes replay regardless. Dropping the name
 * silently was half the bug.
 *
 * Boundaries, per the house rule and the issue's own list: zero entries, one
 * unreadable entry alone, one beside a real cassette, several unreadable, and
 * a symlink pointing at a directory rather than a file. The happy path (a
 * readable cassette summarised) lives in "recording" above.
 */
describe("unreadable entries in the cassette directory", () => {
  const CASSETTES = join(DATA_DIR, "cassettes");

  /** A real, readable cassette written straight to disk under a known key. */
  function writeRealCassette(name: string, key: string): void {
    const file = {
      version: 1,
      createdAt: "2026-09-18T09:00:00.000Z",
      environment: "sandbox",
      entries: [
        {
          key,
          method: "GET",
          path: key.slice(key.indexOf(" ") + 1),
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "real" }),
          encoding: "utf8",
          recordedAt: "2026-09-18T09:00:01.000Z",
        },
      ],
    };
    writeFileSync(join(CASSETTES, name), JSON.stringify(file));
  }

  /** A symlink whose target was never created: `statSync` throws ENOENT. */
  function danglingSymlink(name: string): void {
    symlinkSync(join(CASSETTES, `missing-${name}`), join(CASSETTES, name));
  }

  beforeEach(async () => {
    rmSync(CASSETTES, { recursive: true, force: true });
    mkdirSync(CASSETTES, { recursive: true });
    /**
     * A FRESH module instance per test, which is what makes these tests
     * order-independent (#254 review rounds 3 and 4).
     *
     * `index` is a module-level `let` holding the last signature. A NEIGHBOUR
     * that left a cached index whose signature EQUALS the one a test here
     * builds means `loadIndex` returns early and never calls
     * `reportUnreadable`, so the log spy is never touched and each test FAILS
     * on the call count it asserts. Both measured, each behind a neighbour
     * leaving that test's OWN signature:
     *   ENOENT test: `expected "warn" to be called 1 times, but got 0 times`
     *   EIO test:    `expected "error" to be called 1 times, but got 0 times`
     *
     * The order dependence is therefore that the pair PASSED ONLY BECAUSE no
     * colliding neighbour happened to run first. Reachable, not theoretical:
     * "one unreadable entry alone" seeds exactly the single link the ENOENT
     * test seeds, so those two have identical signatures. The EIO test
     * collides with a different neighbour, one leaving that name UNREADABLE,
     * since its own `statSync` spy makes the signature `name:unreadable`.
     * Resetting the module makes `index` null again, so every test here loads
     * for itself and neither can pass or fail by position.
     *
     * The first draft of this comment said the collision would make the tests
     * "pass with console.warn called zero times", which is the opposite of
     * the measurement above, and it is worth naming why rather than just
     * correcting it. Two different facts here both deserve the word "pass":
     * the SUITE-level one, that the pair passed in natural order because no
     * collision occurred, which IS the order dependence; and the
     * MECHANISM-level one, that when a collision does occur the assertion
     * fails. The suite-level word got written onto the mechanism-level
     * sentence. The rule that prevents it: a comment about a failure mode
     * must name WHICH assertion goes WHICH way, never merely that something
     * "passes".
     *
     * Same seam as "rewinds the cursors the OTHER module instance reads"
     * above; this describe is the last in the file, so rebinding the shared
     * `store` affects nothing after it.
     *
     * A static import cannot express this: the whole point is a NEW module
     * instance obtained AFTER `vi.resetModules()`, which is the documented
     * test exception for a dynamic import.
     */
    vi.resetModules();
    store = await import("@/lib/cassette-store");
  });

  afterEach(() => {
    rmSync(CASSETTES, { recursive: true, force: true });
  });

  it("boundary: zero entries lists nothing and finds nothing", async () => {
    expect(await store.listCassettes()).toEqual([]);
    expect(store.findRecording("GET /v1/anything")).toBe(null);
  });

  it("boundary: one unreadable entry alone is listed, and replay survives it", async () => {
    danglingSymlink("2026-09-18T10-00-00-000Z.json");
    // The bug was that this threw ENOENT rather than returning null.
    expect(store.findRecording("GET /v1/anything")).toBe(null);
    const listing = await store.listCassettes();
    expect(listing).toEqual([
      {
        status: "unreadable",
        name: "2026-09-18T10-00-00-000Z.json",
        reason: "it points at a file that is not there",
      },
    ]);
  });

  it("one unreadable entry beside a real cassette lists both and still replays the real one", async () => {
    const key = "GET /v2/checkout/orders/ORD-REAL";
    writeRealCassette("2026-09-18T09-00-00-000Z.json", key);
    danglingSymlink("2026-09-18T10-00-00-000Z.json");

    // The control: the readable cassette still resolves, so the unreadable
    // one did not stop the directory being read.
    expect(store.findRecording(key)?.body).toBe(JSON.stringify({ id: "real" }));

    const listing = await store.listCassettes();
    expect(listing.map((entry) => [entry.name, entry.status])).toEqual([
      ["2026-09-18T10-00-00-000Z.json", "unreadable"],
      ["2026-09-18T09-00-00-000Z.json", "readable"],
    ]);
    // The name reaches the proxy header helper, not only the list.
    expect(store.unreadableCassettes()).toEqual([
      "2026-09-18T10-00-00-000Z.json",
    ]);
  });

  it("boundary: several unreadable entries are all listed", async () => {
    danglingSymlink("2026-09-18T10-00-00-000Z.json");
    danglingSymlink("2026-09-18T10-00-00-001Z.json");
    danglingSymlink("2026-09-18T10-00-00-002Z.json");
    const listing = await store.listCassettes();
    expect(listing.map((entry) => entry.status)).toEqual([
      "unreadable",
      "unreadable",
      "unreadable",
    ]);
    expect(store.findRecording("GET /v1/anything")).toBe(null);
  });

  it("boundary: a symlink pointing at a directory is listed as unreadable, not read as a file", async () => {
    const target = join(DATA_DIR, "some-directory");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(CASSETTES, "2026-09-18T10-00-00-000Z.json"));
    const listing = await store.listCassettes();
    expect(listing).toEqual([
      {
        status: "unreadable",
        name: "2026-09-18T10-00-00-000Z.json",
        reason: "it is a directory, not a file",
      },
    ]);
    expect(store.findRecording("GET /v1/anything")).toBe(null);
  });

  it("deletes a dangling symlink through the store, and the list drops it", async () => {
    danglingSymlink("2026-09-18T10-00-00-000Z.json");
    expect(await store.deleteCassette("2026-09-18T10-00-00-000Z.json")).toBe(
      true,
    );
    // `existsSync` follows the link and is false for a dangling one whether or
    // not it was deleted, so it cannot tell removal from the fault. `readdirSync`
    // lists the link by name regardless of its target, so an empty directory is
    // the assertion that the entry itself is gone.
    expect(readdirSync(CASSETTES)).toEqual([]);
    expect(await store.listCassettes()).toEqual([]);
  });

  it("adds an unreadable link that appears beside an ALREADY LOADED index to the signature", async () => {
    // The scenario that separates a retained name from a dropped one. Load the
    // index off a real cassette first; nothing is unreadable yet.
    const key = "GET /v2/checkout/orders/ORD-REAL";
    writeRealCassette("2026-09-18T09-00-00-000Z.json", key);
    expect(store.findRecording(key)).not.toBe(null);
    expect(store.unreadableCassettes()).toEqual([]);

    // Now a dangling symlink appears beside that loaded index. Because the
    // name goes INTO the signature, the signature changes, the index reloads,
    // and the new entry is surfaced. A design that DROPPED the name would
    // leave the signature unchanged, so the stale index would never see the
    // link and `unreadableCassettes()` would stay empty: that is the exact
    // divergence this test pins.
    const linkName = "2026-09-18T10-00-00-000Z.json";
    danglingSymlink(linkName);
    // The readable cassette still replays (the index reloaded, it did not break).
    expect(store.findRecording(key)).not.toBe(null);
    expect(store.unreadableCassettes()).toEqual([linkName]);
  });

  /**
   * The log level the remediation added, tested on BOTH sides: a recognized
   * errno names a file the developer can delete, so it is `warn`; one this
   * module does not recognize is not that, so it is `error` for a human to
   * look at. Neither fails the request, which is what #254 is about.
   */
  it("logs a recognized errno (ENOENT) at warn, carrying the cause", () => {
    const linkName = "2026-09-18T10-00-00-000Z.json";
    danglingSymlink(linkName);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Forces the index load that reports.
      expect(store.findRecording("GET /v1/anything")).toBe(null);
      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      const call = at(warn.mock.calls, 0);
      expect(call[0]).toBe("%s");
      expect(String(call[1])).toContain(linkName);
      expect((call[2] as { code?: string } | undefined)?.code).toBe("ENOENT");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("boundary: logs an UNrecognized errno (EIO) at error, not warn", () => {
    // A real file, so readdirSync still lists a name; statSync is what fails,
    // with an errno outside KNOWN_UNREADABLE_CODES.
    writeRealCassette("2026-09-18T09-00-00-000Z.json", "GET /v1/eio");
    const boom = Object.assign(new Error("EIO: i/o error, stat"), {
      code: "EIO",
    });
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw boom;
    });
    syncBuiltinESMExports();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(store.findRecording("GET /v1/eio")).toBe(null);
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
      const call = at(error.mock.calls, 0);
      expect(call[0]).toBe("%s");
      expect(String(call[1])).toContain("2026-09-18T09-00-00-000Z.json");
      expect(call[2]).toBe(boom);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      statSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
