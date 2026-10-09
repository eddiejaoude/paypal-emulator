import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  eventBus,
  REFRESH_UI,
  STUDIO_TRANSFER,
  WEBHOOK_RECEIVED,
} from "@/lib/event-bus";
import { setMcpEnabled } from "@/lib/mcp/enabled";
import { loopbackRequest } from "../support/loopback-request";
import { routeHandlers } from "../support/route-handlers";
import { tempDataDir } from "../support/temp-data-dir";

/**
 * Every route handler refuses a request that did not come from this machine,
 * unless it is named below with the reason it is reachable or gated another
 * way (#858).
 *
 * proxy.ts answers a tunneled request with an empty 404 before any route
 * runs, and for the read-only routes under app/api/studio that used to be the
 * only gate: a matcher added to the proxy, or a regression in it, would have
 * published the search index (payer emails, order and transaction ids), the
 * activity feed and the live stream at the tunnel URL. So each handler now
 * runs the Host gate itself (`forbiddenTunnel`, or `forbiddenLocalControl`
 * where it writes), the route-handler half of what
 * tests/unit/server-action-local-gate.test.ts holds for Server Actions.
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
// default http://localhost:2999, the developer's own Studio. A refused fetch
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

const EVERY_EMULATOR_VERB: readonly Verb[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
];

/**
 * Why the emulator, the recording proxy and the SDK shim are not on the Host
 * gate yet. Not a reachability argument: proxy.ts already 404s every
 * non-loopback Host in front of them, so the gate would refuse nothing that
 * arrives today. It is a scope line, and the follow-up that closes it.
 */
const PROXY_ONLY_UNTIL_944 =
  "checks Origin at most, so proxy.ts is its only Host gate; left out of " +
  "#858, which covered the read-only studio routes, and gated by #944";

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
    ["PUT", "PATCH"],
    "/api/webhooks/paypal",
    "the route's own refuseTunnelOrigin answers a non-loopback Host with an " +
      "empty 404, matching proxy.ts; it does not read the Cloudflare edge " +
      "headers yet (#936)",
  ),
  ...forVerbs(
    [...EVERY_EMULATOR_VERB, "OPTIONS"],
    "/api/mock/[...path]",
    `the emulator: ${PROXY_ONLY_UNTIL_944}`,
  ),
  ...forVerbs(
    EVERY_EMULATOR_VERB,
    "/api/paypal/[...path]",
    `the recording proxy: ${PROXY_ONLY_UNTIL_944}`,
  ),
  ...forVerbs(
    ["GET", "OPTIONS"],
    "/api/sdk-shim/v6/[revision]/approval",
    `the SDK shim's approval page: ${PROXY_ONLY_UNTIL_944}`,
  ),
  "GET /api/sdk-shim/v6/[revision]/core": `the SDK shim's script: ${PROXY_ONLY_UNTIL_944}`,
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
  /** `GET /api/studio/search`: what NOT_HOST_GATED and PARAMS key on. */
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

const REFUSED = { status: 403, name: "STUDIO_FORBIDDEN_HOST" };

/** A Quick Tunnel host name, as cloudflared forwards it. */
const TUNNELED = { host: "friendly-turtle-runs.trycloudflare.com" };

/** The #524 case: a loopback Host that arrived through Cloudflare's edge. */
const EDGE_HEADER = {
  host: "localhost:2999",
  "cf-ray": "8f2c1a3b4d5e6f70-LHR",
};

/** The handlers #858 named, which must never move to NOT_HOST_GATED. */
const ISSUE_858_HANDLERS = [
  "GET /api/studio/search",
  "GET /api/studio/activity",
  "POST /api/studio/activity/seen",
  "POST /api/studio/requests/seen",
  "GET /api/studio/health",
  "GET /api/studio/stream",
  "GET /api/studio/sync-status",
  "GET /api/studio/workflows",
  "GET /api/health/forward-target",
];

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
    eventBus.listenerCount(STUDIO_TRANSFER)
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
    expect(keys).toContain("GET /api/studio/search");
    expect(keys).toContain("POST /api/studio/activity/seen");
    expect(keys).toContain("GET /api/catalog/[action]");
    expect(gated.length).toBeGreaterThanOrEqual(12);
  });

  it("gates every handler #858 named", () => {
    expect(ISSUE_858_HANDLERS.filter((key) => key in NOT_HOST_GATED)).toEqual(
      [],
    );
    expect(
      ISSUE_858_HANDLERS.filter(
        (key) => !exported.some((entry) => entry.key === key),
      ),
    ).toEqual([]);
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

describe("GET /api/studio/stream", () => {
  it("refuses before it registers a bus listener", async () => {
    const before = streamListeners();
    const stream = handlerFor("GET /api/studio/stream");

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
