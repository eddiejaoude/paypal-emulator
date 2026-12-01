/**
 * The test helper's calls (packages/test, #1201), against PayPal Emulator's
 * real route handlers.
 *
 * The helper only speaks HTTP, so the routes it calls are served here by a
 * loopback server in this process that hands each request to the route
 * module Next would: the control routes under /api/paypal-emulator/ and the
 * emulator at /api/mock. The store is a temporary data directory, and a
 * second loopback server stands in for the developer's webhook handler. So
 * every assertion is about what the helper does with a real PayPal
 * Emulator's answers, without a build; `start()` itself is held in
 * test-helper-start.test.ts.
 */
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import {
  connect,
  PayPalEmulatorError,
  type DeliveryAttempt,
  type EmulatorClient,
  type FireAnswer as PackageFireAnswer,
  type ResetReport,
  type WebhookDelivery,
} from "@paypal-emulator/test";
import { freePort } from "../../packages/test/server.mjs";
import { tempDataDir } from "../support/temp-data-dir";
import type { ResetData } from "@/lib/data-reset";
import { isRecord } from "@/lib/type-guards";
import type { FireAnswer } from "@/lib/webhook-fire";
import type { ForwardAttempt, ReceivedEventSummary } from "@/lib/webhook-store";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("test-helper-client", {
  environment: "offline",
  noForwardUrl: true,
});

const VERBS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
type Verb = (typeof VERBS)[number];
type Handler = (req: Request) => Response | Promise<Response>;
type RouteModule = Partial<Record<Verb, Handler>>;

/** Route modules by the path Next serves them on; /api/mock/ is a prefix. */
let routes: Record<string, RouteModule>;
let mockRoute: RouteModule;
let paypalEmulator: Server;
let handler: Server;
let origin: string;
let client: EmulatorClient;
let token: string;

/** What the stand-in handler answers, and every delivery it was sent. */
let handlerStatus = 204;
let delivered: Array<{ headers: Headers; body: string }> = [];

/** A request body as text: every body these routes take is JSON. */
async function bodyOf(incoming: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function headersOf(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  return headers;
}

/** The route module a request reaches, as Next routes it. */
function serve(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  return (async () => {
    const body = await bodyOf(incoming);
    const req = new Request(new URL(incoming.url ?? "/", origin), {
      method: incoming.method,
      headers: headersOf(incoming),
      body: body === "" ? undefined : body,
    });
    const { pathname } = new URL(req.url);
    const routeModule = pathname.startsWith("/api/mock/")
      ? mockRoute
      : routes[pathname];
    const method = VERBS.find((name) => name === req.method);
    const verb = method === undefined ? undefined : routeModule?.[method];
    const res = verb
      ? await verb(req)
      : Response.json({ name: "NOT_FOUND" }, { status: 404 });
    outgoing.writeHead(res.status, Object.fromEntries(res.headers));
    outgoing.end(Buffer.from(await res.arrayBuffer()));
  })();
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The test server is not listening on a TCP port.");
  }
  return `http://127.0.0.1:${address.port}`;
}

beforeAll(async () => {
  // Deferred, as every store-backed unit file here imports: the data dir has
  // to be in place first (tempDataDir).
  const [reset, wiring, list, fire, sign, mock, auth] = await Promise.all([
    import("@/app/api/paypal-emulator/reset/route"),
    import("@/app/api/paypal-emulator/wiring/route"),
    import("@/app/api/paypal-emulator/webhooks/route"),
    import("@/app/api/paypal-emulator/webhooks/fire/route"),
    import("@/app/api/paypal-emulator/webhooks/sign/route"),
    import("@/app/api/mock/[...path]/route"),
    import("@/lib/emulator/auth"),
  ]);
  routes = {
    "/api/paypal-emulator/reset": reset,
    "/api/paypal-emulator/wiring": wiring,
    "/api/paypal-emulator/webhooks": list,
    "/api/paypal-emulator/webhooks/fire": fire,
    "/api/paypal-emulator/webhooks/sign": sign,
  };
  mockRoute = mock;
  token = auth.issueToken().accessToken;

  paypalEmulator = createServer((incoming, outgoing) => {
    void serve(incoming, outgoing);
  });
  origin = await listen(paypalEmulator);
  // PayPal Emulator names its own emulator, certificate and approve URLs
  // from this, as a started one does (packages/test/server.mjs).
  process.env.PAYPAL_EMULATOR_MOCK_URL = `${origin}/api/mock`;

  handler = createServer((incoming, outgoing) => {
    void bodyOf(incoming).then((body) => {
      delivered.push({ headers: headersOf(incoming), body });
      outgoing.writeHead(handlerStatus).end();
    });
  });
  process.env.PAYPAL_EMULATOR_FORWARD_URL = `${await listen(handler)}/api/webhooks/paypal`;

  client = connect(origin);
});

beforeEach(async () => {
  handlerStatus = 204;
  delivered = [];
  await client.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  delete process.env.PAYPAL_EMULATOR_MOCK_URL;
  delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
  paypalEmulator.close();
  handler.close();
  await Promise.all([once(paypalEmulator, "close"), once(handler, "close")]);
});

/** A call to the emulator itself, as the developer's app makes it. */
async function emulator(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${origin}/api/mock${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function createOrder(): Promise<string> {
  const created = await emulator("POST", "/v2/checkout/orders", {
    intent: "CAPTURE",
    purchase_units: [{ amount: { currency_code: "USD", value: "48.00" } }],
  });
  expect(created.body.status).toBe("CREATED");
  return String(created.body.id);
}

/** How many deliveries the store lists, read without the helper. */
async function storedDeliveries(): Promise<number> {
  const res = await fetch(`${origin}/api/paypal-emulator/webhooks?limit=1`);
  const page: unknown = await res.json();
  if (!isRecord(page) || typeof page.total !== "number") {
    throw new Error("The deliveries list answered without a total.");
  }
  return page.total;
}

/** The rejection a promise settles with, for asserting on its fields. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected the call to reject");
    },
    (err: unknown) => err,
  );
}

describe("reset()", () => {
  it("leaves only the seed data: an order and a delivery made since are gone", async () => {
    const seeded = await storedDeliveries();
    expect(seeded).toBeGreaterThan(0);
    const orderId = await createOrder();
    await client.trigger("PAYMENT.CAPTURE.COMPLETED");
    expect(await storedDeliveries()).toBe(seeded + 1);

    const report = await client.reset();

    expect(report).toMatchObject({
      environment: "offline",
      seeded: true,
      removedFiles: [],
    });
    expect(await storedDeliveries()).toBe(seeded);
    expect(
      (await emulator("GET", `/v2/checkout/orders/${orderId}`)).status,
    ).toBe(404);
  });

  it('with seed "none", leaves the store empty', async () => {
    const report = await client.reset({ seed: "none" });
    expect(report.seeded).toBe(false);
    expect(await storedDeliveries()).toBe(0);
  });
});

describe("trigger() and waitForWebhook()", () => {
  it("fires at the handler, and waitForWebhook resolves with that delivery and the handler's answer", async () => {
    const orderId = await createOrder();
    const since = new Date();

    const fired = await client.trigger("PAYMENT.CAPTURE.COMPLETED", {
      id: orderId,
      type: "order",
    });

    expect(fired).toMatchObject({ delivered: true, status: 204 });
    expect(fired.eventIds).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    const delivery = await client.waitForWebhook({
      type: "PAYMENT.CAPTURE.COMPLETED",
      resourceId: orderId,
      since,
    });
    expect(delivery.id).toBe(fired.eventIds[0]);
    expect(delivery.relatedOrderId).toBe(orderId);
    expect(delivery.attempts.map((attempt) => attempt.status)).toEqual([204]);
  });

  it("rejects naming what it waited for when no delivery arrives in time", async () => {
    // A real 300 ms: the wait reads the store over HTTP against the wall
    // clock, which fake timers cannot drive.
    const error = await rejectionOf(
      client.waitForWebhook({
        type: "PAYMENT.CAPTURE.DENIED",
        resourceId: "ORD-NEVER1",
        timeoutMs: 300,
      }),
    );
    expect(error).toBeInstanceOf(PayPalEmulatorError);
    expect(error).toHaveProperty(
      "message",
      "No webhook delivery of PAYMENT.CAPTURE.DENIED for ORD-NEVER1 arrived within 300 ms. " +
        "PayPal Emulator lists a delivery as soon as it fires one, with or without a forward target, " +
        "so check that something fired it: a capture, trigger(), or the Test Lab.",
    );
  });

  it("does not answer with a delivery stored before `since`", async () => {
    await client.trigger("PAYMENT.CAPTURE.REFUNDED");
    const since = new Date(Date.now() + 1);
    await expect(
      client.waitForWebhook({
        type: "PAYMENT.CAPTURE.REFUNDED",
        since,
        timeoutMs: 0,
      }),
    ).rejects.toThrow(/stored since .* arrived within 0 ms/);
  });

  it("with timeoutMs 0, reads once and resolves with a delivery already stored", async () => {
    const fired = await client.trigger("PAYMENT.CAPTURE.REFUNDED");
    const delivery = await client.waitForWebhook({
      type: "PAYMENT.CAPTURE.REFUNDED",
      timeoutMs: 0,
    });
    expect(delivery.id).toBe(fired.eventIds[0]);
  });

  it("passes on the route's own refusal of a malformed `since`, with its status and name", async () => {
    const error = await rejectionOf(
      client.waitForWebhook({ since: "yesterday" }),
    );
    expect(error).toBeInstanceOf(PayPalEmulatorError);
    expect(error).toMatchObject({
      status: 400,
      code: "PAYPAL_EMULATOR_BAD_REQUEST",
      message: expect.stringMatching(/^since must be an ISO 8601 date/),
    });
  });

  it("rejects a trigger PayPal Emulator refuses, with its sentence: no forward target", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    const error = await rejectionOf(
      client.trigger("PAYMENT.CAPTURE.COMPLETED"),
    );
    expect(error).toMatchObject({
      status: 409,
      code: "PAYPAL_EMULATOR_WEBHOOK_NOT_FIRED",
    });
    expect(delivered).toHaveLength(0);
  });
});

describe("approveOrder()", () => {
  it("approves a CREATED order so the capture after it succeeds, and the capture's webhook can be waited for", async () => {
    const orderId = await createOrder();
    const unapproved = await emulator(
      "POST",
      `/v2/checkout/orders/${orderId}/capture`,
    );
    expect(unapproved.status).toBe(422);
    const since = new Date();

    const message = await client.approveOrder(orderId);

    expect(message).toContain(`order ${orderId} is APPROVED`);
    const captured = await emulator(
      "POST",
      `/v2/checkout/orders/${orderId}/capture`,
    );
    expect(captured.status).toBe(201);
    expect(captured.body.status).toBe("COMPLETED");
    const delivery = await client.waitForWebhook({
      type: "PAYMENT.CAPTURE.COMPLETED",
      resourceId: orderId,
      since,
    });
    expect(delivery.relatedOrderId).toBe(orderId);
  });

  it("rejects an id PayPal Emulator does not hold with the emulator's 404 message", async () => {
    const error = await rejectionOf(client.approveOrder("ORD-NOPE01"));
    expect(error).toBeInstanceOf(PayPalEmulatorError);
    expect(error).toMatchObject({
      status: 404,
      code: "RESOURCE_NOT_FOUND",
      message: "Order ORD-NOPE01 not found",
    });
  });
});

describe("signWebhook() and verifyWebhook()", () => {
  const event = {
    id: "WH-TEST-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: { id: "CAP-1", amount: { currency_code: "USD", value: "48.00" } },
  };
  const body = JSON.stringify(event);

  it("signs a body that verifies, with the headers PayPal sends", async () => {
    const headers = await client.signWebhook(body);
    expect(Object.keys(headers)).toEqual(
      expect.arrayContaining([
        "paypal-auth-algo",
        "paypal-cert-url",
        "paypal-transmission-id",
        "paypal-transmission-sig",
        "paypal-transmission-time",
      ]),
    );
    expect(headers["paypal-cert-url"]).toMatch(
      new RegExp(`^${origin}/api/mock/v1/notifications/certs/CERT-`),
    );
    expect(await client.verifyWebhook(headers, body)).toBe(true);
    // A Headers object, as a route handler under test receives it.
    expect(await client.verifyWebhook(new Headers(headers), body)).toBe(true);
  });

  it("does not verify a body with one byte changed", async () => {
    const headers = await client.signWebhook(body);
    const changed = body.replace("48.00", "49.00");
    expect(changed).toHaveLength(body.length);
    expect(await client.verifyWebhook(headers, changed)).toBe(false);
  });

  it("verifies a body with characters outside ASCII, checksummed as UTF-8", async () => {
    const unicode = JSON.stringify({ ...event, summary: "Café ☕ délivré" });
    const headers = await client.signWebhook(unicode);
    expect(await client.verifyWebhook(headers, unicode)).toBe(true);
  });

  it("signs as a named webhook id, which only that id verifies", async () => {
    const headers = await client.signWebhook(body, {
      webhookId: "WH-MY-ENDPOINT",
    });
    expect(headers["x-paypal-emulator-webhook-id"]).toBe("WH-MY-ENDPOINT");
    expect(await client.verifyWebhook(headers, body)).toBe(true);
    expect(
      await client.verifyWebhook(headers, body, {
        webhookId: "WH-MOCK-EP-EMULATOR",
      }),
    ).toBe(false);
  });

  it.each([
    ["no signature", { "paypal-transmission-sig": undefined }],
    [
      "a signature that is not one",
      { "paypal-transmission-sig": "bm90IGEgc2lnbmF0dXJl" },
    ],
    ["another algorithm", { "paypal-auth-algo": "SHA1withRSA" }],
    [
      "a certificate that is not this PayPal Emulator's",
      {
        "paypal-cert-url":
          "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-1d93a270",
      },
    ],
    ["no webhook id", { "x-paypal-emulator-webhook-id": undefined }],
  ])("does not verify a delivery with %s", async (_, change) => {
    const signed = await client.signWebhook(body);
    const headers = Object.fromEntries(
      Object.entries({ ...signed, ...change }).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    expect(await client.verifyWebhook(headers, body)).toBe(false);
  });

  it("refuses a body that is not a string, naming the fix", async () => {
    // Typed as JavaScript sees it: an event object instead of its string.
    // A method signature, so the narrower one assigns to it.
    const untyped: { signWebhook(body: unknown): Promise<unknown> } = client;
    await expect(untyped.signWebhook(event)).rejects.toThrow(
      "signWebhook() takes the delivery body as the exact string that is sent: JSON.stringify the event once, and send that same string.",
    );
  });
});

describe("connect()", () => {
  it.each([
    ["https", "https://127.0.0.1:2999"],
    ["another host", "http://paypal-emulator.example.com:2999"],
    ["credentials", "http://user:secret@127.0.0.1:2999"],
    ["text that is not a URL", "127.0.0.1:2999"],
  ])(
    "refuses %s: it only talks to PayPal Emulator on this machine",
    (_, url) => {
      expect(() => connect(url)).toThrow(TypeError);
    },
  );

  it("keeps only the origin of the URL it is given", () => {
    expect(connect("http://localhost:2999/api/paypal").baseUrl).toBe(
      "http://localhost:2999",
    );
    expect(connect(new URL("http://[::1]:2999/")).baseUrl).toBe(
      "http://[::1]:2999",
    );
  });

  it("says where it looked when nothing answers there", async () => {
    const port = await freePort();
    const error = await rejectionOf(
      connect(`http://127.0.0.1:${port}`).reset(),
    );
    expect(error).toBeInstanceOf(PayPalEmulatorError);
    expect(error).toMatchObject({
      status: null,
      message: `PayPal Emulator did not answer at http://127.0.0.1:${port} (ECONNREFUSED). Check that it is running there.`,
    });
  });
});

describe("the answer types", () => {
  // Checked by `npm run typecheck`, which compiles this file; at run time
  // expectTypeOf does nothing. The package cannot import the app, so its
  // answer types are written out by hand, and this is what fails when a
  // control route's answer changes and the package's copy does not.
  it("types reset() and trigger() exactly as the routes answer", () => {
    expectTypeOf<ResetReport>().toEqualTypeOf<ResetData>();
    expectTypeOf<PackageFireAnswer>().toEqualTypeOf<FireAnswer>();
  });

  it("types every delivery field it names exactly as the list answers it", () => {
    // The list row also carries the dashboard's verification, forwarding
    // and processing state (ReceivedEventSummary), which the package
    // leaves out on purpose, so the row is held field by field: a renamed
    // or retyped field fails here, and a stored row is still a
    // WebhookDelivery.
    expectTypeOf<Omit<WebhookDelivery, "attempts">>().toEqualTypeOf<
      Pick<ReceivedEventSummary, Exclude<keyof WebhookDelivery, "attempts">>
    >();
    expectTypeOf<DeliveryAttempt>().toEqualTypeOf<
      Pick<ForwardAttempt, keyof DeliveryAttempt>
    >();
    expectTypeOf<ReceivedEventSummary>().toExtend<WebhookDelivery>();
  });
});
