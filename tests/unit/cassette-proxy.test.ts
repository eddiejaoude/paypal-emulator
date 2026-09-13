import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as DbModule from "@/lib/db";
import type * as EnvModule from "@/lib/env";
import type * as CassetteStore from "@/lib/cassette-store";
import type * as ProxyRoute from "@/app/api/paypal/[...path]/route";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

/**
 * Record and replay through the proxy route itself (#44), which is the only
 * place the three outcomes meet: a hit answers off the cassette, a miss falls
 * through to the target, and a miss under strict replay is refused.
 *
 * Driven against the real route with a stubbed target and database so the two
 * things e2e cannot see are provable here: that a replay makes NO network call
 * at all, and that the api_logs row it writes carries target "cassette" (which
 * is what puts the chip on the Requests page).
 */

tempDataDir("cassette-proxy", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const hoisted = vi.hoisted(() => ({
  /** Whether the mocked lib/env reports offline — record needs it false. */
  offline: true,
  /** Statements addApiLog handed the (fake) database. */
  executed: [] as { sql: string; args: unknown[] }[],
}));

type FakeStatement = string | { sql: string; args: unknown[] };

vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  getDb: async () => ({
    execute: async (statement: FakeStatement) => {
      if (typeof statement !== "string") hoisted.executed.push(statement);
      return { rows: [] };
    },
    // One recorded request is ONE write batch: the row plus a link per
    // resource id its path or answer named (lib/api-log-store.ts).
    batch: async (statements: FakeStatement[]) => {
      for (const statement of statements) {
        if (typeof statement !== "string") hoisted.executed.push(statement);
      }
      return [];
    },
  }),
}));

vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  isOffline: async () => hoisted.offline,
  getApiBase: async () => "https://api-m.sandbox.paypal.com",
}));

/** Position of `target` in the api_logs INSERT (lib/api-log-store). */
const TARGET_ARG = 5;

const ORDER_BODY = JSON.stringify({
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }],
});

const RECORDED_ANSWER = JSON.stringify({ id: "ORD-REAL-1", status: "CREATED" });

// Deferred so the data dir above is in place before the route first reads it.
// Belt and braces since #285: lib/state-store, which the route imports
// transitively, resolves its file path per use.
let route: typeof ProxyRoute;
let store: typeof CassetteStore;
let fetchMock: Mock;

function proxyRequest(path: string, body?: string): Request {
  return new Request(`http://localhost:2999/api/paypal/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: "Bearer unit-test-token",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

/** The target of the last recorded api_logs row. */
function lastLoggedTarget(): string {
  const inserts = hoisted.executed.filter((s) =>
    s.sql.includes("INSERT OR REPLACE INTO api_logs"),
  );
  return String(at(inserts, inserts.length - 1).args[TARGET_ARG]);
}

beforeAll(async () => {
  route = await import("@/app/api/paypal/[...path]/route");
  store = await import("@/lib/cassette-store");
});

beforeEach(() => {
  hoisted.executed.length = 0;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

describe("recording", () => {
  it("writes the target's answer to the open cassette", async () => {
    hoisted.offline = false;
    await store.setCassetteMode("record");
    fetchMock.mockResolvedValue(
      new Response(RECORDED_ANSWER, {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );

    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-studio-cassette")).toBe("recorded");
    // Recorded as a sandbox call — the cassette chip belongs to replays only.
    expect(lastLoggedTarget()).toBe("sandbox");

    const summary = at(await store.listCassettes(), 0);
    expect(summary.entries).toBe(1);
  });

  it("records nothing against the emulator", async () => {
    // Offline with record still set: there is nothing worth recording off the
    // emulator, and the UI cannot even reach this state — but a config edited
    // by hand can, so the route enforces it too.
    hoisted.offline = true;
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: "ORD-EMU-1" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await route.POST(
      proxyRequest("v2/checkout/orders/other", ORDER_BODY),
    );
    expect(res.headers.get("x-studio-cassette")).toBe(null);
    const summary = at(await store.listCassettes(), 0);
    expect(summary.entries).toBe(1);
  });
});

describe("replaying", () => {
  beforeEach(async () => {
    hoisted.offline = true;
    await store.setCassetteMode("replay");
    await store.setStrictReplay(false);
  });

  it("answers a match from the cassette without calling the target", async () => {
    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(201);
    expect(await res.text()).toBe(RECORDED_ANSWER);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("x-studio-cassette")).toBe("replay");
    // What the Requests page reads to draw the `cassette` chip.
    expect(lastLoggedTarget()).toBe("cassette");
  });

  it("matches a body that differs only in key order", async () => {
    const reordered = JSON.stringify({
      purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
      intent: "CAPTURE",
    });
    const res = await route.POST(proxyRequest("v2/checkout/orders", reordered));
    expect(res.headers.get("x-studio-cassette")).toBe("replay");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("misses when the body names a different amount", async () => {
    // Amounts are decisions, not noise: a $10 order must never replay as the
    // answer recorded for a $99 one.
    fetchMock.mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await route.POST(
      proxyRequest(
        "v2/checkout/orders",
        JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "99.00" } },
          ],
        }),
      ),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(res.headers.get("x-studio-cassette")).toBe(null);
  });

  it("falls through to the emulator on a miss", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-NOPE"));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(res.status).toBe(404);
    expect(lastLoggedTarget()).toBe("emulator");
  });
});

describe("strict replay", () => {
  beforeEach(async () => {
    hoisted.offline = true;
    await store.setCassetteMode("replay");
    await store.setStrictReplay(true);
  });

  it("refuses an unrecorded request in the documented shape", async () => {
    const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-NOPE"));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBe(599);
    expect(res.headers.get("x-studio-cassette")).toBe("miss");
    const body = (await res.json()) as {
      name: string;
      details: Array<{ issue: string; field: string; value: string }>;
    };
    expect(body.name).toBe("STUDIO_CASSETTE_MISS");
    expect(body.details).toEqual([
      {
        issue: "CASSETTE_MISS",
        field: "key",
        value: "GET /v2/checkout/orders/ORD-NOPE",
      },
    ]);
    // The refusal is recorded too — a CI failure has to be inspectable.
    expect(lastLoggedTarget()).toBe("cassette");
  });

  it("still serves what WAS recorded", async () => {
    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-studio-cassette")).toBe("replay");
  });

  it("does not apply while the cassette is off", async () => {
    await store.setCassetteMode("off");
    fetchMock.mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-NOPE"));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

/**
 * Ordered replay through the route (#283 item 3): a polled call answers from
 * its takes in the order the session recorded them, and keeps answering with
 * the last one after the resource settled. Proved here rather than only in the
 * store because the route is where a developer's client meets it, and because
 * the replay must still make no network call.
 */
describe("ordered replay", () => {
  const POLLED = "v2/payments/captures/CAP-POLLED";

  async function statuses(count: number): Promise<string[]> {
    const seen: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const res = await route.GET(proxyRequest(POLLED));
      seen.push(`${res.headers.get("x-studio-cassette")} ${await res.text()}`);
    }
    return seen;
  }

  it("serves the takes in order, then repeats the settled answer", async () => {
    hoisted.offline = false;
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
    await store.setStrictReplay(false);
    for (const status of ["PENDING", "COMPLETED"]) {
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({ status }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      expect((await route.GET(proxyRequest(POLLED))).status).toBe(200);
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    hoisted.offline = true;
    await store.setCassetteMode("replay");
    expect(await statuses(3)).toEqual([
      'replay {"status":"PENDING"}',
      'replay {"status":"COMPLETED"}',
      'replay {"status":"COMPLETED"}',
    ]);
    // Still nothing but the two recording calls: a replay never reaches the
    // target, however many takes it walks.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastLoggedTarget()).toBe("cassette");
  });
});
