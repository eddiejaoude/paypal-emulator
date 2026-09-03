/**
 * The offline emulator's money path, driven through `handleEmulatorRequest`
 * exactly as an HTTP client reaches it: token exchange → create → approve →
 * capture → refund, plus the AUTHORIZE flow and every magic-amount scenario.
 *
 * This is the module that decides whether a capture is allowed, what a refund
 * leaves refundable, and which 422 an integration has to branch on — and it
 * had no unit coverage at all. It runs against a real SQLite file in a temp
 * dir (the harness from offline-seed-preserves-events.test.ts) with the real
 * sync-store underneath: the guarantees here are about persisted state, so
 * they are asserted against persisted state.
 *
 * Nothing is mocked. The emulator's own bearer gate is honoured on every
 * call — a token minted by the real `issueToken` travels in the Authorization
 * header, like a client's would.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as DisputeStoreModule from "@/lib/dispute-store";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";

const dir = mkdtempSync(`${tmpdir()}/studio-money-`);
process.env.STUDIO_DATA_DIR = dir;
// Force offline: no credentials, explicit environment → offline.db.
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;
// No forward target: emitWebhook records into the feed instead of leaving the
// process. Nothing in this file touches the network.
delete process.env.STUDIO_FORWARD_URL;

// Deferred imports, not static ones: lib/db resolves its file path at module
// load, so the store must not be evaluated until STUDIO_DATA_DIR above is in
// place. Same reason as offline-seed-preserves-events.test.ts.
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let auth: typeof AuthModule;
let disputeStore: typeof DisputeStoreModule;
/** A bearer this emulator minted — every authenticated call carries it. */
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  auth = await import("@/lib/emulator/auth");
  disputeStore = await import("@/lib/dispute-store");
  token = auth.issueToken().accessToken;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An authenticated emulator request, the way the route makes one. */
function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(method, segments, payload, query, {
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** The `details[]` of a PayPal-shaped 4xx. */
function details(res: EmulatorResponse): Array<Record<string, string>> {
  return (body(res).details ?? []) as Array<Record<string, string>>;
}

/** The single issue code a 422 refusal carries. */
function issue(res: EmulatorResponse): string | undefined {
  return details(res)[0]?.issue;
}

/** `purchase_units[0].payments.captures[0]` of a capture response. */
function firstCapture(res: EmulatorResponse): Record<string, unknown> {
  const units = body(res).purchase_units as Array<{
    payments: { captures: Array<Record<string, unknown>> };
  }>;
  return units[0].payments.captures[0];
}

async function createOrder(
  value: string,
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
): Promise<string> {
  const res = await call("POST", ["v2", "checkout", "orders"], {
    intent,
    purchase_units: [{ amount: { currency_code: "USD", value } }],
  });
  expect(res.status).toBe(201);
  return String(body(res).id);
}

function approve(id: string): Promise<EmulatorResponse> {
  return call("GET", ["approve"], {}, new URLSearchParams({ token: id }));
}

/** create → approve, the two steps every capture needs first. */
async function approvedOrder(
  value: string,
  intent: "CAPTURE" | "AUTHORIZE" = "CAPTURE",
): Promise<string> {
  const id = await createOrder(value, intent);
  expect((await approve(id)).status).toBe(200);
  return id;
}

function capture(id: string): Promise<EmulatorResponse> {
  return call("POST", ["v2", "checkout", "orders", id, "capture"]);
}

function authorize(id: string): Promise<EmulatorResponse> {
  return call("POST", ["v2", "checkout", "orders", id, "authorize"]);
}

function refund(
  captureId: string,
  amount?: Record<string, unknown>,
): Promise<EmulatorResponse> {
  return call(
    "POST",
    ["v2", "payments", "captures", captureId, "refund"],
    amount ? { amount } : {},
  );
}

function captureAuthorization(authId: string): Promise<EmulatorResponse> {
  return call("POST", ["v2", "payments", "authorizations", authId, "capture"]);
}

function voidAuthorization(authId: string): Promise<EmulatorResponse> {
  return call("POST", ["v2", "payments", "authorizations", authId, "void"]);
}

// ─── OAuth ───────────────────────────────────────────────────────────────────

describe("POST /v1/oauth2/token", () => {
  function exchange(
    payload: Record<string, unknown>,
    headers = new Headers({
      authorization: `Basic ${Buffer.from("client:secret").toString("base64")}`,
    }),
  ): Promise<EmulatorResponse> {
    return handlers.handleEmulatorRequest(
      "POST",
      ["v1", "oauth2", "token"],
      payload,
      new URLSearchParams(),
      { headers },
    );
  }

  it("mints a bearer the emulator's own gate then accepts", async () => {
    const res = await exchange({ grant_type: "client_credentials" });
    expect(res.status).toBe(200);
    const minted = body(res);
    expect(minted.token_type).toBe("Bearer");
    expect(minted.expires_in).toBe(auth.TOKEN_TTL_SECONDS);
    expect(String(minted.access_token)).toMatch(/^A21AA-OFFLINE-/);
    expect(auth.tokenIsValid(String(minted.access_token))).toBe(true);
  });

  it("refuses the exchange without a Basic header (OAuth error shape)", async () => {
    const res = await exchange(
      { grant_type: "client_credentials" },
      new Headers(),
    );
    expect(res.status).toBe(401);
    expect(body(res).error).toBe("invalid_client");
    // OAuth errors are error/error_description, NOT PayPal's REST envelope.
    expect(body(res).name).toBeUndefined();
  });

  it("rejects a missing grant type and an unsupported one differently", async () => {
    const missing = await exchange({});
    expect(missing.status).toBe(400);
    expect(body(missing).error).toBe("invalid_request");

    const wrong = await exchange({ grant_type: "authorization_code" });
    expect(wrong.status).toBe(400);
    expect(body(wrong).error).toBe("unsupported_grant_type");
  });

  it("honours a short expires_in and clamps anything past PayPal's own TTL", async () => {
    const short = await exchange({
      grant_type: "client_credentials",
      expires_in: 30,
    });
    expect(body(short).expires_in).toBe(30);

    const tooLong = await exchange({
      grant_type: "client_credentials",
      expires_in: 999_999,
    });
    expect(body(tooLong).expires_in).toBe(auth.TOKEN_TTL_SECONDS);

    const nonsense = await exchange({
      grant_type: "client_credentials",
      expires_in: "soon",
    });
    expect(body(nonsense).expires_in).toBe(auth.TOKEN_TTL_SECONDS);
  });
});

// ─── The bearer gate ─────────────────────────────────────────────────────────

describe("bearer gate", () => {
  function listPlans(headers: Headers): Promise<EmulatorResponse> {
    return handlers.handleEmulatorRequest(
      "GET",
      ["v1", "billing", "plans"],
      {},
      new URLSearchParams(),
      { headers },
    );
  }

  it("401s a call with no Authorization header", async () => {
    const res = await listPlans(new Headers());
    expect(res.status).toBe(401);
    expect(body(res).name).toBe("AUTHENTICATION_FAILURE");
  });

  it("401s a token this emulator never minted", async () => {
    const res = await listPlans(
      new Headers({ authorization: "Bearer A21AA-OFFLINE-FORGED" }),
    );
    expect(res.status).toBe(401);
  });

  it("401s a token that has expired", async () => {
    // A zero-second lifetime expires the instant it is minted.
    const expired = auth.issueToken(0).accessToken;
    const res = await listPlans(
      new Headers({ authorization: `Bearer ${expired}` }),
    );
    expect(res.status).toBe(401);
  });

  it("authenticates before routing, so an unknown path 401s rather than 404s", async () => {
    const anonymous = await handlers.handleEmulatorRequest(
      "POST",
      ["v9", "not", "a", "real", "endpoint"],
      {},
      new URLSearchParams(),
      { headers: new Headers() },
    );
    expect(anonymous.status).toBe(401);

    const authenticated = await call("POST", [
      "v9",
      "not",
      "a",
      "real",
      "endpoint",
    ]);
    expect(authenticated.status).toBe(404);
  });

  it("exempts the token exchange and the buyer approve link", () => {
    const noHeader = new Headers();
    expect(
      handlers.emulatorAuthFailure("v1/oauth2/token", noHeader),
    ).toBeNull();
    expect(handlers.emulatorAuthFailure("approve", noHeader)).toBeNull();
    expect(
      handlers.emulatorAuthFailure("v2/checkout/orders", noHeader),
    ).not.toBeNull();
  });

  it("lets Studio's own in-process callers through — they hold no credentials", async () => {
    // No `headers` option at all: a server action, not an API client.
    const res = await handlers.handleEmulatorRequest(
      "GET",
      ["v1", "billing", "plans"],
      {},
    );
    expect(res.status).toBe(200);
  });
});

// ─── Create order: every INVALID_REQUEST row ─────────────────────────────────

describe("POST /v2/checkout/orders — request validation", () => {
  function create(payload: Record<string, unknown>): Promise<EmulatorResponse> {
    return call("POST", ["v2", "checkout", "orders"], payload);
  }

  it("refuses an empty body, naming intent AND purchase_units", async () => {
    const res = await create({});
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    expect(details(res).map((d) => d.field)).toEqual([
      "/intent",
      "/purchase_units",
    ]);
    expect(
      details(res).every((d) => d.issue === "MISSING_REQUIRED_PARAMETER"),
    ).toBe(true);
  });

  it("refuses an intent outside CAPTURE/AUTHORIZE", async () => {
    const res = await create({
      intent: "PAY",
      purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }],
    });
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/intent",
      issue: "INVALID_PARAMETER_VALUE",
      value: "PAY",
    });
  });

  it("refuses a purchase unit with no amount at all", async () => {
    const res = await create({ intent: "CAPTURE", purchase_units: [{}] });
    expect(res.status).toBe(400);
    expect(details(res)).toHaveLength(1);
    expect(details(res)[0].field).toBe(
      "/purchase_units/@reference_id=='default'/amount",
    );
  });

  it("refuses a value that is not PayPal's two-decimal money string", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "12.345" } }],
    });
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/purchase_units/@reference_id=='default'/amount/value",
      issue: "INVALID_PARAMETER_SYNTAX",
      value: "12.345",
    });
  });

  it("refuses a currency code that is not three upper-case letters", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "usd", value: "10.00" } }],
    });
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/purchase_units/@reference_id=='default'/amount/currency_code",
      issue: "INVALID_PARAMETER_SYNTAX",
    });
  });

  it("reports a missing value and a missing currency together", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: {} }],
    });
    expect(res.status).toBe(400);
    expect(details(res).map((d) => d.field)).toEqual([
      "/purchase_units/@reference_id=='default'/amount/value",
      "/purchase_units/@reference_id=='default'/amount/currency_code",
    ]);
  });

  it("addresses the failing unit by its own reference_id, like PayPal", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ reference_id: "seat-upgrade" }],
    });
    expect(details(res)[0].field).toBe(
      "/purchase_units/@reference_id=='seat-upgrade'/amount",
    );
  });

  it("creates a CREATED order with self, approve and capture links", async () => {
    const res = await create({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "EUR", value: "42.50" } }],
    });
    expect(res.status).toBe(201);
    const order = body(res);
    expect(order.status).toBe("CREATED");
    expect(order.intent).toBe("CAPTURE");
    const links = order.links as Array<{ rel: string; href: string }>;
    expect(links.map((l) => l.rel)).toEqual(["self", "approve", "capture"]);
    expect(links[1].href).toContain(`token=${order.id}`);

    // The persisted row is PENDING — created, not yet approved.
    expect(await store.getOrderById(String(order.id))).toMatchObject({
      kind: "order",
      status: "PENDING",
      amount: 42.5,
      currency: "EUR",
      intent: "CAPTURE",
    });
  });
});

// ─── Approve ─────────────────────────────────────────────────────────────────

describe("GET /approve", () => {
  it("flips a PENDING order to APPROVED, and is idempotent afterwards", async () => {
    const id = await createOrder("15.00");
    const first = await approve(id);
    expect(first.status).toBe(200);
    expect(String(body(first).message)).toContain("APPROVED");
    expect((await store.getOrderById(id))?.status).toBe("APPROVED");

    const again = await approve(id);
    expect(again.status).toBe(200);
    expect(String(body(again).message)).toContain("already approved");
  });

  it("404s a missing token and an unknown order", async () => {
    expect((await approve("")).status).toBe(404);
    expect((await approve("ORD-NOPE00")).status).toBe(404);
  });

  it("redirects a browser to the approval page instead of approving", async () => {
    const id = await createOrder("15.00");
    const res = await handlers.handleEmulatorRequest(
      "GET",
      ["approve"],
      {},
      new URLSearchParams({ token: id }),
      { wantsHtml: true },
    );
    expect(res.status).toBe(302);
    expect(res.headers?.Location).toBe(`/approve?token=${id}`);
    // Still unapproved: the page's buttons do that, not the redirect.
    expect((await store.getOrderById(id))?.status).toBe("PENDING");
  });

  it("reports a terminal order as having nothing to approve", async () => {
    const id = await approvedOrder("16.00");
    expect((await capture(id)).status).toBe(201);
    const res = await approve(id);
    expect(res.status).toBe(200);
    expect(String(body(res).message)).toContain("COMPLETED");
  });
});

// ─── Capture ─────────────────────────────────────────────────────────────────

describe("POST /v2/checkout/orders/{id}/capture", () => {
  it("refuses an order the buyer has not approved", async () => {
    const id = await createOrder("20.00");
    const res = await capture(id);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("ORDER_NOT_APPROVED");
    expect(details(res)[0].description).toContain(`/approve?token=${id}`);
    expect((await store.getOrderById(id))?.status).toBe("PENDING");
  });

  it("captures an approved order and moves the row to COMPLETED", async () => {
    const id = await approvedOrder("20.00");
    const res = await capture(id);
    expect(res.status).toBe(201);
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).payer).toEqual({
      email_address: "buyer@personal.example.com",
    });

    const cap = firstCapture(res);
    // Deterministic ORD-X → CAP-X, so the refund endpoint resolves it back.
    expect(cap.id).toBe(`CAP-${id.slice(4)}`);
    expect(cap.status).toBe("COMPLETED");
    expect(cap.final_capture).toBe(true);
    expect(cap.amount).toEqual({ currency_code: "USD", value: "20.00" });

    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
  });

  it("refuses a second capture of the same order", async () => {
    const id = await approvedOrder("21.00");
    expect((await capture(id)).status).toBe(201);
    const res = await capture(id);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("ORDER_ALREADY_CAPTURED");
    expect(details(res)[0].description).toContain("COMPLETED");
  });

  it("refuses to capture an AUTHORIZE-intent order, pointing at /authorize", async () => {
    const id = await approvedOrder("22.00", "AUTHORIZE");
    const res = await capture(id);
    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "ACTION_DOES_NOT_MATCH_INTENT",
      location: "body",
    });
    expect(details(res)[0].description).toContain(
      `/v2/checkout/orders/${id}/authorize`,
    );
  });

  it("404s an unknown order id", async () => {
    const res = await capture("ORD-GHOST1");
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
    expect(details(res)[0].issue).toBe("INVALID_RESOURCE_ID");
  });
});

// ─── Magic amounts ───────────────────────────────────────────────────────────

describe("magic-amount failure scenarios", () => {
  it(".19 always declines the instrument, leaving the order capturable again", async () => {
    const id = await approvedOrder("10.19");
    const first = await capture(id);
    expect(first.status).toBe(422);
    expect(issue(first)).toBe("INSTRUMENT_DECLINED");
    // A hard decline is not a state change: the order is still APPROVED, so
    // the integration's recovery (re-approve, new instrument) is possible.
    expect((await store.getOrderById(id))?.status).toBe("APPROVED");
    // Deterministic — never a one-shot like .29/.59.
    expect(issue(await capture(id))).toBe("INSTRUMENT_DECLINED");
  });

  it(".29 rate-limits the first attempt with Retry-After, then succeeds", async () => {
    const id = await approvedOrder("10.29");
    const first = await capture(id);
    expect(first.status).toBe(429);
    expect(body(first).name).toBe("RATE_LIMIT_REACHED");
    expect(first.headers?.["Retry-After"]).toBe("1");
    expect((await store.getOrderById(id))?.status).toBe("APPROVED");

    expect((await capture(id)).status).toBe(201);
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
  });

  it(".59 500s the first attempt, then succeeds", async () => {
    const id = await approvedOrder("10.59");
    const first = await capture(id);
    expect(first.status).toBe(500);
    expect(body(first).name).toBe("INTERNAL_SERVER_ERROR");

    expect((await capture(id)).status).toBe(201);
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
  });

  it(".09 accepts the call but DECLINES the capture (async denial)", async () => {
    const id = await approvedOrder("10.09");
    const res = await capture(id);
    // 201 — the CALL succeeded. The money did not move.
    expect(res.status).toBe(201);
    expect(firstCapture(res).status).toBe("DECLINED");
    expect(firstCapture(res).final_capture).toBe(true);
    expect((await store.getOrderById(id))?.status).toBe("DECLINED");
  });

  it(".49 returns a PENDING capture with reason ECHECK, still unsettled", async () => {
    const id = await approvedOrder("10.49");
    const res = await capture(id);
    expect(res.status).toBe(201);
    expect(firstCapture(res).status).toBe("PENDING");
    expect(firstCapture(res).status_details).toEqual({ reason: "ECHECK" });
    expect((await store.getOrderById(id))?.status).toBe("PENDING_SETTLEMENT");
  });

  it(".79 captures cleanly and opens a dispute against the capture", async () => {
    const id = await approvedOrder("10.79");
    expect((await capture(id)).status).toBe(201);
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");

    // The dispute is opened without being awaited, like production's
    // asynchronous dispute. Re-read the store (real async work, never a
    // wall-clock guess) until the row lands.
    let opened = (await disputeStore.getDisputes()).find(
      (d) => d.orderId === id,
    );
    for (let attempt = 0; attempt < 200 && !opened; attempt++) {
      opened = (await disputeStore.getDisputes()).find((d) => d.orderId === id);
    }
    expect(opened).toMatchObject({
      transactionId: `CAP-${id.slice(4)}`,
      status: "WAITING_FOR_SELLER_RESPONSE",
      lifeCycleStage: "INQUIRY",
      reason: "MERCHANDISE_OR_SERVICE_NOT_RECEIVED",
      amount: 10.79,
    });
  });
});

// ─── Refunds ─────────────────────────────────────────────────────────────────

describe("POST /v2/payments/captures/{id}/refund", () => {
  /** A captured order, ready to refund. Returns [orderId, captureId]. */
  async function captured(value: string): Promise<[string, string]> {
    const id = await approvedOrder(value);
    expect((await capture(id)).status).toBe(201);
    return [id, `CAP-${id.slice(4)}`];
  }

  it("refunds the whole remaining balance when the body carries no amount", async () => {
    const [id, captureId] = await captured("30.00");
    const res = await refund(captureId);
    expect(res.status).toBe(201);
    expect(String(body(res).id)).toMatch(/^REF-/);
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).amount).toEqual({ currency_code: "USD", value: "30.00" });

    expect(await store.getOrderById(id)).toMatchObject({
      status: "REFUNDED",
      refundedAmount: 30,
    });
  });

  it("tracks a partial refund, then closes it out with the remainder", async () => {
    const [id, captureId] = await captured("30.00");

    const partial = await refund(captureId, {
      currency_code: "USD",
      value: "10.00",
    });
    expect(partial.status).toBe(201);
    expect(body(partial).amount).toEqual({
      currency_code: "USD",
      value: "10.00",
    });
    expect(await store.getOrderById(id)).toMatchObject({
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 10,
    });

    const rest = await refund(captureId);
    expect(rest.status).toBe(201);
    // No amount = whatever remains, not the original capture amount.
    expect(body(rest).amount).toEqual({ currency_code: "USD", value: "20.00" });
    expect(await store.getOrderById(id)).toMatchObject({
      status: "REFUNDED",
      refundedAmount: 30,
    });
  });

  it("refuses more than what is left, naming the remaining balance", async () => {
    const [, captureId] = await captured("30.00");
    expect(
      (await refund(captureId, { currency_code: "USD", value: "25.00" }))
        .status,
    ).toBe(201);

    const res = await refund(captureId, {
      currency_code: "USD",
      value: "10.00",
    });
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("REFUND_AMOUNT_EXCEEDED");
    expect(details(res)[0].description).toContain("5.00 USD");
  });

  it("refuses a refund once the capture is fully refunded", async () => {
    const [, captureId] = await captured("31.00");
    expect((await refund(captureId)).status).toBe(201);

    const res = await refund(captureId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("CAPTURE_FULLY_REFUNDED");
  });

  it("refuses a zero or negative refund amount", async () => {
    const [, captureId] = await captured("32.00");
    for (const value of ["0.00", "-5.00"]) {
      const res = await refund(captureId, { currency_code: "USD", value });
      expect(res.status).toBe(422);
      expect(issue(res)).toBe("CANNOT_BE_ZERO_OR_NEGATIVE");
    }
  });

  it("refuses a capture that is still settling (eCheck)", async () => {
    const id = await approvedOrder("33.49");
    expect((await capture(id)).status).toBe(201);
    const res = await refund(`CAP-${id.slice(4)}`);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("CAPTURE_STATUS_NOT_COMPLETED");
  });

  it("404s an unknown capture id rather than faking success", async () => {
    const res = await refund("CAP-GHOST1");
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
  });

  it("404s a capture id whose order was never captured", async () => {
    const id = await approvedOrder("34.00");
    const res = await refund(`CAP-${id.slice(4)}`);
    expect(res.status).toBe(404);
    expect(String(body(res).message)).toContain("nothing was captured");
  });

  it("404s a bare ORDER id — there is no capture under one", async () => {
    // Real PayPal has no capture at /v2/payments/captures/{order_id} and
    // 404s the call. The emulator used to accept it, which taught the most
    // common Payments v2 mistake as valid.
    const [id] = await captured("35.00");
    const res = await refund(id);
    expect(res.status).toBe(404);
    expect(String(body(res).message)).toContain(`Capture ${id} not found`);
    // Nothing moved: the capture is still refundable by its own id.
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
    expect((await refund(`CAP-${id.slice(4)}`)).status).toBe(201);
    expect((await store.getOrderById(id))?.status).toBe("REFUNDED");
  });
});

// ─── AUTHORIZE intent ────────────────────────────────────────────────────────

describe("the AUTHORIZE flow", () => {
  it("refuses to authorize a CAPTURE-intent order", async () => {
    const id = await approvedOrder("40.00", "CAPTURE");
    const res = await authorize(id);
    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "ACTION_DOES_NOT_MATCH_INTENT",
      location: "body",
    });
    expect(details(res)[0].description).toContain(
      `/v2/checkout/orders/${id}/capture`,
    );
  });

  it("refuses to authorize before the buyer approves", async () => {
    const id = await createOrder("41.00", "AUTHORIZE");
    const res = await authorize(id);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("ORDER_NOT_APPROVED");
  });

  it("authorizes an approved order, reserving funds without moving them", async () => {
    const id = await approvedOrder("42.00", "AUTHORIZE");
    const res = await authorize(id);
    expect(res.status).toBe(201);

    const units = body(res).purchase_units as Array<{
      payments: { authorizations: Array<Record<string, unknown>> };
    }>;
    const authorization = units[0].payments.authorizations[0];
    expect(authorization.id).toBe(`AUTH-${id.slice(4)}`);
    expect(authorization.status).toBe("CREATED");
    expect(authorization.amount).toEqual({
      currency_code: "USD",
      value: "42.00",
    });
    expect(Date.parse(String(authorization.expiration_time))).toBeGreaterThan(
      Date.now(),
    );

    expect((await store.getOrderById(id))?.status).toBe("AUTHORIZED");
  });

  it("reports an authorized order as COMPLETED on the wire, with the authorization attached", async () => {
    const id = await approvedOrder("43.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);

    const res = await call("GET", ["v2", "checkout", "orders", id]);
    expect(res.status).toBe(200);
    // Real PayPal: the ORDER reads COMPLETED once it is authorized.
    expect(body(res).status).toBe("COMPLETED");
    const units = body(res).purchase_units as Array<{
      payments?: { authorizations: Array<{ id: string; status: string }> };
    }>;
    expect(units[0].payments?.authorizations[0]).toMatchObject({
      id: `AUTH-${id.slice(4)}`,
      status: "CREATED",
    });
  });

  it("refuses a second authorization", async () => {
    const id = await approvedOrder("44.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const res = await authorize(id);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("ORDER_ALREADY_AUTHORIZED");
  });

  it("declines the authorization on a .19 amount", async () => {
    const id = await approvedOrder("45.19", "AUTHORIZE");
    const res = await authorize(id);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("INSTRUMENT_DECLINED");
    expect((await store.getOrderById(id))?.status).toBe("APPROVED");
  });

  it("captures the authorization, returning a Capture that names its order", async () => {
    const id = await approvedOrder("46.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);

    const res = await captureAuthorization(`AUTH-${id.slice(4)}`);
    expect(res.status).toBe(201);
    // A Capture object, not an order.
    expect(body(res).id).toBe(`CAP-${id.slice(4)}`);
    expect(body(res).status).toBe("COMPLETED");
    expect(body(res).final_capture).toBe(true);
    expect(body(res).supplementary_data).toEqual({
      related_ids: { order_id: id },
    });
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
  });

  it("refuses to capture the same authorization twice", async () => {
    const id = await approvedOrder("47.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    expect((await captureAuthorization(authId)).status).toBe(201);

    const res = await captureAuthorization(authId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("AUTHORIZATION_ALREADY_CAPTURED");
  });

  it("voids an authorization with 204 and no body, releasing the funds", async () => {
    const id = await approvedOrder("48.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);

    const res = await voidAuthorization(`AUTH-${id.slice(4)}`);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect((await store.getOrderById(id))?.status).toBe("VOIDED");
  });

  it("refuses to capture a voided authorization, and to void it twice", async () => {
    const id = await approvedOrder("49.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    expect((await voidAuthorization(authId)).status).toBe(204);

    const captureAfterVoid = await captureAuthorization(authId);
    expect(captureAfterVoid.status).toBe(422);
    expect(issue(captureAfterVoid)).toBe("AUTHORIZATION_VOIDED");

    const voidAgain = await voidAuthorization(authId);
    expect(voidAgain.status).toBe(422);
    expect(issue(voidAgain)).toBe("AUTHORIZATION_VOIDED");
  });

  it("refuses to void an authorization that has already been captured", async () => {
    const id = await approvedOrder("50.00", "AUTHORIZE");
    expect((await authorize(id)).status).toBe(201);
    const authId = `AUTH-${id.slice(4)}`;
    expect((await captureAuthorization(authId)).status).toBe(201);

    const res = await voidAuthorization(authId);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("PREVIOUSLY_CAPTURED");
  });

  it("404s an authorization id with no authorized order behind it", async () => {
    expect((await captureAuthorization("AUTH-GHOST1")).status).toBe(404);
    expect((await voidAuthorization("AUTH-GHOST1")).status).toBe(404);

    // An order that exists but was never authorized has no authorization.
    const pending = await createOrder("51.00", "AUTHORIZE");
    expect(
      (await captureAuthorization(`AUTH-${pending.slice(4)}`)).status,
    ).toBe(404);
    const approvedOnly = await approvedOrder("52.00", "AUTHORIZE");
    expect(
      (await voidAuthorization(`AUTH-${approvedOnly.slice(4)}`)).status,
    ).toBe(404);
  });
});

// ─── GET order status mapping ────────────────────────────────────────────────

describe("GET /v2/checkout/orders/{id}", () => {
  it("404s an unknown order", async () => {
    const res = await call("GET", ["v2", "checkout", "orders", "ORD-GHOST1"]);
    expect(res.status).toBe(404);
  });

  it("maps Studio's row status onto PayPal's order status", async () => {
    async function wireStatus(id: string): Promise<unknown> {
      return body(await call("GET", ["v2", "checkout", "orders", id])).status;
    }

    const created = await createOrder("60.00");
    expect(await wireStatus(created)).toBe("CREATED");

    await approve(created);
    expect(await wireStatus(created)).toBe("APPROVED");

    expect((await capture(created)).status).toBe(201);
    expect(await wireStatus(created)).toBe("COMPLETED");

    // A refund lives on the capture: the ORDER stays COMPLETED.
    expect((await refund(`CAP-${created.slice(4)}`)).status).toBe(201);
    expect(await wireStatus(created)).toBe("COMPLETED");

    const voided = await approvedOrder("61.00", "AUTHORIZE");
    expect((await authorize(voided)).status).toBe(201);
    // AUTHORIZED also reads COMPLETED …
    expect(await wireStatus(voided)).toBe("COMPLETED");
    expect((await voidAuthorization(`AUTH-${voided.slice(4)}`)).status).toBe(
      204,
    );
    // … and a voided one reads VOIDED.
    expect(await wireStatus(voided)).toBe("VOIDED");
  });
});
