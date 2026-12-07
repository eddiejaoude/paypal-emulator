import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Mock } from "vitest";
import type * as DbModule from "@/lib/db";
import type * as EnvModule from "@/lib/env";
import type * as CassetteStore from "@/lib/cassette-store";
import type * as ProxyRoute from "@/app/api/paypal/[...path]/route";
import {
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";
import { loopbackRequest } from "../support/loopback-request";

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

const DATA_DIR = tempDataDir("cassette-proxy", {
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
/** Position of `response_headers` in the same INSERT (#1220). */
const RESPONSE_HEADERS_ARG = 15;
/** Position of `credential_kind` in the same INSERT. */
const CREDENTIAL_KIND_ARG = 16;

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
  return loopbackRequest(
    `/api/paypal/${path}`,
    body === undefined ? "GET" : "POST",
    {
      headers: {
        authorization: "Bearer unit-test-token",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    },
  );
}

/** The target of the last recorded api_logs row. */
function lastLoggedTarget(): string {
  const inserts = hoisted.executed.filter((s) =>
    s.sql.includes("INSERT OR REPLACE INTO api_logs"),
  );
  return String(at(inserts, inserts.length - 1).args[TARGET_ARG]);
}

/** The answer headers the last recorded api_logs row stored. */
function lastLoggedResponseHeaders(): Record<string, string> {
  const inserts = hoisted.executed.filter((s) =>
    s.sql.includes("INSERT OR REPLACE INTO api_logs"),
  );
  return JSON.parse(
    String(at(inserts, inserts.length - 1).args[RESPONSE_HEADERS_ARG]),
  ) as Record<string, string>;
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
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("recorded");
    // Recorded as a sandbox call — the cassette chip belongs to replays only.
    expect(lastLoggedTarget()).toBe("sandbox");
    // The row carries the cassette write's final outcome, which is only
    // known once the write is done (#1220).
    expect(lastLoggedResponseHeaders()["x-paypal-emulator-cassette"]).toBe(
      "recorded",
    );

    const summary = at(await store.listCassettes(), 0);
    if (summary.status !== "readable")
      throw new Error("expected a readable cassette");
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
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe(null);
    const summary = at(await store.listCassettes(), 0);
    if (summary.status !== "readable")
      throw new Error("expected a readable cassette");
    expect(summary.entries).toBe(1);
  });

  it("reports a malformed session instead of calling it too large", async () => {
    hoisted.offline = false;
    await store.setCassetteMode("off");
    const { session } = await store.setCassetteMode("record");
    if (!session) throw new Error("Expected an open recording session.");
    const path = join(DATA_DIR, "cassettes", session);
    mkdirSync(join(DATA_DIR, "cassettes"), { recursive: true });
    writeFileSync(path, '{"version":1,"entries":[');
    fetchMock.mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-1"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-paypal-emulator-cassette")).toBe(
        "error-malformed",
      );
      expect(warn).toHaveBeenCalledWith(
        "%s",
        `[paypal-emulator] PayPal Emulator could not append to malformed cassette ${path}.`,
        expect.any(SyntaxError),
      );
    } finally {
      warn.mockRestore();
      await store.deleteCassette(session);
    }
  });

  it.each([
    {
      label: "unreadable session",
      action: "read",
      code: "ELOOP",
      arrange: (path: string, session: string) => {
        symlinkSync(session, path);
        return () => undefined;
      },
    },
    {
      label: "interrupted session write",
      action: "write",
      code: "EIO",
      arrange: (path: string, _session: string) => {
        writeFileSync(
          path,
          JSON.stringify({
            version: 1,
            createdAt: "2026-09-21T14:23:45.123Z",
            environment: "sandbox",
            entries: [],
          }),
        );
        const failure = Object.assign(new Error("EIO: i/o error, rename"), {
          code: "EIO",
        });
        const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
          throw failure;
        });
        syncBuiltinESMExports();
        return () => {
          rename.mockRestore();
          syncBuiltinESMExports();
        };
      },
    },
  ])(
    "reports an $label as a recording error with its $code cause",
    async ({ action, arrange, code }) => {
      hoisted.offline = false;
      await store.setCassetteMode("off");
      const { session } = await store.setCassetteMode("record");
      if (!session) throw new Error("Expected an open recording session.");
      const path = join(DATA_DIR, "cassettes", session);
      mkdirSync(join(DATA_DIR, "cassettes"), { recursive: true });
      const restoreFailure = arrange(path, session);
      fetchMock.mockResolvedValue(
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const report = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-2"));
        expect(res.status).toBe(200);
        expect(res.headers.get("x-paypal-emulator-cassette")).toBe(
          "error-recording",
        );
        expect(report).toHaveBeenCalledWith(
          "%s",
          `[paypal-emulator] PayPal Emulator could not ${action} cassette ${path}.`,
          expect.objectContaining({ code }),
        );
      } finally {
        report.mockRestore();
        restoreFailure();
        await store.deleteCassette(session);
      }
    },
  );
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
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("replay");
    // What the Requests page reads to draw the `cassette` chip.
    expect(lastLoggedTarget()).toBe("cassette");
    expect(lastLoggedResponseHeaders()).toEqual({
      "content-type": "application/json",
      "x-paypal-emulator-cassette": "replay",
    });
  });

  it("matches a body that differs only in key order", async () => {
    const reordered = JSON.stringify({
      purchase_units: [{ amount: { value: "10.00", currency_code: "USD" } }],
      intent: "CAPTURE",
    });
    const res = await route.POST(proxyRequest("v2/checkout/orders", reordered));
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("replay");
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
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe(null);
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

/**
 * Links on the proxy's base (#1133): a cassette is PayPal's answer as PayPal
 * sent it, and the caller gets the links on the proxy whether the answer came
 * from PayPal or off the cassette.
 */
describe("links in a recorded answer", () => {
  const SANDBOX_ORDER = (id: string) =>
    JSON.stringify({
      id,
      status: "CREATED",
      links: [
        {
          href: `https://api.sandbox.paypal.com/v2/checkout/orders/${id}`,
          rel: "self",
          method: "GET",
        },
        {
          href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}`,
          rel: "approve",
          method: "GET",
        },
      ],
    });

  it("keeps PayPal's links in the cassette and answers them on the proxy, recorded and replayed", async () => {
    // Deferred like the route above, so the data dir is in place first.
    const { getProxyBaseUrl } = await import("@/lib/env");
    const proxied = `${getProxyBaseUrl()}/v2/checkout/orders/ORD-LINKS-1`;
    const path = "v2/checkout/orders/ORD-LINKS-1";
    hoisted.offline = false;
    await store.setCassetteMode("off");
    const { session } = await store.setCassetteMode("record");
    if (!session) throw new Error("Expected an open recording session.");
    try {
      fetchMock.mockResolvedValue(
        new Response(SANDBOX_ORDER("ORD-LINKS-1"), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const recorded = (await (await route.GET(proxyRequest(path))).json()) as {
        links: { href: string; rel: string }[];
      };
      expect(recorded.links.map((link) => link.href)).toEqual([
        proxied,
        "https://www.sandbox.paypal.com/checkoutnow?token=ORD-LINKS-1",
      ]);
      const cassette = JSON.parse(
        fs.readFileSync(join(DATA_DIR, "cassettes", session), "utf8"),
      ) as { entries: { path: string; body: string }[] };
      const entry = cassette.entries.find(
        (candidate) => candidate.path === `/${path}`,
      );
      expect(entry?.body).toBe(SANDBOX_ORDER("ORD-LINKS-1"));

      hoisted.offline = true;
      await store.setCassetteMode("replay");
      await store.setStrictReplay(false);
      fetchMock.mockClear();
      const replay = await route.GET(proxyRequest(path));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(replay.headers.get("x-paypal-emulator-cassette")).toBe("replay");
      expect(await replay.text()).toBe(
        SANDBOX_ORDER("ORD-LINKS-1").replace(
          "https://api.sandbox.paypal.com/v2/checkout/orders/ORD-LINKS-1",
          proxied,
        ),
      );
    } finally {
      await store.deleteCassette(session);
    }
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
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("miss");
    const body = (await res.json()) as {
      name: string;
      details: Array<{ issue: string; field: string; value: string }>;
    };
    expect(body.name).toBe("PAYPAL_EMULATOR_CASSETTE_MISS");
    expect(body.details).toEqual([
      {
        issue: "CASSETTE_MISS",
        field: "key",
        value: "GET /v2/checkout/orders/ORD-NOPE",
      },
    ]);
    // The refusal is recorded too — a CI failure has to be inspectable.
    expect(lastLoggedTarget()).toBe("cassette");
    expect(lastLoggedResponseHeaders()).toEqual({
      "content-type": "application/json",
      "x-paypal-emulator-cassette": "miss",
    });
  });

  it("stamps no credential kind on a token exchange it refused (#1192)", async () => {
    // A cassette row is a recording, not the target the exchange was meant
    // for, so it can never raise the credentials hint.
    const res = await route.POST(
      loopbackRequest("/api/paypal/v1/oauth2/token", "POST", {
        headers: {
          authorization: `Basic ${Buffer.from(`AZ${"q".repeat(78)}:s3cret`).toString("base64")}`,
        },
        body: "grant_type=client_credentials",
      }),
    );
    expect(res.status).toBe(599);
    const inserts = hoisted.executed.filter((s) =>
      s.sql.includes("INSERT OR REPLACE INTO api_logs"),
    );
    const row = at(inserts, inserts.length - 1);
    expect(row.args[TARGET_ARG]).toBe("cassette");
    expect(row.args[CREDENTIAL_KIND_ARG]).toBeNull();
  });

  it("still serves what WAS recorded", async () => {
    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("replay");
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
      seen.push(
        `${res.headers.get("x-paypal-emulator-cassette")} ${await res.text()}`,
      );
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

/**
 * #254 (seeded fault, with the control the issue demands): a dangling symlink
 * in the cassette directory used to throw ENOENT out of the index build, so
 * `directorySignature` had no catch and EVERY replay-mode request answered
 * 500. Reproduced here against the real route: the fault is a symlink whose
 * target was never created, dropped beside a genuinely recorded cassette.
 *
 * The control is the second assertion, not a second test: a real cassette in
 * the same directory must still replay its recorded body, so "no 500"
 * (measured on STATUS, per the issue) is distinguishable from "replay stopped
 * reading the directory". Both are asserted after the same seeded fault.
 */
describe("a dangling symlink in the cassette directory", () => {
  const CASSETTES = join(DATA_DIR, "cassettes");
  const LINK = join(CASSETTES, "dangling.json");

  beforeEach(async () => {
    hoisted.offline = false;
    await store.setCassetteMode("off");
    await store.setCassetteMode("record");
    await store.setStrictReplay(false);
    // A genuinely recorded exchange: the answer the control must still get.
    fetchMock.mockResolvedValue(
      new Response(RECORDED_ANSWER, {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await route.POST(proxyRequest("v2/checkout/orders", ORDER_BODY));
    // Forget the recording call: the test measures the REPLAY request alone.
    fetchMock.mockClear();

    hoisted.offline = true;
    await store.setCassetteMode("replay");
    // The seeded fault: a symlink into a file that does not exist, which is
    // exactly what `statSync` throws ENOENT on.
    mkdirSync(CASSETTES, { recursive: true });
    // `rmSync` with force clears the link whether it is present, absent, or
    // dangling; `existsSync` follows the link and is false for a dangling one,
    // so a guard built on it would never fire (#254 review).
    rmSync(LINK, { force: true });
    symlinkSync(join(CASSETTES, "no-such-target.json"), LINK);
  });

  afterEach(async () => {
    // Delete every seeded entry THROUGH THE STORE, including LINK.
    // `deleteCassette` is what drops the cached index (it sets `index = null`),
    // so a later describe rebuilds against the clean directory.
    // `setCassetteMode("off")` does NOT do that: it clears the CURSORS only
    // (lib/cassette-store.ts, setCassetteMode), so crediting it with the
    // invalidation was wrong (#254 review round 3). `deleteCassette` removes a
    // dangling link, since it is an `rmSync` with force on the entry itself.
    for (const name of readdirSync(CASSETTES)) {
      if (name === "dangling.json" || name.startsWith("2026-01-01T")) {
        await store.deleteCassette(name);
      }
    }
    // Belt and braces if a name ever stops matching the two shapes above.
    rmSync(LINK, { force: true });
  });

  it("answers 200 and still replays the recorded body, and names the bad entry", async () => {
    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    // The fix: no 500. Asserted on the status, not the message.
    expect(res.status).toBe(201);
    expect(fetchMock).not.toHaveBeenCalled();
    // The control: the real cassette in the same directory still replayed.
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("replay");
    expect(await res.text()).toBe(RECORDED_ANSWER);
    // The unreadable entry is named rather than silently dropped.
    expect(res.headers.get("x-paypal-emulator-cassette-unreadable")).toBe(
      "dangling.json",
    );
  });

  it("names the bad entry on a strict miss that answers 599", async () => {
    await store.setStrictReplay(true);
    const res = await route.GET(proxyRequest("v2/checkout/orders/ORD-NOPE"));
    expect(res.status).toBe(599);
    expect(res.headers.get("x-paypal-emulator-cassette")).toBe("miss");
    expect(res.headers.get("x-paypal-emulator-cassette-unreadable")).toBe(
      "dangling.json",
    );
  });

  it("names several unreadable entries in the header, in directory order", async () => {
    // The single-entry tests above prove the header exists; this pins its
    // VALUE and ORDER when more than one entry is unreadable, which is the
    // shape a real broken directory takes (#254 review). `cassetteNames`
    // sorts, so the header follows that order.
    // Valid cassette names (isCassetteFileName rejects a second dot), sorting
    // before dangling.json, so the expected order is unambiguous.
    for (const name of [
      "2026-01-01T00-00-00-001Z.json",
      "2026-01-01T00-00-00-002Z.json",
    ]) {
      rmSync(join(CASSETTES, name), { force: true });
      symlinkSync(join(CASSETTES, `no-such-${name}`), join(CASSETTES, name));
    }
    const res = await route.POST(
      proxyRequest("v2/checkout/orders", ORDER_BODY),
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-paypal-emulator-cassette-unreadable")).toBe(
      "2026-01-01T00-00-00-001Z.json, " +
        "2026-01-01T00-00-00-002Z.json, dangling.json",
    );
  });
});
