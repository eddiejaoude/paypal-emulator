/**
 * The dashboard's sandbox comparison (lib/emulator/contract-compare.ts, #358),
 * fed hand-built recordings: one sandbox answer and one emulator answer per
 * rule, shaped the way the recording proxy stores them.
 *
 * What is held here is what a developer reads off the page: which fields
 * differ once ids, timestamps, hosts and debug ids are normalised away, how
 * each is classified, and why a pair that cannot be compared is refused.
 */
import { describe, expect, it } from "vitest";
import {
  compareRecordings,
  fieldChanges,
  INTENTIONAL_DIFFERENCES,
  openApiSourceFor,
  operationRowFor,
  sandboxEligibility,
  STATUS_PATH,
  type Comparison,
  type RecordedAnswer,
} from "@/lib/emulator/contract-compare";
import {
  COMPATIBILITY_MATRIX,
  PAYPAL_EMULATOR_APPROVAL,
} from "@/lib/emulator/compatibility-matrix";
import upstream from "@/lib/emulator/openapi/specs/upstream.json";

function recording(
  target: "sandbox" | "emulator" | "cassette",
  method: string,
  path: string,
  status: number,
  body: unknown,
  requestBody = "",
): RecordedAnswer {
  return {
    method,
    path,
    status,
    target,
    requestBody,
    responseBody: body === null ? "" : JSON.stringify(body),
  };
}

function compared(
  sandbox: RecordedAnswer,
  emulator: RecordedAnswer,
): Comparison {
  const result = compareRecordings(sandbox, emulator);
  if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`);
  return result.comparison;
}

const SANDBOX_ORDER = {
  id: "1KN78152UX361932M",
  status: "APPROVED",
  intent: "CAPTURE",
  create_time: "2026-09-30T10:15:00Z",
  purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
  payer: { payer_id: "QYR5Z8XDVJNXQ" },
  links: [
    {
      href: "https://api.sandbox.paypal.com/v2/checkout/orders/1KN78152UX361932M",
      rel: "self",
      method: "GET",
    },
    {
      href: "https://www.sandbox.paypal.com/checkoutnow?token=1KN78152UX361932M",
      rel: "approve",
      method: "GET",
    },
  ],
};

const EMULATOR_ORDER = {
  id: "ORD-7Q2K9",
  status: "CREATED",
  intent: "CAPTURE",
  create_time: "2026-10-01T08:00:00.123Z",
  purchase_units: [{ amount: { currency_code: "USD", value: 42 } }],
  processing_instruction: "NO_INSTRUCTION",
  // Opposite order to sandbox's: links are keyed by rel, not position.
  links: [
    {
      href: "http://localhost:2999/approve?token=ORD-7Q2K9",
      rel: "approve",
      method: "GET",
    },
    {
      href: "http://localhost:2999/api/mock/v2/checkout/orders/ORD-7Q2K9",
      rel: "self",
      method: "GET",
    },
  ],
};

describe("fieldChanges", () => {
  it("reports added, removed, type-changed and value-changed fields after normalisation", () => {
    const changes = fieldChanges(
      { status: 200, body: SANDBOX_ORDER },
      { status: 200, body: EMULATOR_ORDER },
    );
    expect(changes).toEqual([
      {
        path: "status",
        change: "value-changed",
        sandbox: '"APPROVED"',
        emulator: '"CREATED"',
      },
      {
        path: "purchase_units[0].amount.value",
        change: "type-changed",
        sandbox: 'string: "42.00"',
        emulator: "number: 42",
      },
      {
        path: "payer",
        change: "removed",
        sandbox: "an object with 1 field",
        emulator: null,
      },
      {
        // A `token=` query value is masked by lib/scrub.ts on the way to the
        // page, normalised id or not: the path is what the reader compares.
        path: "links[rel=approve].href",
        change: "value-changed",
        sandbox: '"<host>/checkoutnow?[redacted]"',
        emulator: '"<host>/approve?[redacted]"',
      },
      {
        path: "processing_instruction",
        change: "added",
        sandbox: null,
        emulator: '"NO_INSTRUCTION"',
      },
    ]);
  });

  it("treats ids, timestamps, link hosts and debug ids as equal, and nothing else", () => {
    expect(
      fieldChanges(
        {
          status: 200,
          body: {
            id: "1KN78152UX361932M",
            update_time: "2026-09-30T10:15:00Z",
            debug_id: "f1a2b3c4d5e6",
            links: [
              {
                href: "https://api-m.sandbox.paypal.com/v1/billing/plans/P-5ML4271244454362WXNWU5NQ",
                rel: "self",
              },
            ],
          },
        },
        {
          status: 200,
          body: {
            id: "P-PAYPAL-EMULATOR-1",
            update_time: "2026-10-01T08:00:00+01:00",
            debug_id: "paypal-emulator-0001",
            links: [
              {
                href: "http://localhost:2999/api/mock/v1/billing/plans/P-PAYPAL-EMULATOR-1",
                rel: "self",
              },
            ],
          },
        },
      ),
    ).toEqual([]);
  });

  it("drops the recording proxy's prefix from a link it answered with (#1133)", () => {
    const link = (href: string) => ({ links: [{ href, rel: "self" }] });
    // A sandbox answer recorded before #1133 kept PayPal's host; an emulator
    // answer recorded since carries the proxy's base. Same path, same link.
    expect(
      fieldChanges(
        {
          status: 200,
          body: link(
            "https://api.sandbox.paypal.com/v2/checkout/orders/1KN78152UX361932M",
          ),
        },
        {
          status: 200,
          body: link(
            "http://localhost:2999/api/paypal/v2/checkout/orders/ORD-7Q2K9",
          ),
        },
      ),
    ).toEqual([]);
    // A prefix is dropped only as a whole segment: /api/paypalx is a path.
    expect(
      fieldChanges(
        {
          status: 200,
          body: link("https://api.sandbox.paypal.com/v2/checkout/orders"),
        },
        {
          status: 200,
          body: link("http://localhost:2999/api/paypalx/v2/checkout/orders"),
        },
      ),
    ).toEqual([
      {
        path: "links[rel=self].href",
        change: "value-changed",
        sandbox: '"<host>/v2/checkout/orders"',
        emulator: '"<host>/api/paypalx/v2/checkout/orders"',
      },
    ]);
  });

  it("reports the HTTP status first, and a list grown or shrunk by its element", () => {
    const changes = fieldChanges(
      { status: 200, body: { items: ["a", "b"] } },
      { status: 201, body: { items: ["a"] } },
    );
    expect(changes.map(({ path, change }) => `${path} ${change}`)).toEqual([
      `${STATUS_PATH} value-changed`,
      "items[1] removed",
    ]);
  });

  it("compares an empty body with an empty body as equal, and with JSON as a type change", () => {
    expect(
      fieldChanges({ status: 204, body: null }, { status: 204, body: null }),
    ).toEqual([]);
    expect(
      fieldChanges({ status: 204, body: null }, { status: 204, body: {} })[0]
        ?.change,
    ).toBe("type-changed");
  });

  it("compares a link whose path carries a malformed escape as recorded, without throwing", () => {
    const link = (href: string) => ({ links: [{ href, rel: "self" }] });
    expect(
      fieldChanges(
        {
          status: 200,
          body: link(
            "https://api.sandbox.paypal.com/v2/%zz/orders/1KN78152UX361932M",
          ),
        },
        {
          status: 200,
          body: link("http://localhost:2999/api/mock/v2/%zz/orders/ORD-7Q2K9"),
        },
      ),
    ).toEqual([]);
    expect(
      fieldChanges(
        { status: 200, body: link("https://api.sandbox.paypal.com/v2/%zz") },
        { status: 200, body: link("http://localhost:2999/api/mock/v2/%zy") },
      ),
    ).toEqual([
      {
        path: "links[rel=self].href",
        change: "value-changed",
        sandbox: '"<host>/v2/%zz"',
        emulator: '"<host>/v2/%zy"',
      },
    ]);
  });
});

/** A 400 deserialisation refusal on an order patch, as both surfaces send it. */
function patchRefusal(detail: Record<string, unknown>) {
  return {
    name: "INVALID_REQUEST",
    message:
      "Request is not well-formed, syntactically incorrect, or violates schema.",
    debug_id: "f1a2b3c4d5e6",
    details: [
      {
        field: "/0",
        issue: "MALFORMED_REQUEST_JSON",
        description: "The request JSON is not well formed.",
        ...detail,
      },
    ],
    links: [
      {
        href: "https://developer.paypal.com/api/rest/reference/orders/v2/errors/#MALFORMED_REQUEST_JSON",
        rel: "information_link",
        method: "GET",
      },
    ],
  };
}

const PATCH_BODY = JSON.stringify(["not an object"]);
const ORDER_PATCH = "/v2/checkout/orders/1KN78152UX361932M";
const EMULATOR_PATCH = "/v2/checkout/orders/ORD-7Q2K9";

describe("classification", () => {
  it("marks a difference known when a recorded entry describes its values", () => {
    const comparison = compared(
      recording(
        "sandbox",
        "PATCH",
        ORDER_PATCH,
        400,
        patchRefusal({}),
        PATCH_BODY,
      ),
      recording(
        "emulator",
        "PATCH",
        EMULATOR_PATCH,
        400,
        patchRefusal({ value: "not an object" }),
        PATCH_BODY,
      ),
    );
    expect(comparison.changes).toHaveLength(1);
    const [change] = comparison.changes;
    expect(change).toMatchObject({
      path: "details[0].value",
      change: "added",
      classification: "known",
    });
    expect(change?.record?.step).toBe(
      "patch an order with a member that is not an object",
    );
    expect(change?.reason).toContain("echoes the offending member");
  });

  it("never marks a difference known by its field name alone", () => {
    // Same operation, same projected field (keyPaths) as the recorded entry,
    // different values: the entry describes `details[].value`, this answer
    // adds `details[].hint`.
    const comparison = compared(
      recording(
        "sandbox",
        "PATCH",
        ORDER_PATCH,
        400,
        patchRefusal({}),
        PATCH_BODY,
      ),
      recording(
        "emulator",
        "PATCH",
        EMULATOR_PATCH,
        400,
        patchRefusal({ hint: "send an object" }),
        PATCH_BODY,
      ),
    );
    const [change] = comparison.changes;
    expect(change).toMatchObject({
      path: "details[0].hint",
      classification: "new",
    });
    // The recorded entry is shown beside it, so the reader sees what moved.
    expect(change?.recordedElsewhere?.entry.emulator).toBe(
      "only emulator: details[].value",
    );
  });

  it("never marks a change known by an entry whose lines do not list what it moves", () => {
    // The real `details[].value` entry describes this pair's key paths, so
    // the keyPaths drift IS known. A string turned number, and a list grown
    // by an element whose key paths both sides already carry, move nothing
    // that entry lists, so neither is known by it.
    const comparison = compared(
      recording(
        "sandbox",
        "PATCH",
        ORDER_PATCH,
        400,
        { ...patchRefusal({}), tags: ["a"] },
        PATCH_BODY,
      ),
      recording(
        "emulator",
        "PATCH",
        EMULATOR_PATCH,
        400,
        {
          ...patchRefusal({ value: "not an object" }),
          message: 42,
          tags: ["a", "b"],
        },
        PATCH_BODY,
      ),
    );
    const byPath = Object.fromEntries(
      comparison.changes.map((change) => [change.path, change]),
    );
    expect(byPath["details[0].value"]?.classification).toBe("known");
    expect(byPath.message).toMatchObject({
      change: "type-changed",
      classification: "new",
    });
    expect(byPath.message?.reason).toContain("changes none of them");
    expect(byPath.message?.record).toBeUndefined();
    expect(byPath["tags[1]"]).toMatchObject({
      change: "added",
      classification: "new",
    });
  });

  it("marks a documented decision only where the emulator sends the value the decision produces", () => {
    const documented = compared(
      recording("sandbox", "GET", ORDER_PATCH, 200, SANDBOX_ORDER),
      recording("emulator", "GET", EMULATOR_PATCH, 200, EMULATOR_ORDER),
    ).changes.find((change) => change.path === "links[rel=approve].href");
    expect(documented).toMatchObject({
      classification: "documented",
      reason: PAYPAL_EMULATOR_APPROVAL,
    });

    // The same field pointing anywhere else is not that decision.
    const elsewhere = compared(
      recording("sandbox", "GET", ORDER_PATCH, 200, SANDBOX_ORDER),
      recording("emulator", "GET", EMULATOR_PATCH, 200, {
        ...EMULATOR_ORDER,
        links: [
          {
            href: "http://localhost:2999/checkout/ORD-7Q2K9",
            rel: "approve",
            method: "GET",
          },
          EMULATOR_ORDER.links[1],
        ],
      }),
    ).changes.find((change) => change.path === "links[rel=approve].href");
    expect(elsewhere?.classification).toBe("new");
  });

  it("says evidence is unavailable on an operation no credentialed run compared", () => {
    const balances = (total: string, withheld: string) => ({
      balances: [
        {
          currency: "USD",
          total_balance: { currency_code: "USD", value: total },
          available_balance: { currency_code: "USD", value: total },
          withheld_balance: { currency_code: "USD", value: withheld },
        },
      ],
    });
    const comparison = compared(
      recording(
        "sandbox",
        "GET",
        "/v1/reporting/balances",
        200,
        balances("100.00", "12.00"),
      ),
      recording(
        "emulator",
        "GET",
        "/v1/reporting/balances",
        200,
        balances("42.00", "0.00"),
      ),
    );
    const byPath = Object.fromEntries(
      comparison.changes.map((change) => [change.path, change.classification]),
    );
    expect(byPath).toEqual({
      "balances[0].total_balance.value": "unavailable",
      "balances[0].available_balance.value": "unavailable",
      "balances[0].withheld_balance.value": "documented",
    });
    expect(comparison.counts).toEqual({
      new: 0,
      documented: 1,
      known: 0,
      unavailable: 2,
    });
  });

  it("names a matrix row for every operation a documented decision cites", () => {
    const operations = COMPATIBILITY_MATRIX.map((row) => row.operation);
    for (const rule of INTENTIONAL_DIFFERENCES) {
      for (const operation of rule.operations) {
        expect(operations).toContain(operation);
      }
    }
  });
});

describe("refusals", () => {
  const order = recording("sandbox", "GET", ORDER_PATCH, 200, SANDBOX_ORDER);
  const emulatorOrder = recording(
    "emulator",
    "GET",
    EMULATOR_PATCH,
    200,
    EMULATOR_ORDER,
  );

  it.each([
    [
      "an emulator answer offered as the sandbox half",
      recording("emulator", "GET", EMULATOR_PATCH, 200, EMULATOR_ORDER),
      "unsupported",
      "The emulator answered this call",
    ],
    [
      "an operation the emulator does not serve",
      recording(
        "sandbox",
        "GET",
        "/v1/reporting/transactions?start_date=x",
        200,
        {},
      ),
      "unsupported",
      "does not serve GET /v1/reporting/transactions",
    ],
    [
      "a cassette miss, which is PayPal Emulator's answer",
      recording("cassette", "GET", ORDER_PATCH, 599, {
        name: "PAYPAL_EMULATOR_CASSETTE_MISS",
      }),
      "unsupported",
      "did not hold",
    ],
    [
      "a call that never reached PayPal",
      recording("sandbox", "GET", ORDER_PATCH, 0, null),
      "unavailable",
      "never reached PayPal",
    ],
    [
      "a body cut at the storage limit",
      {
        ...order,
        responseBody: `${order.responseBody.slice(0, 40)}… [truncated]`,
      },
      "unavailable",
      "storage limit",
    ],
    [
      "PayPal Emulator's own route, which sandbox does not have",
      recording(
        "sandbox",
        "GET",
        "/v1/notifications/certs/paypal-emulator-cert",
        200,
        {},
      ),
      "unsupported",
      "PayPal Emulator's own route",
    ],
    [
      "a body that is not JSON",
      { ...order, responseBody: "<html>Bad gateway</html>" },
      "unavailable",
      "is not JSON",
    ],
  ])("refuses %s", (_name, sandbox, kind, reason) => {
    const verdict = sandboxEligibility(sandbox);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.refusal.kind).toBe(kind);
    expect(verdict.refusal.reason).toContain(reason);
  });

  it("accepts a cassette replay of a sandbox answer as the sandbox half", () => {
    expect(
      sandboxEligibility(
        recording("cassette", "GET", ORDER_PATCH, 200, SANDBOX_ORDER),
      ).ok,
    ).toBe(true);
  });

  it("refuses a second half the emulator did not answer", () => {
    const result = compareRecordings(order, order);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal).toEqual({
      kind: "unsupported",
      reason: "The second recording was not answered by the emulator.",
    });
  });

  it("refuses two different operations", () => {
    const result = compareRecordings(
      order,
      recording(
        "emulator",
        "GET",
        "/v1/billing/plans/P-PAYPAL-EMULATOR-1",
        200,
        {},
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.kind).toBe("unsupported");
    expect(result.refusal.reason).toContain("different operations");
  });

  it("refuses a write whose two recordings sent different bodies, as unsafe", () => {
    const result = compareRecordings(
      recording(
        "sandbox",
        "PATCH",
        ORDER_PATCH,
        400,
        patchRefusal({}),
        PATCH_BODY,
      ),
      recording(
        "emulator",
        "PATCH",
        EMULATOR_PATCH,
        400,
        patchRefusal({}),
        JSON.stringify([
          { op: "replace", path: "/intent", value: "AUTHORIZE" },
        ]),
      ),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.kind).toBe("unsafe");
    expect(result.refusal.reason).toContain("will not send the write again");
  });

  it("compares a read whatever ids its two paths carry", () => {
    expect(compareRecordings(order, emulatorOrder).ok).toBe(true);
  });
});

describe("evidence", () => {
  it("links the vendored OpenAPI document at its pinned commit", () => {
    const row = operationRowFor({ method: "GET", path: ORDER_PATCH });
    expect(row).not.toBeNull();
    if (row === null) return;
    expect(openApiSourceFor(row)).toEqual({
      document: "openapi/checkout_orders_v2.json",
      commit: upstream.commit,
      url: `https://github.com/paypal/paypal-rest-api-specifications/blob/${upstream.commit}/openapi/checkout_orders_v2.json`,
    });
  });

  it("finds a document the spec gate does not use", () => {
    const row = operationRowFor({
      method: "GET",
      path: "/v1/customer/disputes/PP-D-1",
    });
    expect(row && openApiSourceFor(row)?.document).toBe(
      "openapi/customer_disputes_v1.json",
    );
  });

  it("says when PayPal publishes no document for an operation", () => {
    const row = operationRowFor({ method: "POST", path: "/v1/oauth2/token" });
    expect(row && openApiSourceFor(row)).toBeNull();
  });

  it("cites the operation's last credentialed measurement, with its date", () => {
    const comparison = compared(
      recording("sandbox", "GET", ORDER_PATCH, 200, SANDBOX_ORDER),
      recording("emulator", "GET", EMULATOR_PATCH, 200, EMULATOR_ORDER),
    );
    expect(comparison.evidence.measurement).toMatchObject({
      kind: "compared",
      commit: expect.stringMatching(/^[0-9a-f]{7,40}$/),
      date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });
});
