/**
 * `PayPal-Request-Id` replay, at the route that owns the cache
 * (app/api/mock/[...path]/route.ts).
 *
 * Real PayPal: retrying a POST with the same request id answers that
 * request's outcome instead of creating a second resource. WHAT it answers is
 * per operation, not global: the status, whether the body is the resource as
 * it is now or the original bytes, and how long the id is remembered all come
 * from that operation's row in lib/emulator/idempotent-replay.ts, which
 * tests/unit/emulator-replay-table.test.ts holds rather than this file. The
 * emulator honours the mechanism so retry logic can be proven offline — and
 * the rules that hold whatever the row says are the whole value:
 *
 *   • a replay must not re-execute the handler (no second order, no second
 *     capture, no second webhook)
 *   • 429/5xx must NOT be cached: retrying those has to re-execute, which is
 *     the recovery loop the magic .29/.59 amounts exist to teach
 *   • a 401 must not be cached either, because an SDK's post-refresh retry
 *     carries the SAME request id and must not be answered with the stale
 *     refusal
 *   • the key is scoped per method+path, and the bearer check comes first
 *   • a replay is always an API answer: a current-state re-read that cannot
 *     answer, because the resource is gone or because the read throws, falls
 *     back to the frozen body rather than becoming a 404 or an HTML 500
 *
 * Driven through the real route with real Requests: the cache is the route's,
 * not the handler's, so testing it anywhere else would prove nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as RouteModule from "@/app/api/mock/[...path]/route";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import type * as VaultStoreModule from "@/lib/vault-store";

/**
 * One-shot fault injection for the current-state re-read. `vi.hoisted`
 * because the mock factory below is lifted above every import, so a plain
 * const would not exist yet.
 *
 * The vault read is the seam worth faulting: a replayed vault create re-reads
 * its token through `GET /v3/vault/payment-tokens/{id}`, so arming this makes
 * exactly that read throw — a read during a store reset, a locked libsql
 * file — while the original create still went through the real store.
 */
const readFault = vi.hoisted(() => ({
  message: "SQLITE_BUSY: database is locked",
  armed: false,
}));

vi.mock("@/lib/vault-store", async (importOriginal) => {
  const actual = await importOriginal<typeof VaultStoreModule>();
  return {
    ...actual,
    getVaultTokenById: (id: string) => {
      if (!readFault.armed) return actual.getVaultTokenById(id);
      readFault.armed = false;
      return Promise.reject(new Error(readFault.message));
    },
  };
});

tempDataDir("idem", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let route: typeof RouteModule;
let store: typeof SyncStoreModule;
let webhooks: typeof WebhookStoreModule;
let token: string;

/** The route's replay cache and its in-flight reservations both live on
 *  globalThis, so a test reads them from there. */
const globals = globalThis as unknown as {
  /** Only the field a test touches: when the entry was stored. */
  __paypalEmulatorIdempotencyCache?: Map<string, { storedAt: number }>;
  __paypalEmulatorIdempotencyInflight?: Map<string, unknown>;
};

beforeAll(async () => {
  route = await import("@/app/api/mock/[...path]/route");
  store = await import("@/lib/sync-store");
  webhooks = await import("@/lib/webhook-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

beforeEach(() => {
  globals.__paypalEmulatorIdempotencyCache?.clear();
});

interface RequestOptions {
  requestId?: string;
  body?: unknown;
  bearer?: string | null;
  /** The `Prefer` header, when the request sends one. */
  prefer?: string;
}

function mockRequest(
  method: string,
  path: string,
  { requestId, body, bearer = token, prefer }: RequestOptions = {},
): Request {
  const headers: Record<string, string> = {};
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (requestId) headers["paypal-request-id"] = requestId;
  if (prefer !== undefined) headers.prefer = prefer;
  if (body !== undefined) headers["content-type"] = "application/json";
  return loopbackRequest(`/api/mock/${path}`, method, {
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const ORDER_BODY = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "25.00" } }],
};

async function createOrder(options: RequestOptions = {}): Promise<Response> {
  return route.POST(
    mockRequest("POST", "v2/checkout/orders", { body: ORDER_BODY, ...options }),
  );
}

/** Visiting the approve link approves the order, as the buyer would. */
async function approve(id: string): Promise<void> {
  const approved = await route.GET(
    mockRequest("GET", `approve?token=${id}`, { bearer: null }),
  );
  expect(approved.status).toBe(200);
}

/** create → approve, so the order is capturable. */
async function approvedOrder(): Promise<string> {
  const created = await createOrder();
  const { id } = (await created.json()) as { id: string };
  await approve(id);
  return id;
}

/** As much of an order as these tests read back. */
interface OrderWire {
  id: string;
  status?: string;
  purchase_units?: Array<{
    payments?: { captures?: Array<{ status: string }> };
  }>;
}

/** The status of the capture inside an order body, or undefined when it has
 *  none — the field a replayed capture has to show the CURRENT value of. */
function captureStatusOf(order: OrderWire): string | undefined {
  return order.purchase_units?.[0]?.payments?.captures?.[0]?.status;
}

/** As much of a plan as the cycle test reads back. */
interface PlanWire {
  id: string;
  billing_cycles?: Array<{
    tenure_type?: string;
    total_cycles?: number;
    frequency?: { interval_unit?: string; interval_count?: number };
    pricing_scheme?: { fixed_price?: { value?: string } };
  }>;
}

/** What the REGULAR cycle costs, as the wire carries it. */
function regularPriceOf(plan: PlanWire): string | undefined {
  return (plan.billing_cycles ?? []).find(
    (cycle) => cycle.tenure_type === "REGULAR",
  )?.pricing_scheme?.fixed_price?.value;
}

/** The billing terms a subscriber would actually be charged on, flattened so
 *  a difference reads as one line rather than a nested diff. */
function termsOf(
  plan: PlanWire,
): Array<{ tenure_type?: string; total_cycles?: number; interval: string }> {
  return (plan.billing_cycles ?? []).map((cycle) => ({
    tenure_type: cycle.tenure_type,
    total_cycles: cycle.total_cycles,
    interval: `${cycle.frequency?.interval_unit} x ${cycle.frequency?.interval_count}`,
  }));
}

/** PayPal's plain approved test card, as the vault tests send it. */
const PLAIN_CARD = {
  number: "4012888888881881",
  expiry: "2030-01",
  name: "Ada Lovelace",
};

/** Save a card in the vault: the 3-hour window, and a deletable resource. */
async function vaultCard(requestId: string): Promise<Response> {
  return route.POST(
    mockRequest("POST", "v3/vault/payment-tokens", {
      requestId,
      body: { payment_source: { card: PLAIN_CARD } },
    }),
  );
}

/** Age every cached entry, the way the clock would. */
function ageCacheBy(ms: number): void {
  for (const entry of globals.__paypalEmulatorIdempotencyCache?.values() ??
    []) {
    entry.storedAt -= ms;
  }
}

describe("PayPal-Request-Id replay", () => {
  it("answers a retry with this row's replay status and the same resource, creating nothing", async () => {
    const first = await createOrder({ requestId: "req-create-1" });
    expect(first.status).toBe(201);
    const original = (await first.json()) as { id: string };

    const replay = await createOrder({ requestId: "req-create-1" });
    // 200, not 201: nothing was created this time. Orders v2 documents that
    // 200 as "a successful response to an idempotent request".
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    const replayed = (await replay.json()) as { id: string };
    // The SAME order, not a second one with a new id.
    expect(replayed.id).toBe(original.id);

    // And nothing new landed in the store.
    const orders = (await store.getSyncedPayments()).filter(
      (p) => p.amount === 25,
    );
    expect(orders).toHaveLength(1);
  });

  it("stops replaying once PayPal's six-hour window has passed", async () => {
    const first = await createOrder({ requestId: "req-ttl" });
    const original = (await first.json()) as { id: string };

    // Age the cached entry past the window, the way six hours would.
    const cache = globals.__paypalEmulatorIdempotencyCache;
    const key = cache?.keys().next().value;
    const entry = key ? cache?.get(key) : undefined;
    expect(entry).toBeDefined();
    if (entry) entry.storedAt -= 6 * 60 * 60 * 1000 + 1000;

    const stale = await createOrder({ requestId: "req-ttl" });
    // Re-executed: a retry after the window is a new request, as at PayPal.
    expect(stale.status).toBe(201);
    expect(stale.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
    expect(((await stale.json()) as { id: string }).id).not.toBe(original.id);
    // The expired entry was dropped rather than left to grow.
    expect(cache?.size).toBe(1);
  });

  it("marks only the replay, never the original", async () => {
    const first = await createOrder({ requestId: "req-create-2" });
    expect(first.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
    const replay = await createOrder({ requestId: "req-create-2" });
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
  });

  it("creates a second resource for a DIFFERENT request id", async () => {
    const first = await createOrder({ requestId: "req-create-3a" });
    const second = await createOrder({ requestId: "req-create-3b" });
    const a = (await first.json()) as { id: string };
    const b = (await second.json()) as { id: string };
    expect(a.id).not.toBe(b.id);
  });

  it("does not cache anything when no request id is sent", async () => {
    const first = await createOrder();
    const second = await createOrder();
    const a = (await first.json()) as { id: string };
    const b = (await second.json()) as { id: string };
    expect(a.id).not.toBe(b.id);
    expect(
      second.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
  });

  it("scopes the key per method and path, like PayPal", async () => {
    const id = await approvedOrder();
    const capture = await route.POST(
      mockRequest("POST", `v2/checkout/orders/${id}/capture`, {
        requestId: "shared-id",
      }),
    );
    expect(capture.status).toBe(201);

    // The same id on a DIFFERENT endpoint is a different request.
    const create = await createOrder({ requestId: "shared-id" });
    expect(create.status).toBe(201);
    expect(
      create.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
  });

  it("replays a 204 without a body, so the response stays valid", async () => {
    const id = await approvedOrder();
    expect(
      (
        await route.POST(
          mockRequest("POST", `v2/checkout/orders/${id}/capture`),
        )
      ).status,
    ).toBe(201);

    const path = `v2/payments/captures/CAP-${id.slice(4)}/refund`;
    const first = await route.POST(
      mockRequest("POST", path, { requestId: "req-refund-204" }),
    );
    expect(first.status).toBe(201);

    // A subscription action answers 204 — cache and replay it bodiless.
    const planlessSub = await route.POST(
      mockRequest("POST", "v1/billing/subscriptions", {
        body: { plan_id: "P-ANY" },
      }),
    );
    const { id: subId } = (await planlessSub.json()) as { id: string };
    const cancelPath = `v1/billing/subscriptions/${subId}/cancel`;
    const cancelled = await route.POST(
      mockRequest("POST", cancelPath, {
        requestId: "req-cancel-204",
        body: { reason: "test" },
      }),
    );
    expect(cancelled.status).toBe(204);

    const replay = await route.POST(
      mockRequest("POST", cancelPath, {
        requestId: "req-cancel-204",
        body: { reason: "test" },
      }),
    );
    expect(replay.status).toBe(204);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    expect(await replay.text()).toBe("");
  });

  it("caches a business 4xx, so a replayed refusal is the same refusal", async () => {
    // Capturing an unapproved order is a 422 — a definitive outcome.
    const created = await createOrder();
    const { id } = (await created.json()) as { id: string };
    const path = `v2/checkout/orders/${id}/capture`;

    const first = await route.POST(
      mockRequest("POST", path, { requestId: "req-422" }),
    );
    expect(first.status).toBe(422);

    const replay = await route.POST(
      mockRequest("POST", path, { requestId: "req-422" }),
    );
    expect(replay.status).toBe(422);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
  });

  it("never caches a 429 — the retry must re-execute and succeed", async () => {
    // Magic .29: the first capture rate-limits, the retry captures.
    const created = await route.POST(
      mockRequest("POST", "v2/checkout/orders", {
        body: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "11.29" } },
          ],
        },
      }),
    );
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await route.GET(
          mockRequest("GET", `approve?token=${id}`, { bearer: null }),
        )
      ).status,
    ).toBe(200);

    const path = `v2/checkout/orders/${id}/capture`;
    const limited = await route.POST(
      mockRequest("POST", path, { requestId: "req-429" }),
    );
    expect(limited.status).toBe(429);

    // Same request id, and it must NOT replay the 429.
    const retry = await route.POST(
      mockRequest("POST", path, { requestId: "req-429" }),
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
    expect((await store.getOrderById(id))?.status).toBe("COMPLETED");
  });

  it("never caches a 5xx — the retry must re-execute and succeed", async () => {
    // Magic .59: the first capture 500s, the retry captures.
    const created = await route.POST(
      mockRequest("POST", "v2/checkout/orders", {
        body: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "11.59" } },
          ],
        },
      }),
    );
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await route.GET(
          mockRequest("GET", `approve?token=${id}`, { bearer: null }),
        )
      ).status,
    ).toBe(200);

    const path = `v2/checkout/orders/${id}/capture`;
    expect(
      (await route.POST(mockRequest("POST", path, { requestId: "req-500" })))
        .status,
    ).toBe(500);
    const retry = await route.POST(
      mockRequest("POST", path, { requestId: "req-500" }),
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
  });

  it("authenticates before replaying, and never caches the 401", async () => {
    const unauthenticated = await createOrder({
      requestId: "req-401",
      bearer: null,
    });
    expect(unauthenticated.status).toBe(401);
    // Nothing was cached under that id …
    expect(globals.__paypalEmulatorIdempotencyCache?.size ?? 0).toBe(0);

    // … so the retry an SDK makes after refreshing its token — carrying the
    // SAME request id — is executed rather than answered with the refusal.
    const authenticated = await createOrder({ requestId: "req-401" });
    expect(authenticated.status).toBe(201);
  });

  it("refuses a replay presented without a bearer token", async () => {
    expect((await createOrder({ requestId: "req-gate" })).status).toBe(201);
    const anonymousReplay = await createOrder({
      requestId: "req-gate",
      bearer: null,
    });
    // A replay is still an API call: PayPal authenticates every one of them.
    expect(anonymousReplay.status).toBe(401);
    expect(
      anonymousReplay.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
  });

  it("does not replay a GET, which has nothing to duplicate", async () => {
    const id = await approvedOrder();
    const first = await route.GET(
      mockRequest("GET", `v2/checkout/orders/${id}`, { requestId: "req-get" }),
    );
    expect(first.status).toBe(200);
    const second = await route.GET(
      mockRequest("GET", `v2/checkout/orders/${id}`, { requestId: "req-get" }),
    );
    expect(
      second.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
  });

  it("bounds the cache, evicting the oldest entry first", async () => {
    // 500 is the ceiling; push past it and the earliest key is dropped.
    for (let i = 0; i < 502; i++) {
      await createOrder({ requestId: `req-bound-${i}` });
    }
    expect(globals.__paypalEmulatorIdempotencyCache?.size).toBe(500);

    // The evicted id re-executes …
    const evicted = await createOrder({ requestId: "req-bound-0" });
    expect(
      evicted.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
    // … while a surviving one still replays.
    const kept = await createOrder({ requestId: "req-bound-501" });
    expect(kept.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
  });

  it("collapses two concurrent duplicate POSTs into one execution: one resource, one webhook, one 201, one replay", async () => {
    const id = await approvedOrder();
    const path = `v2/checkout/orders/${id}/capture`;

    // Fire both at once, before either can write the cache: the case the cache
    // alone cannot catch, and the whole point of the in-flight reservation.
    const [a, b] = await Promise.all([
      route.POST(mockRequest("POST", path, { requestId: "req-concurrent-ok" })),
      route.POST(mockRequest("POST", path, { requestId: "req-concurrent-ok" })),
    ]);

    // One executed (201 Created), the other awaited it and replayed the result
    // (200, the create-replay status), exactly as a sequential retry does.
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const created = a.status === 201 ? a : b;
    const replay = a.status === 200 ? a : b;
    expect(
      created.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");

    // The same capture on both sides, never a second one.
    const createdBody = (await created.json()) as { id: string };
    const replayBody = (await replay.json()) as { id: string };
    expect(replayBody.id).toBe(createdBody.id);

    // And exactly ONE PAYMENT.CAPTURE.COMPLETED fired for this order, not two:
    // a duplicate execution would have fired a second. A webhook is
    // fire-and-forget, so wait for it rather than assume it has landed. The
    // capture id is derived from the order (ORD-X to CAP-X), the id PayPal's
    // capture webhook carries in resource.id.
    const captureId = `CAP-${id.slice(4)}`;
    await vi.waitFor(
      async () => {
        const fired = (await webhooks.getEvents()).filter(
          (event) =>
            event.type === "PAYMENT.CAPTURE.COMPLETED" &&
            event.resourceId === captureId,
        );
        expect(fired).toHaveLength(1);
      },
      { timeout: 2_000, interval: 20 },
    );

    // The reservation is gone once both have settled.
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);
  });

  it("boundary, first of two concurrent duplicates 5xx: the reservation is released so the duplicate re-executes instead of replaying the failure", async () => {
    // Magic .59: the first capture 500s, the retry succeeds.
    const created = await route.POST(
      mockRequest("POST", "v2/checkout/orders", {
        body: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "11.59" } },
          ],
        },
      }),
    );
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await route.GET(
          mockRequest("GET", `approve?token=${id}`, { bearer: null }),
        )
      ).status,
    ).toBe(200);

    const path = `v2/checkout/orders/${id}/capture`;
    const [a, b] = await Promise.all([
      route.POST(
        mockRequest("POST", path, { requestId: "req-concurrent-500" }),
      ),
      route.POST(
        mockRequest("POST", path, { requestId: "req-concurrent-500" }),
      ),
    ]);

    // The first 500s and releases its reservation; the duplicate re-executes
    // rather than replaying the failure, and its retry captures (201). A
    // replayed 500 would have been the bug.
    expect([a.status, b.status].sort()).toEqual([201, 500]);
    const succeeded = a.status === 201 ? a : b;
    // Re-executed, not replayed: no replay marker on the success.
    expect(
      succeeded.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();

    // Nothing left holding the key, and the 500 was never cached: only the
    // re-executed success is, so a later retry replays that success.
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);
    const later = await route.POST(
      mockRequest("POST", path, { requestId: "req-concurrent-500" }),
    );
    expect(later.status).toBe(200);
    expect(later.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
  });

  it("boundary, a 500 leaves the key unreserved: a later request with the same id is answered, never left hanging", async () => {
    // Magic .59 is the emulator's "the handler failed" surface: routerAnswer
    // turns a handler throw into this 500, so it is the release path a failed
    // execution normally takes. The throw that escapes handle() altogether has
    // its own test below. The risk being guarded is a reservation that never
    // settles, which would hang every later request for this id.
    const created = await route.POST(
      mockRequest("POST", "v2/checkout/orders", {
        body: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "12.59" } },
          ],
        },
      }),
    );
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await route.GET(
          mockRequest("GET", `approve?token=${id}`, { bearer: null }),
        )
      ).status,
    ).toBe(200);

    const path = `v2/checkout/orders/${id}/capture`;
    const failed = await route.POST(
      mockRequest("POST", path, { requestId: "req-throw" }),
    );
    expect(failed.status).toBe(500);
    // The finally released the reservation: nothing is left holding the key.
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);

    // A later request with the SAME id is answered rather than blocked on a
    // reservation that never settled. That this await resolves at all is the
    // "not a hang" guarantee.
    const retry = await route.POST(
      mockRequest("POST", path, { requestId: "req-throw" }),
    );
    expect(retry.status).toBe(201);
    expect(retry.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
  });

  it("boundary, three concurrent duplicates whose first attempt 5xx: exactly one retry runs, not one per waiter", async () => {
    // Two duplicates were the easy case. With three, the first attempt's 500
    // wakes BOTH waiters at once: one of them retries, and the other has to
    // see that retry rather than start a second one. A waiter that reserved
    // without looking again answered [201, 201, 500] here, which is two
    // captures of one order.
    const created = await route.POST(
      mockRequest("POST", "v2/checkout/orders", {
        body: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "13.59" } },
          ],
        },
      }),
    );
    const { id } = (await created.json()) as { id: string };
    expect(
      (
        await route.GET(
          mockRequest("GET", `approve?token=${id}`, { bearer: null }),
        )
      ).status,
    ).toBe(200);

    const path = `v2/checkout/orders/${id}/capture`;
    const answers = await Promise.all(
      [0, 1, 2].map(() =>
        route.POST(mockRequest("POST", path, { requestId: "req-three-way" })),
      ),
    );

    // One 500 (the attempt the magic amount fails), one 201 (the single
    // retry), one 200 (the other waiter replaying that retry).
    expect(answers.map((res) => res.status).sort()).toEqual([200, 201, 500]);
    const replayed = answers.filter(
      (res) => res.headers.get("x-paypal-emulator-idempotent-replay") === "1",
    );
    expect(replayed).toHaveLength(1);

    // One capture happened, so one webhook fired. Two would mean the money
    // moved twice for one request id.
    const captureId = `CAP-${id.slice(4)}`;
    await vi.waitFor(
      async () => {
        const fired = (await webhooks.getEvents()).filter(
          (event) =>
            event.type === "PAYMENT.CAPTURE.COMPLETED" &&
            event.resourceId === captureId,
        );
        expect(fired).toHaveLength(1);
      },
      { timeout: 2_000, interval: 20 },
    );
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);
  });

  it("boundary, concurrent duplicates of a body that will not parse: both re-execute, as a sequential duplicate does", async () => {
    // A 400 MALFORMED_REQUEST_JSON creates nothing and is never cached, so a
    // sequential retry re-executes. A concurrent duplicate has to agree: it
    // must not be handed the first attempt's 400 marked as a replay, or the
    // same request would be answered two different ways depending on timing.
    const malformed = (): Request =>
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "paypal-request-id": "req-concurrent-malformed",
        },
        body: "{ not json",
      });

    const [a, b] = await Promise.all([
      route.POST(malformed()),
      route.POST(malformed()),
    ]);
    expect([a.status, b.status]).toEqual([400, 400]);
    expect(a.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
    expect(b.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();

    // And the sequential duplicate answers identically: no cached 400, no
    // replay marker.
    const later = await route.POST(malformed());
    expect(later.status).toBe(400);
    expect(later.headers.get("x-paypal-emulator-idempotent-replay")).toBeNull();
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);
  });

  it("boundary, a throw that escapes the handler: the reservation is released, so the same id is not hung by it", async () => {
    // The one body read that is NOT wrapped: readBody parses a form-encoded
    // token exchange with `await req.text()` outside any try, so a request
    // stream that errors throws straight out of handle(). Nothing catches it,
    // and nothing should: the guarantee under test is that the finally still
    // settles and releases, because a reservation left behind by a throw
    // would hang every later token exchange carrying this id.
    const erroring = (): Request => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("the client went away mid-body"));
        },
      });
      const init: Omit<RequestInit, "method"> & { duplex: "half" } = {
        headers: {
          // The token endpoint takes Basic, not Bearer: it is where a bearer
          // comes from. Offline the pair is not checked, only its shape.
          authorization: `Basic ${btoa("client:secret")}`,
          "content-type": "application/x-www-form-urlencoded",
          "paypal-request-id": "req-escaping-throw",
        },
        body,
        duplex: "half",
      };
      return loopbackRequest("/api/mock/v1/oauth2/token", "POST", init);
    };

    const wellFormed = (): Request =>
      loopbackRequest("/api/mock/v1/oauth2/token", "POST", {
        headers: {
          authorization: `Basic ${btoa("client:secret")}`,
          "content-type": "application/x-www-form-urlencoded",
          "paypal-request-id": "req-escaping-throw",
        },
        body: "grant_type=client_credentials",
      });

    // The duplicate is fired in the same tick, so it reaches the reservation
    // the throwing request took and waits on it. That is what makes this a
    // test of the settle and not just of the release: a finally that deleted
    // the key without settling would leave this promise pending for ever, and
    // the case would fail by timing out rather than by assertion.
    const [thrown, waiter] = await Promise.allSettled([
      route.POST(erroring()),
      route.POST(wellFormed()),
    ]);
    expect(thrown.status).toBe("rejected");
    expect(waiter.status).toBe("fulfilled");
    if (waiter.status !== "fulfilled") return;
    // Re-executed rather than handed the throw: a token, and no replay mark.
    expect(waiter.value.status).toBe(200);
    expect(
      waiter.value.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
    expect(globals.__paypalEmulatorIdempotencyInflight?.size ?? 0).toBe(0);

    // And the id is not poisoned for later callers either: this one replays
    // the waiter's token, which is what a cached success is supposed to do.
    const later = await route.POST(wellFormed());
    expect(later.status).toBe(200);
    expect(later.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
  });

  it("shows the resource as it is NOW: a create replayed after approval reads APPROVED", async () => {
    // The decision this table exists for. PayPal's idempotency guideline:
    // "PayPal provides the status of a request at the current time and not
    // the status of the original request" — so the replay is not a recording
    // of the 201, it is the order as it stands.
    const first = await createOrder({ requestId: "req-now" });
    expect(first.status).toBe(201);
    const original = (await first.json()) as OrderWire;
    expect(original.status).toBe("CREATED");

    await approve(original.id);

    const replay = await createOrder({ requestId: "req-now" });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    const replayed = (await replay.json()) as OrderWire;
    expect(replayed.id).toBe(original.id);
    // The frozen 201 said CREATED. The resource says APPROVED.
    expect(replayed.status).toBe("APPROVED");
  });

  it("replays a capture as its row's 200, with the capture's state as it is now", async () => {
    const id = await approvedOrder();
    const path = `v2/checkout/orders/${id}/capture`;
    const captured = await route.POST(
      mockRequest("POST", path, { requestId: "req-capture-now" }),
    );
    expect(captured.status).toBe(201);
    expect(captureStatusOf((await captured.json()) as OrderWire)).toBe(
      "COMPLETED",
    );

    // Refund it, so the capture's state has genuinely moved on.
    const refunded = await route.POST(
      mockRequest("POST", `v2/payments/captures/CAP-${id.slice(4)}/refund`),
    );
    expect(refunded.status).toBe(201);

    const replay = await route.POST(
      mockRequest("POST", path, { requestId: "req-capture-now" }),
    );
    // 200: the status Orders v2 documents for an idempotent capture, and the
    // one e2e/failure-simulation.spec.ts asserts over HTTP.
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    expect(captureStatusOf((await replay.json()) as OrderWire)).toBe(
      "REFUNDED",
    );
  });

  it("replays a plan create as the plan stands now, declared cycles included", async () => {
    // The plan row re-reads like every other resource create, because the
    // create stores the billing_cycles it validated and the read answers
    // those (issue #370). Before that it was frozen: the read rebuilt the
    // cycles from PayPal Emulator's flattened columns, so a re-read would have
    // answered billing terms the create never did.
    const product = await route.POST(
      mockRequest("POST", "v1/catalogs/products", {
        body: { name: "Replay plan product", type: "SERVICE" },
      }),
    );
    expect(product.status).toBe(201);
    const { id: productId } = (await product.json()) as { id: string };

    const body = {
      product_id: productId,
      name: "Replay plan",
      billing_cycles: [
        {
          tenure_type: "TRIAL",
          sequence: 1,
          total_cycles: 2,
          frequency: { interval_unit: "WEEK", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { currency_code: "USD", value: "0.00" },
          },
        },
        {
          tenure_type: "REGULAR",
          sequence: 2,
          total_cycles: 12,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { currency_code: "USD", value: "10.00" },
          },
        },
      ],
      payment_preferences: { auto_bill_outstanding: true },
    };

    // The cycles are the representation's, so the create and the replay
    // both ask for it: a minimal plan carries none (#847).
    const created = await route.POST(
      mockRequest("POST", "v1/billing/plans", {
        requestId: "req-plan-cycles",
        body,
        prefer: "return=representation",
      }),
    );
    expect(created.status).toBe(201);
    const original = (await created.json()) as PlanWire;
    expect(termsOf(original)).toEqual([
      { tenure_type: "TRIAL", total_cycles: 2, interval: "WEEK x 1" },
      { tenure_type: "REGULAR", total_cycles: 12, interval: "MONTH x 1" },
    ]);

    // Move the resource on, so the replay below can only pass by re-reading
    // it: a frozen body would still quote the 10.00 the create answered.
    const repriced = await route.POST(
      mockRequest(
        "POST",
        `v1/billing/plans/${original.id}/update-pricing-schemes`,
        {
          body: {
            pricing_schemes: [
              {
                billing_cycle_sequence: 2,
                pricing_scheme: {
                  fixed_price: { currency_code: "USD", value: "15.00" },
                },
              },
            ],
          },
        },
      ),
    );
    expect(repriced.status).toBe(204);
    expect(regularPriceOf(original)).toBe("10.00");

    const replay = await route.POST(
      mockRequest("POST", "v1/billing/plans", {
        requestId: "req-plan-cycles",
        body,
        prefer: "return=representation",
      }),
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    const replayed = (await replay.json()) as PlanWire;
    expect(replayed.id).toBe(original.id);
    // The terms the caller declared, unchanged by the replay, at the price
    // the plan bills at now.
    expect(termsOf(replayed)).toEqual(termsOf(original));
    expect(regularPriceOf(replayed)).toBe("15.00");
  });

  it("boundary, a 204 PATCH: the replay is bodiless, and its status is not rewritten", async () => {
    // PATCH is in IDEMPOTENT_METHODS and had no replay test of any kind. Its
    // row says 204 with no body, so there is nothing to re-render and nothing
    // to rewrite: a 204 that replayed as a 200 would be a body-less 200.
    const created = await createOrder();
    const { id } = (await created.json()) as { id: string };
    const operations = [
      {
        op: "replace",
        path: "/purchase_units/@reference_id=='default'/amount",
        value: { currency_code: "USD", value: "30.00" },
      },
    ];
    const path = `v2/checkout/orders/${id}`;
    const patched = await route.PATCH(
      mockRequest("PATCH", path, { requestId: "req-patch", body: operations }),
    );
    expect(patched.status).toBe(204);

    const replay = await route.PATCH(
      mockRequest("PATCH", path, { requestId: "req-patch", body: operations }),
    );
    expect(replay.status).toBe(204);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    expect(await replay.text()).toBe("");
    // Replayed, not re-applied: the amount moved once.
    expect((await store.getOrderById(id))?.amount).toBe(30);
  });

  it("boundary, retention is per API: a 3-hour vault entry expires while a 6-hour order entry still replays", async () => {
    // Payment Tokens v3 states "The server stores keys for 3 hours", which is
    // SHORTER than the emulator's old single window — so PayPal Emulator used to
    // replay a vault create PayPal would already have forgotten.
    const order = await createOrder({ requestId: "req-window-order" });
    expect(order.status).toBe(201);
    const saved = await vaultCard("req-window-vault");
    expect(saved.status).toBe(201);
    const savedToken = (await saved.json()) as { id: string };

    // Four hours: past the vault's three, well inside Orders v2's six.
    ageCacheBy(4 * 60 * 60 * 1000);

    const vaultRetry = await vaultCard("req-window-vault");
    expect(vaultRetry.status).toBe(201);
    expect(
      vaultRetry.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();
    // Re-executed, so a second token: the id the caller gets is a new one.
    expect(((await vaultRetry.json()) as { id: string }).id).not.toBe(
      savedToken.id,
    );

    const orderReplay = await createOrder({ requestId: "req-window-order" });
    expect(orderReplay.status).toBe(200);
    expect(orderReplay.headers.get("x-paypal-emulator-idempotent-replay")).toBe(
      "1",
    );
  });

  it("boundary, the resource is gone at replay time: the original response is the fallback", async () => {
    // Deleted, or reset away with the store. The request did happen, so the
    // documented answer is the original body rather than a 404 for a call
    // that succeeded.
    const saved = await vaultCard("req-gone");
    expect(saved.status).toBe(201);
    const { id } = (await saved.json()) as { id: string };

    const deleted = await route.DELETE(
      mockRequest("DELETE", `v3/vault/payment-tokens/${id}`),
    );
    expect(deleted.status).toBe(204);
    expect(
      (await route.GET(mockRequest("GET", `v3/vault/payment-tokens/${id}`)))
        .status,
    ).toBe(404);

    const replay = await vaultCard("req-gone");
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    // The frozen body, not a 404 and not a second token.
    expect(((await replay.json()) as { id: string }).id).toBe(id);
  });

  it("boundary, the re-read THROWS at replay time: the frozen body answers rather than an HTML 500", async () => {
    // A read during a store reset, a locked libsql file, or a stored row that
    // no longer parses is a THROW, not a 404, so the gone-resource fallback
    // above never sees it. Both replayResponse call sites run before handle's
    // try, so an uncaught one rejects straight out of the route and Next
    // serves its HTML error page: the #180 failure mode, on a request that
    // already succeeded once.
    const saved = await vaultCard("req-throw");
    expect(saved.status).toBe(201);
    const { id } = (await saved.json()) as { id: string };

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    readFault.armed = true;
    try {
      const replay = await vaultCard("req-throw");
      expect(replay.status).toBe(200);
      expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe(
        "1",
      );
      // The frozen body, not a 500 and not a second token.
      const replayed = (await replay.json()) as { id: string };
      expect(replayed.id).toBe(id);
      // Degraded but handled, so the reason reaches the log rather than being
      // swallowed: an operator has to be able to see the store failed.
      expect(
        warn.mock.calls
          .flat()
          .some(
            (arg) => arg instanceof Error && arg.message === readFault.message,
          ),
      ).toBe(true);
    } finally {
      readFault.armed = false;
      warn.mockRestore();
    }
  });

  it("boundary, a sequential replay re-executes nothing: one capture, one webhook", async () => {
    const id = await approvedOrder();
    const path = `v2/checkout/orders/${id}/capture`;
    expect(
      (await route.POST(mockRequest("POST", path, { requestId: "req-once" })))
        .status,
    ).toBe(201);

    const replay = await route.POST(
      mockRequest("POST", path, { requestId: "req-once" }),
    );
    // A re-execution would have answered 422 ORDER_ALREADY_CAPTURED.
    expect(replay.status).toBe(200);
    expect(captureStatusOf((await replay.json()) as OrderWire)).toBe(
      "COMPLETED",
    );

    // And one PAYMENT.CAPTURE.COMPLETED for this order, never two. The
    // webhook is fire-and-forget, so wait for it rather than assume it landed.
    const captureId = `CAP-${id.slice(4)}`;
    await vi.waitFor(
      async () => {
        const fired = (await webhooks.getEvents()).filter(
          (event) =>
            event.type === "PAYMENT.CAPTURE.COMPLETED" &&
            event.resourceId === captureId,
        );
        expect(fired).toHaveLength(1);
      },
      { timeout: 2_000, interval: 20 },
    );
  });
});

describe("Prefer on a replay (#847)", () => {
  // Measured on sandbox 2026-10-09: a replay answers the shape the REPLAY
  // asks for, whatever the original asked for.
  it("happy path: a minimal create replayed with return=representation answers the whole order", async () => {
    const created = await createOrder({ requestId: "req-prefer-up" });
    expect(created.status).toBe(201);
    const original = (await created.json()) as Record<string, unknown>;
    expect(Object.keys(original).sort()).toEqual(["id", "links", "status"]);

    const replay = await createOrder({
      requestId: "req-prefer-up",
      prefer: "return=representation",
    });
    expect(replay.status).toBe(200);
    const replayed = (await replay.json()) as Record<string, unknown>;
    expect(replayed.id).toBe(original.id);
    expect(replayed.purchase_units).toBeDefined();
    expect(replayed.intent).toBe("CAPTURE");
  });

  it("boundary: a full create replayed with no Prefer answers id, status and links", async () => {
    const created = await createOrder({
      requestId: "req-prefer-down",
      prefer: "return=representation",
    });
    expect(
      ((await created.json()) as Record<string, unknown>).purchase_units,
    ).toBeDefined();

    const replay = await createOrder({ requestId: "req-prefer-down" });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    expect(Object.keys(await replay.json()).sort()).toEqual([
      "id",
      "links",
      "status",
    ]);
  });

  it("boundary: a replay with a Prefer Orders v2 refuses is that 400, and the id still replays after", async () => {
    const created = await createOrder({ requestId: "req-prefer-bad" });
    const { id } = (await created.json()) as { id: string };

    const refused = await createOrder({
      requestId: "req-prefer-bad",
      prefer: "return=bogus",
    });
    expect(refused.status).toBe(400);
    expect(
      refused.headers.get("x-paypal-emulator-idempotent-replay"),
    ).toBeNull();

    // The refusal was not cached over the order the id already names.
    const replay = await createOrder({ requestId: "req-prefer-bad" });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { id: string }).id).toBe(id);
  });

  /** A card AUTHORIZE order's authorization, authorized in the create. */
  async function cardAuthorization(): Promise<string> {
    const created = await createOrder({
      body: {
        ...ORDER_BODY,
        intent: "AUTHORIZE",
        payment_source: {
          card: { number: "4012888888881881", expiry: "2030-12" },
        },
      },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    return `AUTH-${id.slice(4)}`;
  }

  it("happy path: a void replayed with return=representation answers 200 with the VOIDED authorization", async () => {
    const authId = await cardAuthorization();
    const path = `v2/payments/authorizations/${authId}/void`;
    const first = await route.POST(
      mockRequest("POST", path, { requestId: "req-void-up" }),
    );
    expect(first.status).toBe(204);

    const replay = await route.POST(
      mockRequest("POST", path, {
        requestId: "req-void-up",
        prefer: "return=representation",
      }),
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-paypal-emulator-idempotent-replay")).toBe("1");
    const body = (await replay.json()) as {
      id: string;
      status: string;
      links: Array<{ rel: string }>;
    };
    expect(body.id).toBe(authId);
    expect(body.status).toBe("VOIDED");
    expect(body.links.map((link) => link.rel)).toEqual(["self"]);
  });

  it("boundary: a void replayed with no Prefer answers 204 with no body", async () => {
    const authId = await cardAuthorization();
    const path = `v2/payments/authorizations/${authId}/void`;
    await route.POST(
      mockRequest("POST", path, {
        requestId: "req-void-down",
        prefer: "return=representation",
      }),
    );
    const replay = await route.POST(
      mockRequest("POST", path, { requestId: "req-void-down" }),
    );
    expect(replay.status).toBe(204);
    expect(await replay.text()).toBe("");
  });
});

describe("the emulator route's other gates", () => {
  it("refuses a cross-origin drive-by with a 403", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          origin: "https://evil.example.com",
        },
        body: JSON.stringify(ORDER_BODY),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_FORBIDDEN_ORIGIN",
    });
  });

  it("refuses a body that does not declare application/json", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v2/checkout/orders", "POST", {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify(ORDER_BODY),
      }),
    );
    expect(res.status).toBe(415);
    const refusal = (await res.json()) as { name: string };
    expect(refusal.name).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("reads the form-encoded OAuth body, the one exception", async () => {
    const res = await route.POST(
      loopbackRequest("/api/mock/v1/oauth2/token", "POST", {
        headers: {
          authorization: `Basic ${Buffer.from("id:secret").toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      }),
    );
    expect(res.status).toBe(200);
    const minted = (await res.json()) as { access_token: string };
    expect(minted.access_token).toMatch(/^A21AA-OFFLINE-/);
  });

  it("answers OPTIONS with a bare 204 and no CORS headers", () => {
    const res = route.OPTIONS(
      loopbackRequest("/api/mock/v2/checkout/orders", "OPTIONS", {
        headers: {
          origin: "https://evil.example.com",
          "access-control-request-method": "POST",
        },
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
