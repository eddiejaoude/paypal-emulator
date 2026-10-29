import { join } from "node:path";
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
  eventBus,
  REFRESH_UI,
  PAYPAL_EMULATOR_TRANSFER,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import { setMcpEnabled } from "@/lib/mcp/enabled";
import { loopbackRequest } from "../support/loopback-request";
import { routeHandlers } from "../support/route-handlers";
import { tempDataDir } from "../support/temp-data-dir";

/**
 * Every route handler refuses a request that did not come from this machine,
 * unless it is named below with the reason it is reachable or gated another
 * way (#858, #944).
 *
 * proxy.ts answers a tunneled request with an empty 404 before any route
 * runs, and for the read-only routes under app/api/paypal-emulator, the emulator, the
 * recording proxy and the SDK shim that used to be the only gate: a matcher
 * added to the proxy, or a regression in it, would have published the search
 * index (payer emails, order and transaction ids), the activity feed and the
 * live stream at the tunnel URL, and let anyone spend PayPal Emulator's sandbox token
 * through the recording proxy. So each handler now runs the Host gate itself
 * (`forbiddenTunnel`, or `forbiddenLocalControl` where it also checks Origin),
 * the route-handler half of what tests/unit/server-action-local-gate.test.ts
 * holds for Server Actions.
 *
 * This file discovers the handlers at RUNTIME, from every route.ts under
 * app/api and the HTTP verbs each one exports, and calls each verb with a
 * tunneled Host and then with a Cloudflare edge header under a loopback Host.
 * A new route, or a new verb on an old one, that neither refuses nor appears
 * in NOT_HOST_GATED fails here by name.
 *
 * Unit-tested rather than driven over HTTP for the reason
 * local-control-gate.test.ts gives: proxy.ts refuses a non-loopback Host
 * before any route runs, so the route's own refusal is only reachable here.
 */

tempDataDir("route-handler-local-gate", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// Nothing in this file may leave the machine. The health route probes the
// emulator over HTTP (lib/paypal getHealthChecks), which offline means the
// default http://localhost:2999, the developer's own PayPal Emulator. A refused fetch
// is a failed probe, which the route still summarizes with a 200.
vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    throw new Error("route-handler-local-gate.test.ts makes no network calls");
  }),
);

const VERBS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;
type Verb = (typeof VERBS)[number];

/** The same reason for several verbs of one route, keyed as the cases are. */
function forVerbs(
  verbs: readonly Verb[],
  path: string,
  why: string,
): Record<string, string> {
  return Object.fromEntries(verbs.map((verb) => [`${verb} ${path}`, why]));
}

/**
 * Handlers that do not run the Host gate, each with the reason. Keep every
 * reason concrete: an entry here is a verb a request from off this machine
 * reaches whenever proxy.ts does not stand in front of it.
 */
const NOT_HOST_GATED: Readonly<Record<string, string>> = {
  "POST /api/webhooks/paypal":
    "the one request the tunnel exists to carry (TUNNEL_ALLOWED_PATH in " +
    "proxy.ts); the route refuses a tunnel delivery with no registered " +
    "webhook itself",
  ...forVerbs(
    ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"],
    "/api/mcp",
    "answers a bare 404 while MCP is off, and a 405 or 204 carrying only an " +
      "Allow header while it is on; it reads nothing but that flag",
  ),
};

/**
 * Context for the gated handlers that read a dynamic segment before their
 * gate. The catalog endpoint answers an unknown action with a 404 first, so
 * its cases name an action it serves.
 */
const PARAMS: Readonly<Record<string, Record<string, string>>> = {
  "GET /api/catalog/[action]": { action: "status" },
  "POST /api/catalog/[action]": { action: "plan" },
};

type HandlerContext = { params: Promise<Record<string, string>> };
type RouteHandler = (
  req: Request,
  ctx: HandlerContext,
) => Response | Promise<Response>;

/** A route module's verb export is a function Next calls with (req, ctx). */
function isRouteHandler(value: unknown): value is RouteHandler {
  return typeof value === "function";
}

interface Exported {
  /** `GET /api/paypal-emulator/search`: what NOT_HOST_GATED and PARAMS key on. */
  key: string;
  path: string;
  verb: Verb;
  handler: RouteHandler;
}

// Dynamic because the routes are discovered, not written here: a route added
// tomorrow is covered without anyone editing this file.
const exported: Exported[] = (
  await Promise.all(
    [...routeHandlers()].map(async ([path, file]) => {
      const exports: Record<string, unknown> = await import(
        join(process.cwd(), file)
      );
      return VERBS.flatMap((verb) => {
        const handler = exports[verb];
        return isRouteHandler(handler)
          ? [{ key: `${verb} ${path}`, path, verb, handler }]
          : [];
      });
    }),
  )
).flat();

const gated = exported.filter(({ key }) => !(key in NOT_HOST_GATED));

async function call(
  { key, handler }: Exported,
  req: Request,
): Promise<Response> {
  return handler(req, { params: Promise.resolve(PARAMS[key] ?? {}) });
}

function offMachineRequest(
  { path, verb }: Exported,
  headers: Record<string, string>,
): Request {
  return new Request(`http://127.0.0.1:2999${path}`, { method: verb, headers });
}

/**
 * The status and refusal name a response carries. A handler that did NOT
 * refuse may have answered with a live stream, which is cancelled here so a
 * failing case cannot leave a bus listener or a heartbeat behind.
 */
async function outcome(
  res: Response,
): Promise<{ status: number; name: unknown }> {
  if (res.status !== 403) {
    await res.body?.cancel();
    return { status: res.status, name: null };
  }
  const body = (await res.json()) as { name?: unknown };
  return { status: res.status, name: body.name };
}

const REFUSED = { status: 403, name: "PAYPAL_EMULATOR_FORBIDDEN_HOST" };

/** A Quick Tunnel host name, as cloudflared forwards it. */
const TUNNELED = { host: "friendly-turtle-runs.trycloudflare.com" };

/** The #524 case: a loopback Host that arrived through Cloudflare's edge. */
const EDGE_HEADER = {
  host: "localhost:2999",
  "cf-ray": "8f2c1a3b4d5e6f70-LHR",
};

/** The handlers #858 named, which must never move to NOT_HOST_GATED. */
const ISSUE_858_HANDLERS = [
  "GET /api/paypal-emulator/search",
  "GET /api/paypal-emulator/activity",
  "POST /api/paypal-emulator/activity/seen",
  "POST /api/paypal-emulator/requests/seen",
  "GET /api/paypal-emulator/health",
  "GET /api/paypal-emulator/stream",
  "GET /api/paypal-emulator/sync-status",
  "GET /api/paypal-emulator/workflows",
  "GET /api/health/forward-target",
];

interface LoopbackCase {
  /** The concrete URL path the request is addressed to. */
  url: string;
  params?: Record<string, string>;
  /** What the handler answers past the gate, and why that is the answer. */
  status: number;
  why: string;
}

const EMULATOR_UNAUTHENTICATED: LoopbackCase = {
  url: "/api/mock/v2/checkout/orders",
  status: 401,
  why: "the emulator's own auth gate: no bearer token",
};

const PROXY_TARGET_UNREACHABLE: LoopbackCase = {
  url: "/api/paypal/v2/checkout/orders",
  status: 502,
  why: "forwarded to the emulator, which this file's fetch stub refuses",
};

/**
 * The handlers #944 put on the gate, every verb each one exports, which must
 * never move to NOT_HOST_GATED: the emulator, the recording proxy (which
 * spends PayPal Emulator's sandbox token) and the v6 SDK shim. Each with one loopback
 * request whose status only the handler past its gate can give, so a gate
 * that refused a loopback request fails here. The per-route tests
 * (emulator-*, proxy-route, sdk-shim-routes) hold the full answers.
 */
const ISSUE_944_LOOPBACK: Readonly<Record<string, LoopbackCase>> = {
  "GET /api/mock/[...path]": EMULATOR_UNAUTHENTICATED,
  "POST /api/mock/[...path]": EMULATOR_UNAUTHENTICATED,
  "PUT /api/mock/[...path]": EMULATOR_UNAUTHENTICATED,
  "PATCH /api/mock/[...path]": EMULATOR_UNAUTHENTICATED,
  "DELETE /api/mock/[...path]": EMULATOR_UNAUTHENTICATED,
  "OPTIONS /api/mock/[...path]": {
    url: "/api/mock/v2/checkout/orders",
    status: 204,
    why: "the emulator's bare, CORS-free preflight answer",
  },
  "GET /api/paypal/[...path]": PROXY_TARGET_UNREACHABLE,
  "POST /api/paypal/[...path]": PROXY_TARGET_UNREACHABLE,
  "PUT /api/paypal/[...path]": PROXY_TARGET_UNREACHABLE,
  "PATCH /api/paypal/[...path]": PROXY_TARGET_UNREACHABLE,
  "DELETE /api/paypal/[...path]": PROXY_TARGET_UNREACHABLE,
  "GET /api/sdk-shim/v6/[revision]/approval": {
    url: "/api/sdk-shim/v6/1/approval",
    params: { revision: "1" },
    status: 400,
    why: "PAYPAL_EMULATOR_MISSING_TOKEN: the request names no token",
  },
  "OPTIONS /api/sdk-shim/v6/[revision]/approval": {
    url: "/api/sdk-shim/v6/1/approval",
    params: { revision: "1" },
    status: 204,
    why: "the approval endpoint's preflight answer",
  },
  "GET /api/sdk-shim/v6/[revision]/core": {
    url: "/api/sdk-shim/v6/1/core",
    params: { revision: "1" },
    status: 200,
    why: "the shim script, served while PayPal Emulator is offline",
  },
};

const ISSUE_944_HANDLERS = Object.keys(ISSUE_944_LOOPBACK);

function handlerFor(key: string): Exported {
  const found = exported.find((entry) => entry.key === key);
  if (!found) throw new Error(`No route handler exports ${key}`);
  return found;
}

/** Listener totals across every event the stream route subscribes to. */
function streamListeners(): number {
  return (
    eventBus.listenerCount(WEBHOOK_RECEIVED) +
    eventBus.listenerCount(REFRESH_UI) +
    eventBus.listenerCount(PAYPAL_EMULATOR_TRANSFER)
  );
}

beforeAll(async () => {
  // MCP answers a bare 404 while it is off, before its gate runs, so with it
  // off the POST cases would fail on the 404 instead of testing the gate.
  await setMcpEnabled(true);
});

describe("the route handler enumeration", () => {
  it("finds the handlers to check", () => {
    // An enumeration that stopped finding routes or verbs would make every
    // case below vacuous, so a plain, a nested and a dynamic route are pinned.
    const keys = gated.map(({ key }) => key);
    expect(keys).toContain("GET /api/paypal-emulator/search");
    expect(keys).toContain("POST /api/paypal-emulator/activity/seen");
    expect(keys).toContain("GET /api/catalog/[action]");
    expect(gated.length).toBeGreaterThanOrEqual(12);
  });

  it.each([
    ["#858", ISSUE_858_HANDLERS],
    ["#944", ISSUE_944_HANDLERS],
  ])("gates every handler %s named", (_issue, handlers) => {
    expect(handlers.filter((key) => key in NOT_HOST_GATED)).toEqual([]);
    expect(
      handlers.filter((key) => !exported.some((entry) => entry.key === key)),
    ).toEqual([]);
  });

  it("names every verb of the routes #944 gated", () => {
    const routes = new Set(
      ISSUE_944_HANDLERS.map((key) => key.slice(key.indexOf(" ") + 1)),
    );
    expect(
      exported
        .filter(({ path }) => routes.has(path))
        .map(({ key }) => key)
        .sort(),
    ).toEqual([...ISSUE_944_HANDLERS].sort());
  });

  it("has no allowlist entry naming a verb no route exports", () => {
    const keys = new Set(exported.map(({ key }) => key));
    expect(Object.keys(NOT_HOST_GATED).filter((key) => !keys.has(key))).toEqual(
      [],
    );
  });
});

describe.each(gated)("$key", (entry) => {
  it("refuses a tunneled Host", async () => {
    const res = await call(entry, offMachineRequest(entry, TUNNELED));
    expect(await outcome(res)).toEqual(REFUSED);
  });

  it("refuses a Cloudflare edge header under a loopback Host", async () => {
    const res = await call(entry, offMachineRequest(entry, EDGE_HEADER));
    expect(await outcome(res)).toEqual(REFUSED);
  });
});

describe("GET /api/paypal-emulator/stream", () => {
  it("refuses before it registers a bus listener", async () => {
    const before = streamListeners();
    const stream = handlerFor("GET /api/paypal-emulator/stream");

    const res = await call(stream, offMachineRequest(stream, TUNNELED));

    expect(streamListeners()).toBe(before);
    expect(await outcome(res)).toEqual(REFUSED);
  });
});

describe.each(ISSUE_858_HANDLERS)("%s from this machine", (key) => {
  it("answers as before", async () => {
    const entry = handlerFor(key);
    const res = await call(entry, loopbackRequest(entry.path, entry.verb));
    const status = res.status;
    await res.body?.cancel();
    expect(status).toBe(200);
  });
});

describe.each(Object.entries(ISSUE_944_LOOPBACK))(
  "%s from this machine",
  (key, { url, params, status, why }) => {
    it(`answers ${status}: ${why}`, async () => {
      const { handler, verb } = handlerFor(key);
      const res = await handler(loopbackRequest(url, verb), {
        params: Promise.resolve(params ?? {}),
      });
      expect(await outcome(res)).toEqual({ status, name: null });
    });
  },
);

/**
 * PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186): a listed Host reaches every handler
 * exactly as a loopback one does, a Cloudflare edge header under it is still
 * refused, and the control surfaces still refuse its Origin, because only
 * the Host check widens.
 */
describe("a Host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS", () => {
  const TRUSTED = "10.0.2.2:2999";

  /** `loopbackRequest`, addressed to the trusted Host instead. */
  function trustedRequest(
    path: string,
    method = "GET",
    init: Omit<RequestInit, "method"> = {},
  ): Request {
    const headers = new Headers(init.headers);
    headers.set("host", TRUSTED);
    return new Request(`http://${TRUSTED}${path}`, {
      ...init,
      method,
      headers,
    });
  }

  beforeEach(() => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2,paypal-emulator");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(ISSUE_858_HANDLERS)(
    "%s answers as from this machine",
    async (key) => {
      const entry = handlerFor(key);
      const res = await call(entry, trustedRequest(entry.path, entry.verb));
      expect(await outcome(res)).toEqual({ status: 200, name: null });
    },
  );

  it.each(Object.entries(ISSUE_944_LOOPBACK))(
    "%s answers as from this machine",
    async (key, { url, params, status }) => {
      const { handler, verb } = handlerFor(key);
      const res = await handler(trustedRequest(url, verb), {
        params: Promise.resolve(params ?? {}),
      });
      expect(await outcome(res)).toEqual({ status, name: null });
    },
  );

  it("creates an order on the emulator: token, then POST /v2/checkout/orders answers 201", async () => {
    const emulator = handlerFor("POST /api/mock/[...path]");
    const minted = await call(
      emulator,
      trustedRequest("/api/mock/v1/oauth2/token", "POST", {
        headers: {
          authorization: `Basic ${Buffer.from("paypal-emulator-mock:paypal-emulator-mock").toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      }),
    );
    expect(minted.status).toBe(200);
    const { access_token } = (await minted.json()) as { access_token: string };

    const created = await call(
      emulator,
      trustedRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "13.00" } },
          ],
        }),
      }),
    );
    expect(created.status).toBe(201);
  });

  it("answers MCP while it is enabled", async () => {
    const mcp = handlerFor("POST /api/mcp");
    const res = await call(
      mcp,
      trustedRequest("/api/mcp", "POST", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", id: 1 });
  });

  describe.each(gated)("$key", (entry) => {
    it("still refuses a Cloudflare edge header under the trusted Host", async () => {
      const res = await call(
        entry,
        offMachineRequest(entry, { host: TRUSTED, "cf-ray": "8f2c1a3b-LHR" }),
      );
      expect(await outcome(res)).toEqual(REFUSED);
    });
  });

  it.each([
    "POST /api/mock/[...path]",
    "POST /api/paypal/[...path]",
    "POST /api/mcp",
    "POST /api/paypal-emulator/activity/seen",
  ])("%s still refuses the trusted Host's own Origin", async (key) => {
    const entry = handlerFor(key);
    const res = await call(
      entry,
      offMachineRequest(entry, {
        host: TRUSTED,
        origin: `http://${TRUSTED}`,
      }),
    );
    expect(await outcome(res)).toEqual({
      status: 403,
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    });
  });
});
