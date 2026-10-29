/**
 * The webhook route's own tunnel classification (#936): a request carrying a
 * Cloudflare edge header (`cf-ray`, `cf-connecting-ip`) is tunnel traffic
 * even when its Host reaches Next as loopback, the #524 threat.
 *
 * proxy.ts lets every tunneled `POST /api/webhooks/paypal` through, so for a
 * delivery the route's classification is the only thing that decides whether
 * it is a `"tunnel"` delivery (verified with PayPal, never relayed unverified)
 * or a `"local"` one (trusted as code execution on this machine, relayed to
 * PAYPAL_EMULATOR_FORWARD_URL unverified). The retry (`PUT`) and re-verify (`PATCH`)
 * verbs refuse tunnel traffic a second time behind proxy.ts. Each verb is
 * driven through the route with each edge header under a loopback Host, and
 * once from this machine with no edge header, which must behave as before.
 *
 * Real SQLite in a temp dir; a routing `fetch` stub answers PayPal and the
 * forward target, so "was it verified" and "was it forwarded" are read from
 * the calls PayPal Emulator made and the row it stored.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { NextRequest } from "next/server";
import { TEST_PROFILE_ID, tempDataDir } from "../support/temp-data-dir";
import { restoreStoredProfile } from "../support/credential-profiles";
import {
  eventBody,
  FORWARD_URL,
  paypalHeaders,
  routeFetch,
  until,
  VERIFY_PATH,
  type FetchRouter,
} from "../support/webhook-ingest-harness";
import { at } from "../support/at";
import type { ReceivedEvent } from "@/lib/webhook-store";

tempDataDir("webhook-route-edge-headers", {
  environment: "sandbox",
  credentials: true,
});
process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
delete process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED;

// Deferred, so the data dir above is set before any of them first reads it.
const openRoute = () => import("@/app/api/webhooks/paypal/route");
const openStore = () => import("@/lib/webhook-store");
const openPayPalApi = () => import("@/lib/paypal-api");
const openTunnel = () => import("@/lib/tunnel");

/** The endpoint the tunnel registered, which tunnel deliveries verify against. */
const TUNNEL_WEBHOOK_ID = "WH-EDGE-HEADER-EP";

const ROUTE_URL = "http://localhost:2999/api/webhooks/paypal";
const LOOPBACK_HOST = "localhost:2999";
const TUNNEL_HOST = "edge-headers.trycloudflare.com";

/** Both headers Cloudflare's edge adds, each enough on its own. */
const EDGE_HEADERS = [
  ["cf-ray", "8f2c1a3b4d5e6f70-LHR"],
  ["cf-connecting-ip", "203.0.113.9"],
] as const;

type Verb = "POST" | "PUT" | "PATCH";

let router: FetchRouter;

beforeAll(async () => {
  (await openTunnel()).setTunnelWebhookId(TUNNEL_WEBHOOK_ID, TEST_PROFILE_ID);
});

beforeEach(async () => {
  router = routeFetch();
  router.on(FORWARD_URL, { status: 200, json: { ok: true } });
  // getPayPalToken caches on globalThis, which outlives a test file.
  (await openPayPalApi()).clearPayPalToken();
  await restoreStoredProfile();
  // Every refusal to relay logs a line; its wording is asserted elsewhere.
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let sequence = 0;

/** A transmission id unique across the file; it is also the stored row id. */
function nextId(label: string): string {
  sequence += 1;
  return `tx-edge-${label}-${sequence}`;
}

async function send(
  verb: Verb,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  const route = await openRoute();
  const req = new NextRequest(ROUTE_URL, {
    method: verb,
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return route[verb](req);
}

/** POST a PayPal-signed delivery with the given Host and extra headers. */
async function deliver(
  transmissionId: string,
  headers: Record<string, string>,
): Promise<Response> {
  return send(
    "POST",
    { ...paypalHeaders({ transmissionId }), ...headers },
    eventBody({ id: `WH-${transmissionId}` }),
  );
}

async function row(id: string): Promise<ReceivedEvent> {
  const { getEvent } = await openStore();
  const stored = await getEvent(id);
  if (!stored) throw new Error(`no stored delivery ${id}`);
  return stored;
}

/** The name a refusal carries, or null for any other answer. */
async function refusalName(res: Response): Promise<unknown> {
  if (res.status !== 403) return null;
  const body = (await res.json()) as { name?: unknown };
  return body.name;
}

describe("POST: a delivery", () => {
  it.each(EDGE_HEADERS)(
    "with %s under a loopback Host is a tunnel delivery, verified with PayPal and not relayed unverified",
    async (name, value) => {
      const id = nextId("post");
      // PayPal refuses the question, so the delivery settles as unverified:
      // the state a local delivery is relayed in and a tunnel one is not.
      router.on(VERIFY_PATH, {
        status: 400,
        json: { name: "INVALID_REQUEST" },
      });

      const res = await deliver(id, { host: LOOPBACK_HOST, [name]: value });

      expect(res.status).toBe(200);
      // A tunnel caller gets the bare acknowledgement, nothing about the row.
      expect(await res.json()).toEqual({ received: true });
      const stored = await row(id);
      expect(stored.origin).toBe("tunnel");
      expect(stored.verification).toBe("unverified");
      expect(stored.forwardBlockReason).toBe("unverified-tunnel");
      expect(stored.verificationWebhookId).toBe(TUNNEL_WEBHOOK_ID);
      // Asked PayPal about the registered endpoint, as a tunnel delivery is.
      const verify = router.to(VERIFY_PATH);
      expect(verify).toHaveLength(1);
      expect(at(verify, 0).body).toContain(
        `"webhook_id":"${TUNNEL_WEBHOOK_ID}"`,
      );
      // A tunnel delivery's forward is awaited, so none can still be coming.
      expect(router.to(FORWARD_URL)).toHaveLength(0);
    },
  );

  it.each(EDGE_HEADERS)(
    "with %s under a loopback Host and no registered webhook is refused with an empty 404",
    async (name, value) => {
      // The route's own fail-closed branch, and the only layer on this path:
      // proxy.ts lets a tunneled POST through. At base this was #936's worst
      // case, classified local, stored, and relayed unverified.
      const id = nextId("post-unregistered");
      const seeded = process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID;
      delete globalThis.__paypalEmulatorTunnel;
      delete process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID;

      try {
        const res = await deliver(id, { host: LOOPBACK_HOST, [name]: value });

        expect(res.status).toBe(404);
        expect(await res.text()).toBe("");
        const { getEvent } = await openStore();
        expect(await getEvent(id)).toBeUndefined();
        expect(router.calls).toHaveLength(0);
      } finally {
        if (seeded !== undefined)
          process.env.PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID = seeded;
        (await openTunnel()).setTunnelWebhookId(
          TUNNEL_WEBHOOK_ID,
          TEST_PROFILE_ID,
        );
      }
    },
  );

  it("from this machine with no edge header is still local, and relayed", async () => {
    const id = nextId("post-local");

    const res = await deliver(id, { host: LOOPBACK_HOST });

    expect(res.status).toBe(200);
    const stored = await row(id);
    expect(stored.origin).toBe("local");
    // A real PayPal delivery replayed locally carries no signature PayPal Emulator
    // can check, and loopback is trusted, so it is relayed unverified.
    expect(stored.verification).toBe("unverified");
    expect(stored.forwardBlockReason).toBe(null);
    expect(router.to(VERIFY_PATH)).toHaveLength(0);
    const sent = await until("the local forward", async () =>
      router.to(FORWARD_URL).length ? router.to(FORWARD_URL) : undefined,
    );
    expect(
      at(sent, 0).headers["x-paypal-emulator-signature-verification"],
    ).toBe("unverified");
  });
});

describe("PUT: a retry", () => {
  /** A stored local delivery a retry may re-send, its own forward settled. */
  async function forwardable(): Promise<string> {
    const id = nextId("put");
    expect((await deliver(id, { host: LOOPBACK_HOST })).status).toBe(200);
    await until("the delivery's own forward", async () => {
      const now = await row(id);
      return now.attempts.length ? now : undefined;
    });
    router.clearCalls();
    return id;
  }

  it.each(EDGE_HEADERS)(
    "with %s under a loopback Host is refused before anything is re-sent",
    async (name, value) => {
      const id = await forwardable();

      const res = await send(
        "PUT",
        { host: LOOPBACK_HOST, [name]: value },
        JSON.stringify({ eventId: id }),
      );

      expect(res.status).toBe(403);
      expect(await refusalName(res)).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
      expect(router.calls).toHaveLength(0);
      expect((await row(id)).attempts).toHaveLength(1);
    },
  );

  it("from this machine with no edge header still re-sends the delivery", async () => {
    const id = await forwardable();

    const res = await send(
      "PUT",
      { host: LOOPBACK_HOST },
      JSON.stringify({ eventId: id }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    const sent = router.to(FORWARD_URL);
    expect(sent).toHaveLength(1);
    expect(at(sent, 0).headers["x-paypal-emulator-retry"]).toBe("1");
  });
});

describe("PATCH: a re-verification", () => {
  /** A tunnel delivery PayPal did not answer for, held for re-verification. */
  async function held(): Promise<string> {
    const id = nextId("patch");
    router.on(VERIFY_PATH, { text: "<html>outage</html>" });
    expect((await deliver(id, { host: TUNNEL_HOST })).status).toBe(503);
    expect((await row(id)).verification).toBe("verification-pending");
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    router.clearCalls();
    return id;
  }

  it.each(EDGE_HEADERS)(
    "with %s under a loopback Host is refused before PayPal is asked",
    async (name, value) => {
      const id = await held();

      const res = await send(
        "PATCH",
        { host: LOOPBACK_HOST, [name]: value },
        JSON.stringify({ eventId: id }),
      );

      expect(res.status).toBe(403);
      expect(await refusalName(res)).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
      expect(router.calls).toHaveLength(0);
      expect((await row(id)).verification).toBe("verification-pending");
    },
  );

  it("from this machine with no edge header still asks PayPal again", async () => {
    const id = await held();

    const res = await send(
      "PATCH",
      { host: LOOPBACK_HOST },
      JSON.stringify({ eventId: id }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      verification: "verified",
      recovered: true,
    });
    expect(router.to(VERIFY_PATH)).toHaveLength(1);
    expect((await row(id)).verification).toBe("verified");
  });
});

/**
 * A host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS (#1186) is the developer
 * saying that sender is theirs, so its delivery is classified exactly like
 * one addressed to 127.0.0.1. An edge header still wins over the list.
 */
describe("POST: a delivery addressed to a trusted host", () => {
  const TRUSTED_HOST = "10.0.2.2:2999";

  beforeEach(() => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("with no edge header is local, and relayed, like a loopback one", async () => {
    const id = nextId("post-trusted");

    const res = await deliver(id, { host: TRUSTED_HOST });

    expect(res.status).toBe(200);
    const stored = await row(id);
    expect(stored.origin).toBe("local");
    expect(stored.forwardBlockReason).toBe(null);
    expect(router.to(VERIFY_PATH)).toHaveLength(0);
    await until("the local forward", async () =>
      router.to(FORWARD_URL).length ? router.to(FORWARD_URL) : undefined,
    );
  });

  it.each(EDGE_HEADERS)(
    "with %s is still a tunnel delivery, verified with PayPal",
    async (name, value) => {
      const id = nextId("post-trusted-edge");
      router.on(VERIFY_PATH, {
        status: 400,
        json: { name: "INVALID_REQUEST" },
      });

      const res = await deliver(id, { host: TRUSTED_HOST, [name]: value });

      expect(res.status).toBe(200);
      const stored = await row(id);
      expect(stored.origin).toBe("tunnel");
      expect(stored.forwardBlockReason).toBe("unverified-tunnel");
      expect(router.to(VERIFY_PATH)).toHaveLength(1);
      expect(router.to(FORWARD_URL)).toHaveLength(0);
    },
  );

  it("from a host that is not listed is a tunnel delivery", async () => {
    const id = nextId("post-untrusted");
    router.on(VERIFY_PATH, { status: 400, json: { name: "INVALID_REQUEST" } });

    const res = await deliver(id, { host: "10.0.2.20:2999" });

    expect(res.status).toBe(200);
    expect((await row(id)).origin).toBe("tunnel");
  });
});
