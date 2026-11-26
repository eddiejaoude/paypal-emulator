/**
 * #49's emulator surfaces, driven through `handleEmulatorRequest` exactly as
 * an HTTP client reaches them, against a real SQLite file in a temp dir:
 *
 *   • GET /v1/reporting/balances       — derived from stored payments, so it
 *                                        never disagrees with the rows on the
 *                                        Payments page
 *   • PATCH /v1/notifications/webhooks/{id} — a JSON Patch, id-preserving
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

  it("applies `add` on /url and /event_types as a replace, keeping the id", async () => {
    // MEASURED credentialed on 2026-10-02 (#692, three probe rounds, the
    // same answer every round): sandbox answers both `200` with the value
    // applied, although PayPal's description says the route supports only
    // `replace`. An `add` of an unknown top-level member is dropped, so
    // beside a real change it is still a 200.
    const created = await endpoint();
    const path = ["v1", "notifications", "webhooks", created.id];

    const url = await call("PATCH", path, [
      { op: "add", path: "/url", value: "https://added.example.com/x" },
      { op: "add", path: "/nope", value: "dropped" },
    ]);
    expect(url.status).toBe(200);
    expect(url.body).toMatchObject({
      id: created.id,
      url: "https://added.example.com/x",
    });

    const events = await call("PATCH", path, [
      {
        op: "add",
        path: "/event_types",
        value: [{ name: "CHECKOUT.ORDER.APPROVED" }],
      },
    ]);
    expect(events.status).toBe(200);
    expect(events.body).toMatchObject({
      id: created.id,
      event_types: [{ name: "CHECKOUT.ORDER.APPROVED" }],
    });

    const stored = (await store.getSyncedWebhookEndpoints()).find(
      (e) => e.id === created.id,
    );
    expect(stored?.url).toBe("https://added.example.com/x");
    expect(stored?.events).toEqual(["CHECKOUT.ORDER.APPROVED"]);
  });

  it("boundary, answers the five rows #692 measured exactly as sandbox does", async () => {
    // MEASURED credentialed on 2026-10-01 (#613's probe) and again on
    // 2026-10-02 (#692, three probe rounds, the same answer every round).
    // Three envelopes, and a client reads each differently:
    //   • the legacy INVALID_WEBHOOK_PATCH_REQUEST, code in `name` and
    //     `details[]` empty, for a member that cannot be applied;
    //   • INVALID_REQUEST MALFORMED_REQUEST_JSON at the member's `op`, no
    //     `value` echoed and `links: []`, the deserializer's refusal;
    //   • VALIDATION_ERROR, prose issues on a slash-less `field`, for a
    //     value sandbox will not store.
    const created = await endpoint();
    const url = "https://example.com/x";
    const legacy = {
      name: "INVALID_WEBHOOK_PATCH_REQUEST",
      message: "The patch request is malformed",
      details: [],
      links: [],
    };
    for (const [operations, expected] of [
      // Not a JSON Pointer, which this route used to call FIELD_NOT_PATCHABLE.
      [[{ op: "replace", path: "url", value: url }], legacy],
      // A pointer the endpoint does not have.
      [[{ op: "replace", path: "/nope", value: "x" }], legacy],
      [
        [{ op: 42, path: "/url", value: url }],
        {
          name: "INVALID_REQUEST",
          details: [
            {
              field: "/0/op",
              location: "body",
              issue: "MALFORMED_REQUEST_JSON",
              description: "The request JSON is not well formed.",
            },
          ],
          links: [],
        },
      ],
      [
        [{ op: "replace", path: "/url", value: 42 }],
        {
          name: "VALIDATION_ERROR",
          message: "Invalid data provided",
          details: [
            {
              field: "url",
              location: "body",
              issue: "Not a valid webhook URL",
            },
          ],
          links: [],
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
      // Equality on `details`, which toMatchObject does not give: the op row
      // must echo no `value`, and sandbox sends none.
      expect(res.body, JSON.stringify(operations)).toHaveProperty(
        "details",
        expected.details,
      );
    }
    // The fifth row, `add`, is the 200 in the case above.
    const stored = await store.getSyncedWebhookEndpoints();
    expect(stored.find((e) => e.id === created.id)?.url).toBe(
      "https://patch-me.example.com/hooks",
    );
  });

  it("boundary, answers /id, /event_types, a no-change and the rule order as sandbox does", async () => {
    // MEASURED credentialed on 2026-10-02 (#692): the rows the issue asked
    // to be measured before pinning (`/id`, a bad `/event_types`), plus the
    // readings that fix the ORDER of the four rules. Every member is
    // deserialized before any is applied, the members are applied in order,
    // the result is validated, and only then compared with what is stored.
    const created = await endpoint();
    const url = "https://example.com/x";
    const malformed = { name: "INVALID_WEBHOOK_PATCH_REQUEST", details: [] };
    const noChange = { name: "WEBHOOK_PATCH_REQUEST_NO_CHANGE", details: [] };
    const validation = (
      ...details: Array<[field: string, issue: string]>
    ): Record<string, unknown> => ({
      name: "VALIDATION_ERROR",
      details: details.map(([field, issue]) => ({
        field,
        location: "body",
        issue,
      })),
    });
    const blankName: Array<[string, string]> = [
      ["event_types[0].name", "Not a valid event name"],
      ["event_types[0].name", "Required field cannot be blank"],
    ];
    const deserializer = (field: string): Record<string, unknown> => ({
      name: "INVALID_REQUEST",
      details: [{ field, issue: "MALFORMED_REQUEST_JSON" }],
      links: [],
    });
    for (const [operations, expected] of [
      // The id is read, never written.
      [[{ op: "replace", path: "/id", value: "WH-X" }], noChange],
      [[{ op: "replace", path: "/id", value: 42 }], noChange],
      [[{ op: "replace", path: "/id", value: {} }], malformed],
      // A value that is already stored, and an add that is dropped.
      [
        [
          {
            op: "replace",
            path: "/url",
            value: "https://patch-me.example.com/hooks",
          },
        ],
        noChange,
      ],
      [[{ op: "add", path: "/nope", value: "x" }], noChange],
      // `/event_types`: anything but a list of objects cannot be read; an
      // empty list or a nameless entry is a validation answer.
      [[{ op: "replace", path: "/event_types", value: 42 }], malformed],
      [[{ op: "replace", path: "/event_types", value: "X" }], malformed],
      [[{ op: "replace", path: "/event_types", value: [42] }], malformed],
      [
        [{ op: "replace", path: "/event_types", value: [{ name: {} }] }],
        malformed,
      ],
      [
        [{ op: "replace", path: "/event_types", value: [] }],
        validation(["event_types", "Minimum one event is required"]),
      ],
      [
        [{ op: "replace", path: "/event_types", value: [{}] }],
        validation(...blankName),
      ],
      [
        [{ op: "replace", path: "/event_types", value: [{ name: null }] }],
        validation(...blankName),
      ],
      [
        [{ op: "replace", path: "/event_types", value: [{ name: 42 }] }],
        validation(["event_types[0].name", "Not a valid event name"]),
      ],
      // `/url`: a scalar is validated as the url it is not, a blank one is
      // blank as well, and `null` or no value at all cannot be applied.
      [
        [{ op: "replace", path: "/url", value: true }],
        validation(["url", "Not a valid webhook URL"]),
      ],
      [
        [{ op: "replace", path: "/url", value: "   " }],
        validation(
          ["url", "Required field cannot be blank"],
          ["url", "Not a valid webhook URL"],
        ),
      ],
      [[{ op: "replace", path: "/url", value: null }], malformed],
      [[{ op: "replace", path: "/url" }], malformed],
      [[{ op: "replace", path: "/url", value: { a: 1 } }], malformed],
      // Pointers that are not one member deep cannot be applied.
      [[{ op: "add", path: "/url/x", value: "x" }], malformed],
      [[{ op: "add", path: "nope", value: "x" }], malformed],
      [[{ op: "add", path: "/nope", value: null }], malformed],
      // Order: application failures answer ahead of validation, both
      // validation failures are reported, `event_types` first.
      [
        [
          { op: "replace", path: "/url", value: 42 },
          { op: "replace", path: "/nope", value: "x" },
        ],
        malformed,
      ],
      [
        [
          { op: "replace", path: "/url", value: "nope" },
          { op: "replace", path: "/event_types", value: [] },
        ],
        validation(
          ["event_types", "Minimum one event is required"],
          ["url", "Not a valid webhook URL"],
        ),
      ],
      // Order: the deserializer reads every member first, `op` ahead of
      // `path` within one. Any string outside the six RFC 6902 names is
      // the same refusal as a number.
      [[{ op: "banana", path: "/url", value: url }], deserializer("/0/op")],
      [[{ op: "Replace", path: "/url", value: url }], deserializer("/0/op")],
      [
        [
          { op: "replace", path: "/nope", value: "x" },
          { op: 42, path: "/url", value: url },
        ],
        deserializer("/1/op"),
      ],
      [[{ op: 42, path: {}, value: url }], deserializer("/0/op")],
      // NOT what sandbox answers: removing `/url` or `/event_types` is a
      // 500 INTERNAL_SERVICE_ERROR there, a fault this route answers with
      // the nearest 4xx instead (#760, WEBHOOK_PATCH_FAULTS_NOT_COPIED in
      // lib/emulator/compatibility-matrix.ts).
      [
        [{ op: "remove", path: "/url" }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "op", issue: "INVALID_PATCH_OPERATION" }],
        },
      ],
      [
        [{ op: "remove", path: "/event_types" }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "op", issue: "INVALID_PATCH_OPERATION" }],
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
    const stored = (await store.getSyncedWebhookEndpoints()).find(
      (e) => e.id === created.id,
    );
    expect(stored?.url).toBe("https://patch-me.example.com/hooks");
    expect(stored?.events).toEqual([
      "PAYMENT.CAPTURE.COMPLETED",
      "CHECKOUT.ORDER.APPROVED",
    ]);
  });

  it("applies pointers into /event_types, and `test`, `move` and `copy`, as JSON Patch does", async () => {
    // MEASURED credentialed on 2026-10-02 (#692's probe, recorded on #760):
    // sandbox applies the patch to the endpoint's own JSON as RFC 6902, so
    // `add /event_types/-` appends and `replace /event_types/0/name`
    // renames, both 200. The other pointers and operations below follow
    // from the same RFC rather than from their own probe row: inferred.
    const names = async (
      operations: readonly unknown[],
    ): Promise<readonly string[]> => {
      const created = await endpoint();
      const res = await call(
        "PATCH",
        ["v1", "notifications", "webhooks", created.id],
        operations,
      );
      expect(res.status, JSON.stringify(operations)).toBe(200);
      const body = res.body as {
        id: string;
        event_types: Array<{ name: string }>;
      };
      expect(body.id).toBe(created.id);
      const stored = (await store.getSyncedWebhookEndpoints()).find(
        (e) => e.id === created.id,
      );
      const sent = body.event_types.map((entry) => entry.name);
      // The caller's next list agrees with what it was just handed.
      expect(stored?.events).toEqual(sent);
      return sent;
    };
    const completed = "PAYMENT.CAPTURE.COMPLETED";
    const approved = "CHECKOUT.ORDER.APPROVED";
    const refunded = "PAYMENT.CAPTURE.REFUNDED";
    const denied = "PAYMENT.CAPTURE.DENIED";

    for (const [operations, expected] of [
      // Measured.
      [
        [{ op: "add", path: "/event_types/-", value: { name: refunded } }],
        [completed, approved, refunded],
      ],
      [
        [{ op: "replace", path: "/event_types/0/name", value: denied }],
        [denied, approved],
      ],
      // Inferred from RFC 6902: an index inserts, replaces or removes one
      // entry, and the index one past the end is an append.
      [
        [{ op: "add", path: "/event_types/0", value: { name: refunded } }],
        [refunded, completed, approved],
      ],
      [
        [{ op: "add", path: "/event_types/2", value: { name: refunded } }],
        [completed, approved, refunded],
      ],
      [
        [{ op: "replace", path: "/event_types/1", value: { name: denied } }],
        [completed, denied],
      ],
      [[{ op: "remove", path: "/event_types/0" }], [approved]],
      [
        [{ op: "add", path: "/event_types/1/name", value: denied }],
        [completed, denied],
      ],
      // `test` passes on an equal value, and the patch goes on.
      [
        [
          { op: "test", path: "/event_types/0/name", value: completed },
          { op: "remove", path: "/event_types/1" },
        ],
        [completed],
      ],
      // `move` removes then adds, `copy` adds a copy.
      [
        [{ op: "move", from: "/event_types/0", path: "/event_types/-" }],
        [approved, completed],
      ],
      [
        [
          {
            op: "copy",
            from: "/event_types/1/name",
            path: "/event_types/0/name",
          },
        ],
        [approved, approved],
      ],
      // A `copy` of an entry onto its own index is an `add` there, which
      // inserts a second copy rather than changing nothing.
      [
        [{ op: "copy", from: "/event_types/0", path: "/event_types/0" }],
        [completed, completed, approved],
      ],
    ] as const) {
      expect(await names(operations), JSON.stringify(operations)).toEqual(
        expected,
      );
    }
  });

  it("boundary, answers `remove`, `test`, `move`, `copy`, a missing `op` and bad sub-pointers as sandbox does", async () => {
    // MEASURED credentialed on 2026-10-02 (#692's probe, one or two rounds a
    // row, recorded on #760) unless the row says inferred. Each used to be
    // the gate's `/0/op MISSING_REQUIRED_PARAMETER` (no `op`) or this
    // route's `op INVALID_PATCH_OPERATION` (the four operations).
    const created = await endpoint();
    const url = "https://example.com/x";
    const malformed = {
      name: "INVALID_WEBHOOK_PATCH_REQUEST",
      message: "The patch request is malformed",
      details: [],
      links: [],
    };
    const noChange = { name: "WEBHOOK_PATCH_REQUEST_NO_CHANGE", details: [] };
    const fault = {
      name: "INVALID_REQUEST",
      details: [{ field: "op", issue: "INVALID_PATCH_OPERATION" }],
    };
    for (const [operations, expected] of [
      // A member with no `op` reaches the handler, and is the legacy
      // refusal rather than the gate's MISSING_REQUIRED_PARAMETER.
      [[{ path: "/url", value: url }], malformed],
      // Inferred: it is applied in member order like any other failure.
      [
        [
          { op: "replace", path: "/url", value: url },
          { path: "/url", value: url },
        ],
        malformed,
      ],
      // `remove`: the id is dropped like a replace of it, a pointer the
      // endpoint does not have cannot be removed.
      [[{ op: "remove", path: "/id" }], noChange],
      [[{ op: "remove", path: "/nope" }], malformed],
      // `test` of a value that is not the stored one fails the patch.
      [[{ op: "test", path: "/url", value: url }], malformed],
      // `move` and `copy` of /url onto itself change nothing.
      [[{ op: "move", from: "/url", path: "/url" }], noChange],
      [[{ op: "copy", from: "/url", path: "/url" }], noChange],
      // Inferred, the same `test` on its own when it passes: nothing changed.
      [
        [
          {
            op: "test",
            path: "/url",
            value: "https://patch-me.example.com/hooks",
          },
        ],
        noChange,
      ],
      // Inferred: a `move` of any pointer onto itself changes nothing.
      [
        [{ op: "move", from: "/event_types/0", path: "/event_types/0" }],
        noChange,
      ],
      // Inferred from RFC 6902: indexes past the end, an index that is not
      // a plain number, `-` anywhere but an `add`, and a member of an
      // entry other than `name` cannot be applied.
      [
        [{ op: "replace", path: "/event_types/2", value: { name: "X" } }],
        malformed,
      ],
      [
        [{ op: "add", path: "/event_types/3", value: { name: "X" } }],
        malformed,
      ],
      [
        [{ op: "add", path: "/event_types/01", value: { name: "X" } }],
        malformed,
      ],
      [
        [{ op: "add", path: "/event_types/-1", value: { name: "X" } }],
        malformed,
      ],
      [
        [{ op: "replace", path: "/event_types/-", value: { name: "X" } }],
        malformed,
      ],
      [[{ op: "remove", path: "/event_types/2" }], malformed],
      [[{ op: "replace", path: "/event_types/2/name", value: "X" }], malformed],
      [
        [{ op: "add", path: "/event_types/0/description", value: "X" }],
        malformed,
      ],
      [[{ op: "add", path: "/event_types/0/name/x", value: "X" }], malformed],
      // An entry or a name that cannot be read, as on `/event_types` itself.
      [[{ op: "add", path: "/event_types/-", value: 42 }], malformed],
      [
        [{ op: "add", path: "/event_types/-", value: [{ name: "X" }] }],
        malformed,
      ],
      [[{ op: "add", path: "/event_types/-", value: null }], malformed],
      [[{ op: "replace", path: "/event_types/0/name", value: {} }], malformed],
      // Inferred: values that are read, then refused by validation.
      [
        [{ op: "replace", path: "/event_types/0/name", value: 42 }],
        {
          name: "VALIDATION_ERROR",
          details: [
            {
              field: "event_types[0].name",
              location: "body",
              issue: "Not a valid event name",
            },
          ],
        },
      ],
      [
        [
          { op: "remove", path: "/event_types/1" },
          { op: "remove", path: "/event_types/0" },
        ],
        {
          name: "VALIDATION_ERROR",
          details: [
            {
              field: "event_types",
              location: "body",
              issue: "Minimum one event is required",
            },
          ],
        },
      ],
      // Inferred: `test` of a pointer that is not there, and `move` and
      // `copy` with no readable `from`, or into their own child.
      [[{ op: "test", path: "/nope", value: "x" }], malformed],
      [[{ op: "test", path: "/url" }], malformed],
      [[{ op: "move", path: "/url" }], malformed],
      [[{ op: "copy", from: 42, path: "/url" }], malformed],
      [[{ op: "copy", from: "/nope", path: "/url" }], malformed],
      [
        [{ op: "move", from: "/event_types", path: "/event_types/0" }],
        malformed,
      ],
      // Inferred: a move off /url removes it, so it answers the fault the
      // measured remove rows in the case above answer.
      [[{ op: "move", from: "/url", path: "/nope" }], fault],
      // A JSON Patch is atomic: a failed `test` after a real change writes
      // nothing.
      [
        [
          { op: "replace", path: "/url", value: url },
          { op: "test", path: "/url", value: "https://other.example.com" },
        ],
        malformed,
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
    const stored = (await store.getSyncedWebhookEndpoints()).find(
      (e) => e.id === created.id,
    );
    expect(stored?.url).toBe("https://patch-me.example.com/hooks");
    expect(stored?.events).toEqual([
      "PAYMENT.CAPTURE.COMPLETED",
      "CHECKOUT.ORDER.APPROVED",
    ]);
  });

  it("boundary, keeps the differences it records instead of copying sandbox's faults", async () => {
    // Each patch row is MEASURED at sandbox (#692's probe, recorded on #760)
    // and deliberately not copied: WEBHOOK_PATCH_FAULTS_NOT_COPIED and
    // WEBHOOK_PATCH_HTTP_LOCALHOST in lib/emulator/compatibility-matrix.ts
    // say why. The create row at the end is inferred from the patch's.
    const created = await endpoint();
    const path = ["v1", "notifications", "webhooks", created.id];

    // Sandbox: a plain-text 500 NullPointerException.
    const nullEntry = await call("PATCH", path, [
      { op: "replace", path: "/event_types", value: [null] },
    ]);
    expect(nullEntry.status).toBe(400);
    expect(nullEntry.body).toMatchObject({
      name: "INVALID_WEBHOOK_PATCH_REQUEST",
    });

    // Sandbox: a 406 with an empty body, from its gateway.
    const script = await call("PATCH", path, [
      { op: "replace", path: "/url", value: "javascript:alert(1)" },
    ]);
    expect(script.status).toBe(400);
    expect(script.body).toMatchObject({
      name: "VALIDATION_ERROR",
      details: [{ field: "url", issue: "Not a valid webhook URL" }],
    });

    // Sandbox: stores the url and then answers 404 INVALID_RESOURCE_ID.
    const withId = await call("PATCH", path, [
      { op: "replace", path: "/url", value: "https://moved.example.com/x" },
      { op: "replace", path: "/id", value: "WH-X" },
    ]);
    expect(withId.status).toBe(200);
    expect(withId.body).toMatchObject({
      id: created.id,
      url: "https://moved.example.com/x",
    });

    // Sandbox: 400 VALIDATION_ERROR `url` "Not a valid webhook URL". The
    // create route accepts http for localhost work, so the patch does too.
    const plain = await call("PATCH", path, [
      { op: "replace", path: "/url", value: "http://localhost:4000/hooks" },
    ]);
    expect(plain.status).toBe(200);
    expect(plain.body).toMatchObject({ url: "http://localhost:4000/hooks" });

    // The create, whose sandbox answer is inferred from the patch's
    // (WEBHOOK_CREATE_HTTP_LOCALHOST).
    const httpCreate = await call("POST", ["v1", "notifications", "webhooks"], {
      url: "http://localhost:4000/created",
      event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
    });
    expect(httpCreate.status).toBe(201);
    expect(httpCreate.body).toMatchObject({
      url: "http://localhost:4000/created",
    });
  });

  it("boundary, keeps accepting an event name sandbox refuses, on the patch and the create", async () => {
    // The patch row is MEASURED at sandbox (#692's probe, recorded on #760):
    // `NOT.A.REAL.EVENT` is 400 VALIDATION_ERROR `event_types[0].name` "Not
    // a valid event name". The create row is inferred from the patch's. #760
    // chose to record both as differences rather than refuse on a list
    // nobody has measured sandbox against: WEBHOOK_PATCH_ANY_EVENT_NAME and
    // WEBHOOK_CREATE_ANY_EVENT_NAME in lib/emulator/compatibility-matrix.ts.
    // #1146 owns the refusal. Beside the measured name: a typo of a real
    // one, and a real PayPal name PayPal Emulator never emits (it is not in
    // WEBHOOK_EVENTS; CHECKOUT.ORDER.PROCESSED is the Orders v1 and
    // marketplaces name), which a refusal on PayPal Emulator's own list would
    // wrongly turn away.
    const names = [
      "NOT.A.REAL.EVENT",
      "PAYMENT.CAPTURE.COMPLETE",
      "CHECKOUT.ORDER.PROCESSED",
    ];
    const created = await endpoint();

    const patched = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [
        {
          op: "replace",
          path: "/event_types",
          value: names.map((name) => ({ name })),
        },
      ],
    );
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({
      event_types: names.map((name) => ({ name })),
    });

    const url = "https://unknown-names.example.com/hooks";
    const fresh = await call("POST", ["v1", "notifications", "webhooks"], {
      url,
      event_types: names.map((name) => ({ name })),
    });
    expect(fresh.status).toBe(201);
    expect(fresh.body).toMatchObject({
      event_types: names.map((name) => ({ name })),
    });

    // Both are stored, not only echoed.
    const stored = await store.getSyncedWebhookEndpoints();
    expect(stored.find((row) => row.id === created.id)?.events).toEqual(names);
    expect(stored.find((row) => row.url === url)?.events).toEqual(names);

    // The edge of the difference on the patch: a blank name is still
    // refused, as sandbox refuses it, so there "any name" stops at a
    // non-blank one.
    const blank = await call(
      "PATCH",
      ["v1", "notifications", "webhooks", created.id],
      [{ op: "replace", path: "/event_types", value: [{ name: " " }] }],
    );
    expect(blank.status).toBe(400);
    expect(blank.body).toMatchObject({
      name: "VALIDATION_ERROR",
      details: [
        { field: "event_types[0].name", issue: "Not a valid event name" },
        {
          field: "event_types[0].name",
          issue: "Required field cannot be blank",
        },
      ],
    });

    // The create has no blank check of its own (WEBHOOK_CREATE_ANY_EVENT_NAME
    // says so): a name of only spaces is stored as given.
    const spacesUrl = "https://blank-name.example.com/hooks";
    const spaces = await call("POST", ["v1", "notifications", "webhooks"], {
      url: spacesUrl,
      event_types: [{ name: " " }],
    });
    expect(spaces.status).toBe(201);
    const afterSpaces = await store.getSyncedWebhookEndpoints();
    expect(afterSpaces.find((row) => row.url === spacesUrl)?.events).toEqual([
      " ",
    ]);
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
    //     `/0/path`, MALFORMED_REQUEST_JSON, the deserializer's answer, with
    //     `links: []` (#692 observed the empty `links`).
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
          links: [],
        },
      ],
      [
        [{ op: "replace", path: ["/url"], value: url }],
        {
          name: "INVALID_REQUEST",
          details: [{ field: "/0/path", issue: "MALFORMED_REQUEST_JSON" }],
          links: [],
        },
      ],
      // The structure check runs across every member before any is
      // applied, so a structure after a valid replace still answers first,
      // at its own index. Member 0 is measured; `/1/path` is the handler's
      // inference from the deserializer-layer reading (#613), and #692
      // measured the same for `op` at `/1/op`.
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
      // An empty string is a string, but not a pointer the endpoint has:
      // the legacy answer too (#692, measured).
      [[{ op: "replace", path: "", value: url }], legacy],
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
    // Ends a token rather than issuing one, though its path starts with the
    // exchange's (#1024). PayPal's error answer would otherwise parse as an
    // exchange row in the inspector.
    await apiLog.addApiLog({
      id: "req-terminate",
      method: "POST",
      path: "/v1/oauth2/token/terminate",
      status: 400,
      durationMs: 20,
      target: "sandbox",
      requestHeaders: {},
      requestBody: "token=••••••••",
      responseBody: JSON.stringify({ error: "invalid_request" }),
      createdAt: "2026-03-17T11:00:00.000Z",
    });
    // An exchange a client sent with a query string still counts.
    await apiLog.addApiLog({
      id: "req-token-query",
      method: "POST",
      path: "/v1/oauth2/token?grant_type=client_credentials",
      status: 200,
      durationMs: 20,
      target: "sandbox",
      requestHeaders: {},
      requestBody: "",
      responseBody: JSON.stringify({ app_id: "APP-QUERY", expires_in: 100 }),
      createdAt: "2026-03-17T08:30:00.000Z",
    });

    const logs = await apiLog.getTokenExchangeLogs(10);
    expect(logs.map((l) => l.id)).toEqual([
      "req-token-new",
      "req-token-old",
      "req-token-query",
    ]);

    const exchanges = await inspector.recentTokenExchanges(10);
    expect(exchanges.map((e) => e.appId)).toEqual([
      "APP-NEW",
      "APP-OLD",
      "APP-QUERY",
    ]);
  });
});
