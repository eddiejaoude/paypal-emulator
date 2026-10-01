/**
 * #49's emulator surfaces, driven through `handleEmulatorRequest` exactly as
 * an HTTP client reaches them, against a real SQLite file in a temp dir:
 *
 *   • GET /v1/reporting/balances       — derived from stored payments, so it
 *                                        never disagrees with the rows on the
 *                                        Payments page
 *   • PATCH /v1/notifications/webhooks/{id} — replace-only, id-preserving
 *
 * The token inspector's log query rides along here because it reads the same
 * api_logs table the recording proxy writes.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as ApiLogModule from "@/lib/api-log-store";
import type * as TokenInspectorModule from "@/lib/token-inspector";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import type { UnkeyedTransaction } from "@/lib/payment-key";
import { withRowKey } from "@/lib/payment-key";
import type { PaymentTransaction, WebhookEndpoint } from "@/types";
import { at } from "../support/at";

tempDataDir("online-tooling-emulator", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let apiLog: typeof ApiLogModule;
let inspector: typeof TokenInspectorModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  apiLog = await import("@/lib/api-log-store");
  inspector = await import("@/lib/token-inspector");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

/**
 * `payload` takes an ARRAY as well as an object because the webhook PATCH
 * route's body is a JSON-patch array, and the router's parameter is the
 * parsed JSON body whatever shape it came in. One narrowing here rather than
 * a cast at every array call site, the same shape
 * tests/unit/emulator-tracking.test.ts uses for the same router. `readonly`
 * so an `as const` table of cases can be passed straight in: nothing
 * downstream writes to the body.
 */
function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> | readonly unknown[] = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload as Record<string, unknown>,
    query,
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

let txnSeq = 0;

/**
 * A reporting row with a REAL row key — minted by lib/payment-key.ts, the
 * only supported way to key one, so the store writes it exactly as a sync
 * would. Each row gets its own transaction_id so the three balance rows stay
 * three rows rather than collapsing into one key.
 */
function txn(overrides: Partial<UnkeyedTransaction> = {}): PaymentTransaction {
  txnSeq += 1;
  return withRowKey({
    kind: "transaction",
    transactionId: `TXN-${String(txnSeq).padStart(2, "0")}`,
    eventCode: "T0006",
    status: "COMPLETED",
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-03-17T10:00:00.000Z",
    ...overrides,
  });
}

describe("GET /v1/reporting/balances", () => {
  it("derives a per-currency balance from the stored payments", async () => {
    await store.replacePayments(
      [
        txn({ amount: 100, currency: "USD" }),
        txn({ amount: 50, currency: "USD" }),
        txn({ amount: 40, currency: "EUR" }),
      ],
      "reporting",
      ["reporting"],
    );

    const res = await call("GET", ["v1", "reporting", "balances"]);
    expect(res.status).toBe(200);
    const balances = (res.body as { balances: Array<Record<string, unknown>> })
      .balances;

    const usd = balances.find((b) => b.currency === "USD");
    const eur = balances.find((b) => b.currency === "EUR");
    // net = gross (150) with no refunds or fees; a two-decimal string, as
    // PayPal reports money.
    expect((usd?.total_balance as { value: string }).value).toBe("150.00");
    expect((eur?.total_balance as { value: string }).value).toBe("40.00");
    // Exactly one currency is primary, and it is the busiest (ordered by gross).
    expect(usd?.primary).toBe(true);
    expect(eur?.primary).toBe(false);
    // Nothing is withheld offline, so available equals total.
    expect((usd?.available_balance as { value: string }).value).toBe("150.00");
    expect((usd?.withheld_balance as { value: string }).value).toBe("0.00");
  });

  it("narrows to a requested currency, and reports none when it holds none", async () => {
    await store.replacePayments(
      [txn({ amount: 100, currency: "USD" })],
      "reporting",
      ["reporting"],
    );

    const usd = await call(
      "GET",
      ["v1", "reporting", "balances"],
      {},
      new URLSearchParams({ currency_code: "USD" }),
    );
    expect((usd.body as { balances: unknown[] }).balances).toHaveLength(1);

    const gbp = await call(
      "GET",
      ["v1", "reporting", "balances"],
      {},
      new URLSearchParams({ currency_code: "GBP" }),
    );
    // An account holding nothing in a currency gets an empty list, not a 404.
    expect((gbp.body as { balances: unknown[] }).balances).toHaveLength(0);
  });

  it("reports a zero balance rather than an empty list when nothing is stored", async () => {
    await store.replacePayments([], "reporting", ["reporting"]);
    const res = await call("GET", ["v1", "reporting", "balances"]);
    const balances = (res.body as { balances: Array<{ currency: string }> })
      .balances;
    expect(balances).toHaveLength(1);
    expect(at(balances, 0).currency).toBe("USD");
  });
});

describe("PATCH /v1/notifications/webhooks/{id}", () => {
  /**
   * A registered endpoint, reduced to the one field every case below reads:
   * its id. `Pick` rather than the whole `WebhookEndpoint`, because the
   * create 201 is not one. `buildWebhookEndpoint` (lib/emulator/wire.ts)
   * renames `events` to PayPal's own `event_types` and reshapes it from
   * `string[]` into `{ name, description? }` objects, and it puts no
   * `createdAt` on the wire at all: the `create_time` note above that
   * function says why withholding that one is deliberate. So a helper typed
   * `WebhookEndpoint` would let a case read an `events` array and a
   * `createdAt` the body does not carry. The id is the field both shapes
   * share, and it is the id the store wrote, which is what lets a case find
   * the row again through `getSyncedWebhookEndpoints()`.
   */
  async function endpoint(): Promise<Pick<WebhookEndpoint, "id">> {
    const created = await call("POST", ["v1", "notifications", "webhooks"], {
      url: "https://patch-me.example.com/hooks",
      event_types: [
        { name: "PAYMENT.CAPTURE.COMPLETED" },
        { name: "CHECKOUT.ORDER.APPROVED" },
      ],
    });
    // Status before body, as the per-currency balances case does at line 107.
    // It is that one case, not a rule this file keeps: the balance reads
    // below it narrow `.body` with no status check at all. A refused fixture
    // would otherwise leave `id` undefined and fail every case on the PATCH
    // with a 404, rather than here at the create.
    expect(created.status).toBe(201);
    return created.body as Pick<WebhookEndpoint, "id">;
  }

  it("replaces the event types in place, keeping the id", async () => {
    const created = await endpoint();

    const patched = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [
        {
          op: "replace",
          path: "/event_types",
          value: [{ name: "CHECKOUT.ORDER.APPROVED" }],
        },
      ],
    );
    expect(patched.status).toBe(200);
    const b = patched.body as {
      id: string;
      event_types: Array<{ name: string }>;
    };
    expect(b.id).toBe(created.id);
    expect(b.event_types).toEqual([
      {
        name: "CHECKOUT.ORDER.APPROVED",
        description: "A buyer approved a checkout order",
      },
    ]);

    // The stored endpoint agrees — a caller's next list sees the new state.
    const list = await store.getSyncedWebhookEndpoints();
    const stored = list.find((e) => e.id === created.id);
    expect(stored?.events).toEqual(["CHECKOUT.ORDER.APPROVED"]);
  });

  it("replaces the url", async () => {
    const created = await endpoint();
    const patched = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "replace", path: "/url", value: "https://moved.example.com/x" }],
    );
    expect((patched.body as { url: string }).url).toBe(
      "https://moved.example.com/x",
    );
  });

  it("refuses a non-replace op, an unpatchable field, and a bad url", async () => {
    const created = await endpoint();

    const wrongOp = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "add", path: "/event_types", value: [] }],
    );
    expect(wrongOp.status).toBe(400);
    expect(
      at((wrongOp.body as { details: Array<{ issue: string }> }).details, 0)
        .issue,
    ).toBe("INVALID_PATCH_OPERATION");

    const wrongField = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "replace", path: "/id", value: "WH-X" }],
    );
    expect(wrongField.status).toBe(400);
    expect(
      at((wrongField.body as { details: Array<{ issue: string }> }).details, 0)
        .issue,
    ).toBe("FIELD_NOT_PATCHABLE");

    const badUrl = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "replace", path: "/url", value: "javascript:alert(1)" }],
    );
    expect(badUrl.status).toBe(400);
  });

  it("boundary, refuses an empty patch with PayPal's own name, and 404s an unknown id", async () => {
    const created = await endpoint();
    // One of two patch routes in the emulator that refuse a no-op, and the
    // reason the three that accept one (plans, subscriptions, products) did
    // not take this rule with them. The other is the tracker patch
    // (`handlePatchTracker` in lib/emulator/handlers/tracking.ts, #433),
    // which sandbox refuses `[]` with `/op` MISSING_REQUIRED_PARAMETER.
    //
    // MEASURED (#418, credentialed, three probe rounds): the STATUS and the
    // CODE. Sandbox answers `[]` here `400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`
    // and answers the other three `204 No Content`.
    //
    // The ENVELOPE, inferred when #418 landed from this family's own 404
    // (#218 B.2), and observed by #613's probe in all three rounds: the code
    // sits in `name` with an empty `details[]`, so a handler branches on
    // `name` here and on `details[].issue` elsewhere.
    const empty = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [],
    );
    expect(empty.status).toBe(400);
    expect(empty.body).toMatchObject({
      name: "WEBHOOK_PATCH_REQUEST_NO_CHANGE",
      details: [],
    });
    // The endpoint is untouched.
    const stored = await store.getSyncedWebhookEndpoints();
    expect(stored.find((e) => e.id === created.id)?.url).toBe(
      "https://patch-me.example.com/hooks",
    );

    const emptyEvents = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "replace", path: "/event_types", value: [] }],
    );
    expect(emptyEvents.status).toBe(400);

    const missing = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", "WH-NOT-A-THING"],
      [{ op: "replace", path: "/url", value: "https://x.example.com" }],
    );
    expect(missing.status).toBe(404);
  });

  it("boundary, refuses a `path` that is not a string as sandbox does, by its JSON type", async () => {
    // MEASURED credentialed on 2026-10-01 (#613, three probe rounds, the
    // same answer every round). This route no longer answers a wrong-typed
    // `path` with #418's `400 /0/path INVALID_PATCH_PATH`: it splits the
    // mistake by the JSON TYPE that was sent.
    //
    //   • a scalar or nothing at all (`42`, `true`, `null`, absent) is the
    //     LEGACY envelope, `400 INVALID_WEBHOOK_PATCH_REQUEST` with an empty
    //     `details[]`, so a client branches on `name` here;
    //   • a structure (`{}`, `["/url"]`) is `400 INVALID_REQUEST` at
    //     `/0/path`, MALFORMED_REQUEST_JSON, the deserializer's answer.
    //
    // A non-object MEMBER is unchanged, `/0 MALFORMED_REQUEST_JSON`, and is
    // held here so the split above cannot take it with it.
    const created = await endpoint();
    const url = "https://example.com/x";
    const legacy = { name: "INVALID_WEBHOOK_PATCH_REQUEST", details: [] };
    for (const [operations, expected] of [
      [[{ op: "replace", path: 42, value: url }], legacy],
      [[{ op: "replace", path: true, value: url }], legacy],
      [[{ op: "replace", path: null, value: url }], legacy],
      [[{ op: "replace", value: url }], legacy],
      // A JSON Patch is atomic: the valid first operation is not applied.
      [
        [
          { op: "replace", path: "/url", value: "https://example.com/y" },
          { op: "replace", path: 42, value: url },
        ],
        legacy,
      ],
      [
        [{ op: "replace", path: {}, value: url }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "/0/path", issue: "MALFORMED_REQUEST_JSON" }],
        },
      ],
      [
        [{ op: "replace", path: ["/url"], value: url }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "/0/path", issue: "MALFORMED_REQUEST_JSON" }],
        },
      ],
      // The structure check runs across every member before any is
      // applied, so a structure after a valid replace still answers first,
      // at its own index. Member 0 is measured; `/1/path` is the handler's
      // inference from the deserializer-layer reading (#613).
      [
        [
          { op: "replace", path: "/url", value: "https://example.com/y" },
          { op: "replace", path: {}, value: url },
        ],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "/1/path", issue: "MALFORMED_REQUEST_JSON" }],
        },
      ],
      // NOT measured: an empty string is a string, so it reaches the
      // unpatchable-field answer, and the detail names `path` rather than
      // sending `field: ""`. Sandbox's answer for a non-pointer string is
      // #692's to measure and replace.
      [
        [{ op: "replace", path: "", value: url }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "path", issue: "FIELD_NOT_PATCHABLE" }],
        },
      ],
      [
        ["not an object"],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "/0", issue: "MALFORMED_REQUEST_JSON" }],
        },
      ],
    ] as const) {
      const res = await call(
        "PATCH",
        ["v1", "notifications", "webhooks", created.id],
        operations,
      );
      expect(res.status, JSON.stringify(operations)).toBe(400);
      expect(res.body, JSON.stringify(operations)).toMatchObject(expected);
    }
    // None was applied.
    const stored = await store.getSyncedWebhookEndpoints();
    expect(stored.find((e) => e.id === created.id)?.url).toBe(
      "https://patch-me.example.com/hooks",
    );
  });
});

describe("the token-exchange log query", () => {
  it("returns only the oauth exchanges, newest first, and the inspector reads them", async () => {
    await apiLog.addApiLog({
      id: "req-order",
      method: "POST",
      path: "/v2/checkout/orders",
      status: 201,
      durationMs: 10,
      target: "sandbox",
      requestHeaders: {},
      requestBody: "{}",
      responseBody: "{}",
      createdAt: "2026-03-17T09:00:00.000Z",
    });
    await apiLog.addApiLog({
      id: "req-token-old",
      method: "POST",
      path: "/v1/oauth2/token",
      status: 200,
      durationMs: 20,
      target: "sandbox",
      requestHeaders: {},
      requestBody: "grant_type=client_credentials",
      responseBody: JSON.stringify({ app_id: "APP-OLD", expires_in: 100 }),
      createdAt: "2026-03-17T09:30:00.000Z",
    });
    await apiLog.addApiLog({
      id: "req-token-new",
      method: "POST",
      path: "/v1/oauth2/token",
      status: 200,
      durationMs: 20,
      target: "sandbox",
      requestHeaders: {},
      requestBody: "grant_type=client_credentials",
      responseBody: JSON.stringify({ app_id: "APP-NEW", expires_in: 100 }),
      createdAt: "2026-03-17T10:30:00.000Z",
    });

    const logs = await apiLog.getTokenExchangeLogs(10);
    expect(logs.map((l) => l.id)).toEqual(["req-token-new", "req-token-old"]);

    const exchanges = await inspector.recentTokenExchanges(10);
    expect(exchanges.map((e) => e.appId)).toEqual(["APP-NEW", "APP-OLD"]);
  });
});
