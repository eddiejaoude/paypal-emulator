import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CassetteStore from "@/lib/cassette-store";
import type * as CassetteActions from "@/app/actions/cassette";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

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
// Deferred on purpose (see tests/support/temp-data-dir): lib/state-store and
// lib/env-flags resolve the data directory at module load, so a static import
// would bind to the developer's real .studio before tempDataDir ran.

beforeAll(async () => {
  store = await import("@/lib/cassette-store");
  actions = await import("@/app/actions/cassette");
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

  it("supersedes an earlier take of the same call", async () => {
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
    const summary = at(await store.listCassettes(), 0);
    expect(summary.entries).toBe(1);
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
    // A session file is named for the millisecond it opened, and everything
    // above it here is in-memory fast: without moving the clock the second
    // session can be handed the first one's name and append to its file, so
    // "two cassettes" would depend on how long the preceding test took.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    await store.setCassetteMode("record");
    vi.useRealTimers();
    await record("/v1/b");

    const summaries = await store.listCassettes();
    expect(summaries).toHaveLength(2);
    expect(at(summaries, 0).name > at(summaries, 1).name).toBe(true);
    expect(at(summaries, 0).entries).toBe(1);
    expect(at(summaries, 0).environment).toBe("sandbox");
    expect(at(summaries, 0).bytes).toBeGreaterThan(0);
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
  it("refuses replay while Studio is not offline", async () => {
    const result = await actions.updateCassetteMode("replay");
    expect(result.success).toBe(false);
    expect(result.error).toMatch(
      /only\s+runs offline|Switch Studio to Offline/,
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
    // The other side of the gate: same action, same call, no credentials.
    delete process.env.PAYPAL_CLIENT_ID;
    delete process.env.PAYPAL_CLIENT_SECRET;
    process.env.PAYPAL_ENVIRONMENT = "offline";
    const result = await actions.updateCassetteMode("record");
    expect(result.success).toBe(false);
    expect(result.error).toContain("Switch Studio to Sandbox");
    // …and replay is the one that is now allowed.
    expect((await actions.updateCassetteMode("replay")).success).toBe(true);
  });
});
