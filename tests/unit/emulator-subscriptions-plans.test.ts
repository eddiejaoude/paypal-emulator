/**
 * The emulator's recurring-billing and catalog surface: subscriptions
 * (create → approve → suspend/activate/cancel → revise → approve), billing
 * plans (create, update-pricing-schemes, PATCH, activate/deactivate),
 * catalog products, webhook-endpoint management, and
 * verify-webhook-signature.
 *
 * Every guard here is one an integration has to branch on — "only an ACTIVE
 * subscription can be suspended", "a revise needs buyer approval before the
 * plan changes", "a plan patch may only touch /name and /description" — and
 * none of them had a unit test. Real SQLite in a temp dir, real sync-store,
 * nothing mocked, bearer token on every call.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as EventsModule from "@/lib/emulator/events";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SalesModule from "@/lib/emulator/sales";
import type * as SignatureModule from "@/lib/emulator/signature";
import type * as SyncStoreModule from "@/lib/sync-store";
import type * as DbModule from "@/lib/db";
import type * as WireModule from "@/lib/emulator/wire";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { WEBHOOK_EVENTS } from "@/types";
import { NEXT_BILLING_UNSET } from "@/lib/subscription-status";
import { at } from "../support/at";

tempDataDir("subs", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let db: typeof DbModule;
let events: typeof EventsModule;
let signature: typeof SignatureModule;
let sales: typeof SalesModule;
let wire: typeof WireModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  db = await import("@/lib/db");
  events = await import("@/lib/emulator/events");
  signature = await import("@/lib/emulator/signature");
  sales = await import("@/lib/emulator/sales");
  wire = await import("@/lib/emulator/wire");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

/**
 * An authenticated request asking for `return=representation`, because the
 * assertions below read the whole resource. The minimal default is held in
 * tests/unit/emulator-prefer.test.ts.
 */
function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(method, segments, payload, query, {
    headers: new Headers({
      authorization: `Bearer ${token}`,
      prefer: "return=representation",
    }),
  });
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** The `billing_cycles[]` of a plan body, in the order they are served. */
function cycles(res: EmulatorResponse): Array<Record<string, unknown>> {
  return (body(res).billing_cycles ?? []) as Array<Record<string, unknown>>;
}

function details(res: EmulatorResponse): Array<Record<string, string>> {
  return (body(res).details ?? []) as Array<Record<string, string>>;
}

function issue(res: EmulatorResponse): string | undefined {
  return details(res)[0]?.issue;
}

function approve(id: string): Promise<EmulatorResponse> {
  return call("GET", ["approve"], {}, new URLSearchParams({ token: id }));
}

/** A product + plan pair, created through the emulator's own endpoints. */
async function createPlan(
  overrides: Record<string, unknown> = {},
  price = "29.00",
): Promise<string> {
  const product = await call("POST", ["v1", "catalogs", "products"], {
    type: "SERVICE",
    name: "PayPal Emulator Test Product",
    category: "SOFTWARE",
  });
  expect(product.status).toBe(201);

  const res = await call("POST", ["v1", "billing", "plans"], {
    product_id: body(product).id,
    name: "Test Plan",
    payment_preferences: { auto_bill_outstanding: true },
    billing_cycles: [
      {
        sequence: 1,
        tenure_type: "REGULAR",
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: { fixed_price: { value: price, currency_code: "USD" } },
      },
    ],
    ...overrides,
  });
  expect(res.status).toBe(201);
  return String(body(res).id);
}

async function createSubscription(
  planId: string,
  email = "subscriber@example.com",
): Promise<string> {
  const res = await call("POST", ["v1", "billing", "subscriptions"], {
    plan_id: planId,
    subscriber: { email_address: email },
  });
  expect(res.status).toBe(201);
  return String(body(res).id);
}

function lifecycleAction(
  id: string,
  action: "suspend" | "cancel" | "activate",
  payload: Record<string, unknown> = { reason: "test" },
): Promise<EmulatorResponse> {
  return call("POST", ["v1", "billing", "subscriptions", id, action], payload);
}

/**
 * The transaction list over a window wide enough to hold anything a test
 * just created — both parameters are required, so every call passes them.
 */
function transactions(id: string): Promise<EmulatorResponse> {
  return call(
    "GET",
    ["v1", "billing", "subscriptions", id, "transactions"],
    {},
    new URLSearchParams({
      start_time: "2020-01-01T00:00:00Z",
      end_time: "2099-12-31T23:59:59Z",
    }),
  );
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

describe("POST /v1/billing/subscriptions", () => {
  it("creates an APPROVAL_PENDING subscription with an approve link", async () => {
    const planId = await createPlan({}, "19.00");
    const res = await call("POST", ["v1", "billing", "subscriptions"], {
      plan_id: planId,
      subscriber: { email_address: "new@example.com" },
    });
    expect(res.status).toBe(201);
    const payload = body(res);
    // Real PayPal never returns ACTIVE from create — the buyer has to approve.
    expect(payload.status).toBe("APPROVAL_PENDING");
    expect(payload.plan_id).toBe(planId);
    expect(String(payload.id)).toMatch(/^I-/);
    const links = payload.links as Array<{ rel: string }>;
    // PayPal's link set follows the lifecycle, and before approval it offers
    // no lifecycle ACTION at all — not even the `cancel` its own status table
    // allows, because it refuses that call while approval is pending (issue
    // #218, run two). `edit` is there from the create, as sandbox has it
    // (issue #220): the PATCH below is the route it names.
    expect(links.map((l) => l.rel)).toEqual(["self", "approve", "edit"]);
    // The documented fields a poller reads. `status_update_time` is on the
    // create and absent from the read of a pending subscription — PayPal's
    // inconsistency, mirrored.
    expect(payload.status_update_time).toBeTruthy();
    expect(payload.start_time).toBeTruthy();
    expect(payload.plan_overridden).toBe(false);
    // Before approval PayPal knows which system holds the payer's account and
    // not who they are: `tenant` is there, `payer_id` is not, and there is no
    // `billing_info` at all — nothing has billed (issue #218, run two).
    expect(payload.subscriber).toMatchObject({ tenant: "PAYPAL" });
    expect(
      (payload.subscriber as Record<string, unknown>).payer_id,
    ).toBeUndefined();
    expect(payload.billing_info).toBeUndefined();
    expect(payload.update_time).toBeUndefined();

    // The stored row carries the plan's real price and name, not a placeholder.
    expect(await store.getSubscriberById(String(payload.id))).toMatchObject({
      status: "APPROVAL_PENDING",
      planId,
      planName: "Test Plan",
      email: "new@example.com",
      price: { amount: 19, currency: "USD" },
      nextBillingDate: NEXT_BILLING_UNSET,
    });
  });

  it("boundary, a plan id the emulator does not hold: placeholder name, no invented price (#881)", async () => {
    const id = await createSubscription("P-DOES-NOT-EXIST");
    expect(await store.getSubscriberById(id)).toMatchObject({
      planName: "Mock Plan",
      price: null,
    });
  });

  it("defaults the subscriber email when the body omits it", async () => {
    const planId = await createPlan();
    const res = await call("POST", ["v1", "billing", "subscriptions"], {
      plan_id: planId,
    });
    expect(res.status).toBe(201);
    expect(
      (body(res).subscriber as Record<string, unknown>).email_address,
    ).toBe("buyer@personal.example.com");
  });
});

describe("GET /v1/billing/subscriptions/{id}", () => {
  it("returns the stored subscription rather than a canned ACTIVE", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId, "reader@example.com");
    const res = await call("GET", ["v1", "billing", "subscriptions", id]);
    expect(res.status).toBe(200);
    expect(body(res)).toMatchObject({
      id,
      status: "APPROVAL_PENDING",
      plan_id: planId,
      subscriber: { email_address: "reader@example.com" },
    });
  });

  it("404s an id it never issued", async () => {
    const res = await call("GET", [
      "v1",
      "billing",
      "subscriptions",
      "I-GHOST",
    ]);
    expect(res.status).toBe(404);
    expect(body(res).name).toBe("RESOURCE_NOT_FOUND");
  });
});

describe("buyer approval of a subscription", () => {
  it("activates an APPROVAL_PENDING subscription and dates the next bill", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);

    const res = await approve(id);
    expect(res.status).toBe(200);
    expect(String(body(res).message)).toContain("ACTIVE");

    const row = await store.getSubscriberById(id);
    expect(row?.status).toBe("ACTIVE");
    // No trial on this plan → the regular 30-day cycle.
    expect(Date.parse(String(row?.nextBillingDate))).toBeGreaterThan(
      Date.now(),
    );
    expect(row?.trialEndsAt).toBeUndefined();
  });

  it("dates the next bill at the trial end and records the trial window", async () => {
    const planId = await createPlan({
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "TRIAL",
          total_cycles: 1,
          frequency: { interval_unit: "DAY", interval_count: 14 },
          pricing_scheme: {
            fixed_price: { value: "0.00", currency_code: "USD" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "29.00", currency_code: "USD" },
          },
        },
      ],
    });
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    const row = await store.getSubscriberById(id);
    expect(row?.status).toBe("ACTIVE");
    // A trial activates WITHOUT a payment: the trial end IS the next bill.
    expect(row?.trialEndsAt).toBe(row?.nextBillingDate);
    const days = Math.round(
      (Date.parse(`${row?.nextBillingDate}T00:00:00Z`) - Date.now()) /
        86_400_000,
    );
    expect(days).toBeGreaterThanOrEqual(13);
    expect(days).toBeLessThanOrEqual(14);
  });

  it("says there is nothing to approve for an already-active or cancelled one", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    const again = await approve(id);
    expect(String(body(again).message)).toContain("already active");

    expect((await lifecycleAction(id, "cancel")).status).toBe(204);
    const cancelled = await approve(id);
    expect(String(body(cancelled).message)).toContain("CANCELLED");
  });

  it("404s approval of a subscription id that does not exist", async () => {
    expect((await approve("I-NOTHING")).status).toBe(404);
  });
});

describe("subscription lifecycle actions", () => {
  it("requires a reason for suspend and for cancel, but not activate", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    const noReason = await call("POST", [
      "v1",
      "billing",
      "subscriptions",
      id,
      "suspend",
    ]);
    expect(noReason.status).toBe(400);
    expect(details(noReason)[0]).toMatchObject({
      field: "/reason",
      issue: "MISSING_REQUIRED_PARAMETER",
    });

    expect((await lifecycleAction(id, "suspend")).status).toBe(204);
    // Activate takes no reason at all.
    const activated = await call("POST", [
      "v1",
      "billing",
      "subscriptions",
      id,
      "activate",
    ]);
    expect(activated.status).toBe(204);
    expect((await store.getSubscriberById(id))?.status).toBe("ACTIVE");
  });

  it("walks ACTIVE → SUSPENDED → ACTIVE → CANCELLED, each a 204 with no body", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    for (const [action, expected] of [
      ["suspend", "SUSPENDED"],
      ["activate", "ACTIVE"],
      ["cancel", "CANCELLED"],
    ] as const) {
      const res = await lifecycleAction(id, action);
      expect(res.status).toBe(204);
      expect(res.body).toBeNull();
      expect((await store.getSubscriberById(id))?.status).toBe(expected);
    }
  });

  it("refuses to suspend anything that is not ACTIVE", async () => {
    const planId = await createPlan();
    const pending = await createSubscription(planId);
    const res = await lifecycleAction(pending, "suspend");
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("SUBSCRIPTION_STATUS_INVALID");
    expect(at(details(res), 0).description).toContain("expected ACTIVE");
    expect(at(details(res), 0).description).toContain("APPROVAL_PENDING");
  });

  it("refuses to activate anything that is not SUSPENDED", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    const res = await lifecycleAction(id, "activate");
    expect(res.status).toBe(422);
    expect(at(details(res), 0).description).toContain("expected SUSPENDED");
  });

  it("lets a merchant cancel a not-yet-approved subscription", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await lifecycleAction(id, "cancel")).status).toBe(204);
    expect((await store.getSubscriberById(id))?.status).toBe("CANCELLED");
  });

  it("treats cancellation as terminal", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await lifecycleAction(id, "cancel")).status).toBe(204);

    for (const action of ["cancel", "suspend", "activate"] as const) {
      const res = await lifecycleAction(id, action);
      expect(res.status).toBe(422);
      expect(issue(res)).toBe("SUBSCRIPTION_STATUS_INVALID");
    }
  });

  it("404s a lifecycle action on an unknown subscription", async () => {
    const res = await lifecycleAction("I-GHOST", "cancel");
    expect(res.status).toBe(404);
  });
});

describe("the reason a lifecycle action carried", () => {
  it("is stored, reported as status_change_note, and cleared by activate", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    expect(
      (await lifecycleAction(id, "suspend", { reason: "Card expired" })).status,
    ).toBe(204);
    expect((await store.getSubscriberById(id))?.statusReason).toBe(
      "Card expired",
    );
    // The GET reports it where PayPal does — a status alone never says why.
    const suspended = body(
      await call("GET", ["v1", "billing", "subscriptions", id]),
    );
    expect(suspended.status_change_note).toBe("Card expired");

    // Activate takes no reason, so the note that explained the suspension
    // must not survive it.
    expect(
      (await call("POST", ["v1", "billing", "subscriptions", id, "activate"]))
        .status,
    ).toBe(204);
    expect((await store.getSubscriberById(id))?.statusReason).toBeUndefined();
    expect(
      body(await call("GET", ["v1", "billing", "subscriptions", id]))
        .status_change_note,
    ).toBeUndefined();
  });

  it("travels in the webhook, not just the row", async () => {
    const { payload } = events.buildResourcePayload(
      WEBHOOK_EVENTS.SUBSCRIPTION_CANCELLED,
      {
        id: "I-REASON",
        type: "subscription",
        amount: 29,
        currency: "USD",
        statusReason: "Customer asked to stop",
      },
    );
    expect(payload.status).toBe("CANCELLED");
    expect(payload.status_change_note).toBe("Customer asked to stop");
  });
});

describe("POST /v1/billing/subscriptions/{id}/capture", () => {
  /** An ACTIVE subscription whose last cycle failed, so it owes money. */
  async function subscriptionOwing(amount: number): Promise<string> {
    const planId = await createPlan({}, amount.toFixed(2));
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);
    await store.setSubscriberOutstandingBalance(id, amount);
    return id;
  }

  function capture(
    id: string,
    payload: Record<string, unknown>,
  ): Promise<EmulatorResponse> {
    return call(
      "POST",
      ["v1", "billing", "subscriptions", id, "capture"],
      payload,
    );
  }

  const CHARGE = {
    note: "Charging the balance the failed cycle left",
    capture_type: "OUTSTANDING_BALANCE",
    amount: { currency_code: "USD", value: "29.00" },
  };

  it("charges the outstanding balance: 202, balance reduced, sale delivered", async () => {
    const id = await subscriptionOwing(29);
    const res = await capture(id, CHARGE);
    expect(res.status).toBe(202);
    // 202 Accepted with no body, exactly like production.
    expect(res.body).toBeNull();
    // Nothing owed any more, so the row carries no balance at all.
    expect(
      (await store.getSubscriberById(id))?.outstandingBalance,
    ).toBeUndefined();

    // The money arrives the way every subscription payment does: a v1 sale
    // naming the subscription in billing_agreement_id.
    const recorded = await sales.recordedSales(id);
    expect(recorded).toHaveLength(1);
    expect(at(recorded, 0).amount).toBe(29);

    // …and it is what the transaction list now reports.
    const listed = body(await transactions(id));
    expect(listed.total_items).toBe(1);
  });

  it("takes a partial payment of the balance", async () => {
    const id = await subscriptionOwing(29);
    const res = await capture(id, {
      ...CHARGE,
      amount: { currency_code: "USD", value: "9.00" },
    });
    expect(res.status).toBe(202);
    expect((await store.getSubscriberById(id))?.outstandingBalance).toBe(20);
    // The GET reports what is still owed.
    expect(
      (
        body(await call("GET", ["v1", "billing", "subscriptions", id]))
          .billing_info as Record<string, unknown>
      ).outstanding_balance,
    ).toEqual({ currency_code: "USD", value: "20.00" });
  });

  it("takes a number on amount.value as the text PayPal keeps of it", async () => {
    // Sandbox does not refuse `amount.value: 29` on this capture (#313,
    // credentialed on a malformed id: only the `subscription_id` error came
    // back, where `value: true` added `/amount/value`). Its deserializer
    // reads a number into a string field and validates the text, so
    // `value: 9` charges what `"9"` would, through this family's domain
    // vocabulary as well as the gate.
    const id = await subscriptionOwing(29);
    const res = await capture(id, {
      ...CHARGE,
      amount: { currency_code: "USD", value: 9 },
    });
    expect(res.status).toBe(202);
    expect((await store.getSubscriberById(id))?.outstandingBalance).toBe(20);
    expect(at(await sales.recordedSales(id), 0).amount).toBe(9);
  });

  it("requires note, capture_type and amount", async () => {
    const id = await subscriptionOwing(29);
    const missing = await capture(id, {});
    expect(missing.status).toBe(400);
    // Every missing field, not just the first — PayPal reports them together
    // so one round trip tells the caller everything to fix.
    //
    // These three come from the vendored `subscription_capture_request`
    // rather than from a rule restated in the handler (issue #222), which
    // is why `/amount` is reported once: the schema names the object that is
    // missing, where the old hand-written rules also named
    // `/amount/currency_code` and `/amount/value` — two children of an
    // object the request never sent. The schema's answer is PayPal's.
    expect(details(missing).map((d) => d.field)).toEqual([
      "/note",
      "/capture_type",
      "/amount",
    ]);
    expect(issue(missing)).toBe("MISSING_REQUIRED_PARAMETER");

    // An `amount` that IS sent still has both of its fields named.
    const emptyAmount = await capture(id, { ...CHARGE, amount: {} });
    expect(emptyAmount.status).toBe(400);
    expect(details(emptyAmount).map((d) => [d.field, d.issue])).toEqual([
      ["/amount/currency_code", "MISSING_REQUIRED_PARAMETER"],
      ["/amount/value", "MISSING_REQUIRED_PARAMETER"],
    ]);

    // OUTSTANDING_BALANCE is the only capture type PayPal defines, and
    // INVALID_CAPTURE_TYPE is what sandbox names anything else (#228).
    const wrongType = await capture(id, {
      ...CHARGE,
      capture_type: "EVERYTHING",
    });
    expect(wrongType.status).toBe(400);
    expect(details(wrongType)[0]).toMatchObject({
      field: "/capture_type",
      issue: "INVALID_CAPTURE_TYPE",
    });

    // A blank note is the document's own `minLength: 1` — it used to be the
    // handler's `required`, which read a blank string as absent. Sandbox
    // accepts this one (its pre-lookup layer let every blank note through to
    // resource lookup), so the refusal is deliberate and recorded, not
    // measured: tests/contract/support/scenarios.ts says why the emulator
    // holds the published rule instead of dropping it on the strength of a
    // 404 nobody could get past.
    const blankNote = await capture(id, { ...CHARGE, note: "" });
    expect(blankNote.status).toBe(400);
    expect(details(blankNote)[0]).toMatchObject({
      field: "/note",
      issue: "INVALID_STRING_LENGTH",
    });

    // A note of three spaces, on the other hand, satisfies `minLength: 1`
    // and the `^.*$` pattern, so the document TAKES it and the charge goes
    // through — where the handler's `required` used to read a blank string
    // as absent and refuse. The one move here that makes the emulator
    // looser, and it is looser in the direction PayPal published.
    const spaces = await capture(id, { ...CHARGE, note: "   " });
    expect(spaces.status).toBe(202);
    // A full charge clears the balance, so the row carries none at all.
    expect(
      (await store.getSubscriberById(id))?.outstandingBalance,
    ).toBeUndefined();
  });

  it("keeps the money rules the schema is too loose for", async () => {
    // `money.value`'s published pattern accepts `-5` and `29.000`, and
    // `currency_code` is three characters of anything, so these two refusals
    // are the handler's own and have to stay there. What they ANSWER is the
    // shared domain vocabulary, so they read identically whether the schema
    // gate or the handler caught the value (#228).
    const id = await subscriptionOwing(29);
    // A positive value that is only badly formatted carries
    // INVALID_PARAMETER_VALUE alone at sandbox (#718): `29.000` passes the
    // published pattern and is the handler's, `1e3` breaks it and is the
    // gate's.
    for (const value of ["29.000", "1e3"]) {
      const res = await capture(id, {
        ...CHARGE,
        amount: { currency_code: "USD", value },
      });
      expect(res.status, value).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue, d.value]),
        value,
      ).toEqual([["/amount/value", "INVALID_PARAMETER_VALUE", value]]);
    }

    // Every value that does not parse to an amount greater than zero carries
    // a second detail: sandbox adds INVALID_CAPTURE_AMOUNT on the same field,
    // both echoing the value (#318 and #611 measured the negatives, #718 the
    // rest). Sandbox sends the two in either order from one request to the
    // next, so the emulator keeps INVALID_PARAMETER_VALUE first, where
    // `details[0]` always was. The handler catches the first four, which the
    // published pattern takes; the gate catches the last four, which it
    // refuses, and answers the same pair.
    for (const value of [
      "-29.00",
      "-0.01",
      "-29.000",
      "-0",
      "-1e3",
      "abc",
      "",
      "   ",
    ]) {
      const res = await capture(id, {
        ...CHARGE,
        amount: { currency_code: "USD", value },
      });
      expect(res.status, value).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue, d.value]),
        value,
      ).toEqual([
        ["/amount/value", "INVALID_PARAMETER_VALUE", value],
        ["/amount/value", "INVALID_CAPTURE_AMOUNT", value],
      ]);
    }

    // Zero is a well-formed amount of nothing: INVALID_CAPTURE_AMOUNT alone
    // at sandbox (#718). It used to be a 202 that charged nothing and still
    // delivered a PAYMENT.SALE.COMPLETED for 0.
    for (const value of ["0", "0.00"]) {
      const res = await capture(id, {
        ...CHARGE,
        amount: { currency_code: "USD", value },
      });
      expect(res.status, value).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue, d.value]),
        value,
      ).toEqual([["/amount/value", "INVALID_CAPTURE_AMOUNT", value]]);
    }
    // No refusal above delivered a sale, which is the webhook a capture sends.
    expect(await sales.recordedSales(id)).toEqual([]);

    // A JSON number is validated as its text (#313), at the gate and in the
    // handler alike, so the rule reads the same text from either: `-1e-7`
    // is "-1e-7", which the pattern refuses and is not greater than zero,
    // and `0` is "0", which the pattern takes and the handler refuses. Not
    // measured as numbers at sandbox; the text rows above are.
    for (const [value, issues] of [
      [-1e-7, ["INVALID_PARAMETER_VALUE", "INVALID_CAPTURE_AMOUNT"]],
      [0, ["INVALID_CAPTURE_AMOUNT"]],
    ] as const) {
      const res = await capture(id, {
        ...CHARGE,
        amount: { currency_code: "USD", value },
      });
      expect(res.status, String(value)).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue]),
        String(value),
      ).toEqual(issues.map((issue) => ["/amount/value", issue]));
    }
    expect(await sales.recordedSales(id)).toEqual([]);

    // The three currency codes the probe sent, and the one answer sandbox
    // gave all three of them. `usd` and `"   "` pass the published schema
    // (three characters, catch-all pattern) and are the handler's; `USDD`
    // breaks its length and is the gate's. One name, either way — which is
    // the whole point of putting the decision in one place.
    for (const code of ["usd", "   ", "USDD"]) {
      const res = await capture(id, {
        ...CHARGE,
        amount: { currency_code: code, value: "29.00" },
      });
      expect(res.status, code).toBe(400);
      expect(details(res)[0], code).toMatchObject({
        field: "/amount/currency_code",
        issue: "INVALID_PARAMETER_VALUE",
        value: code,
      });
    }
    // …and nothing was charged: whitespace used to survive both gates,
    // reach the store and come back as a 422 CURRENCY_MISMATCH — a currency
    // answer to a request that never named a currency.
    expect((await store.getSubscriberById(id))?.outstandingBalance).toBe(29);
  });

  // The whole input matrix for the capture body's own fields, end to end.
  // "I measured it" only covers the inputs measured, and the measured inputs
  // are pinned in the test above (#228, #313, #318, #718); these rows carry
  // the rest (absent, null, a scalar, an object) through the same route to
  // prove the two gates agree on all of them. #313 since measured the
  // scalars: `value: 29` is accepted and `value: true` is refused on
  // `/amount/value`.
  it("answers one name per field for every way of being wrong", async () => {
    const id = await subscriptionOwing(29);
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      [
        "absent code",
        { value: "29.00" },
        "/amount/currency_code",
        "MISSING_REQUIRED_PARAMETER",
      ],
      [
        "null code",
        { currency_code: null, value: "29.00" },
        "/amount/currency_code",
        "MISSING_REQUIRED_PARAMETER",
      ],
      [
        "blank code",
        { currency_code: "", value: "29.00" },
        "/amount/currency_code",
        "INVALID_PARAMETER_VALUE",
      ],
      [
        "numeric code",
        { currency_code: 840, value: "29.00" },
        "/amount/currency_code",
        "INVALID_PARAMETER_VALUE",
      ],
      // A structure is no value at all: the deserializer refuses it with
      // MALFORMED_REQUEST_JSON before the family's domain name applies
      // (#662, measured on this endpoint).
      [
        "object code",
        { currency_code: { code: "USD" }, value: "29.00" },
        "/amount/currency_code",
        "MALFORMED_REQUEST_JSON",
      ],
      [
        "absent value",
        { currency_code: "USD" },
        "/amount/value",
        "MISSING_REQUIRED_PARAMETER",
      ],
      [
        "null value",
        { currency_code: "USD", value: null },
        "/amount/value",
        "MISSING_REQUIRED_PARAMETER",
      ],
      // A blank value is wrong twice, so it is not a row here: it carries
      // INVALID_CAPTURE_AMOUNT beside INVALID_PARAMETER_VALUE at sandbox
      // (#718), and the test above pins both blanks with the other values
      // that are not greater than zero.
      //
      // A NUMBER is no refusal: sandbox reads `value: 29` as the text
      // `"29"` and passes it on (#313, credentialed), so it is not a row
      // here. A boolean's text, `"true"`, is outside the domain.
      [
        "boolean value",
        { currency_code: "USD", value: true },
        "/amount/value",
        "INVALID_PARAMETER_VALUE",
      ],
      [
        "object value",
        { currency_code: "USD", value: { amount: "29.00" } },
        "/amount/value",
        "MALFORMED_REQUEST_JSON",
      ],
    ];

    for (const [name, amount, field, expected] of cases) {
      const res = await capture(id, { ...CHARGE, amount });
      expect(res.status, name).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue]),
        name,
      ).toEqual([[field, expected]]);
    }

    // The `capture_type` matrix, whose vocabulary is the endpoint's own.
    // Absent is the schema's required list; anything present that is not the
    // one member is INVALID_CAPTURE_TYPE, a number included.
    const types: Array<[unknown, string]> = [
      ["", "INVALID_CAPTURE_TYPE"],
      ["   ", "INVALID_CAPTURE_TYPE"],
      ["outstanding_balance", "INVALID_CAPTURE_TYPE"],
      [1, "INVALID_CAPTURE_TYPE"],
      [null, "MISSING_REQUIRED_PARAMETER"],
    ];
    for (const [captureType, expected] of types) {
      const res = await capture(id, { ...CHARGE, capture_type: captureType });
      expect(res.status, String(captureType)).toBe(400);
      expect(
        details(res).map((d) => [d.field, d.issue]),
        String(captureType),
      ).toEqual([["/capture_type", expected]]);
    }

    // The note's two bounds, which are a LENGTH and not a domain: over-long
    // is the measured INVALID_STRING_MAX_LENGTH, and `"   "` is taken by both
    // surfaces.
    const long = await capture(id, { ...CHARGE, note: "x".repeat(129) });
    expect(long.status).toBe(400);
    expect(details(long).map((d) => [d.field, d.issue])).toEqual([
      ["/note", "INVALID_STRING_MAX_LENGTH"],
    ]);
    // Nothing above charged the balance, so the row still owes what it did.
    expect((await store.getSubscriberById(id))?.outstandingBalance).toBe(29);
  });

  it("refuses a capture with nothing owed, the wrong currency, or too much", async () => {
    const paidUp = await createSubscription(await createPlan());
    expect((await approve(paidUp)).status).toBe(200);
    const zero = await capture(paidUp, CHARGE);
    expect(zero.status).toBe(422);
    expect(issue(zero)).toBe("ZERO_OUTSTANDING_BALANCE");

    const owing = await subscriptionOwing(29);
    const mismatch = await capture(owing, {
      ...CHARGE,
      amount: { currency_code: "EUR", value: "29.00" },
    });
    expect(mismatch.status).toBe(422);
    expect(issue(mismatch)).toBe("CURRENCY_MISMATCH");

    const tooMuch = await capture(owing, {
      ...CHARGE,
      amount: { currency_code: "USD", value: "50.00" },
    });
    expect(tooMuch.status).toBe(422);
    expect(issue(tooMuch)).toBe("AMOUNT_GREATER_THAN_OUTSTANDING_BALANCE");
    // Nothing was charged.
    expect((await store.getSubscriberById(owing))?.outstandingBalance).toBe(29);
  });

  it("collects from a subscription that has ended, but not one awaiting approval", async () => {
    // PayPal's own rule: active, suspended or expired. An outstanding balance
    // outlives the subscription — that is the whole point of it.
    const expired = await subscriptionOwing(29);
    await store.updateSubscriberStatus(expired, "EXPIRED");
    expect((await capture(expired, CHARGE)).status).toBe(202);

    const pending = await createSubscription(await createPlan());
    const res = await capture(pending, CHARGE);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("SUBSCRIPTION_STATUS_INVALID");
    expect(at(details(res), 0).description).toContain("APPROVAL_PENDING");
  });

  it("404s an unknown subscription", async () => {
    expect((await capture("I-GHOST", CHARGE)).status).toBe(404);
  });
});

describe("GET /v1/billing/subscriptions/{id}/transactions", () => {
  it("lists every recorded sale with its fee breakdown", async () => {
    const planId = await createPlan({}, "29.00");
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    // Two renewals, each its own sale — the stream a handler accumulates.
    for (const sequence of [1, 2]) {
      await events.emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
        id,
        type: "subscription",
        amount: 29,
        currency: "USD",
        saleSequence: sequence,
      });
    }

    const listed = body(await transactions(id));
    expect(listed.total_items).toBe(2);
    expect(listed.total_pages).toBe(1);
    const rows = listed.transactions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual([
      wire.saleIdFor(id, 1),
      wire.saleIdFor(id, 2),
    ]);
    expect(rows[0]).toMatchObject({
      status: "COMPLETED",
      payer_email: "subscriber@example.com",
    });
    // Gross, PayPal's fee, and the net that lands — what reconciliation reads.
    expect(at(rows, 0).amount_with_breakdown).toEqual({
      gross_amount: { currency_code: "USD", value: "29.00" },
      fee_amount: {
        currency_code: "USD",
        value: wire.paypalFee(29).toFixed(2),
      },
      net_amount: {
        currency_code: "USD",
        value: (29 - wire.paypalFee(29)).toFixed(2),
      },
    });
  });

  it("reports a refunded sale as REFUNDED and a part-refunded one as PARTIALLY_REFUNDED", async () => {
    const id = await createSubscription(await createPlan({}, "29.00"));
    expect((await approve(id)).status).toBe(200);
    for (const sequence of [1, 2]) {
      await events.emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
        id,
        type: "subscription",
        amount: 29,
        currency: "USD",
        saleSequence: sequence,
      });
    }

    await events.emitWebhook(WEBHOOK_EVENTS.SALE_REFUNDED, {
      id,
      type: "subscription",
      amount: 29,
      currency: "USD",
      saleId: wire.saleIdFor(id, 1),
    });
    await events.emitWebhook(WEBHOOK_EVENTS.SALE_REVERSED, {
      id,
      type: "subscription",
      amount: 29,
      currency: "USD",
      saleId: wire.saleIdFor(id, 2),
      refundAmount: 9,
      refundedTotal: 9,
    });

    const rows = (body(await transactions(id)).transactions ?? []) as Array<
      Record<string, unknown>
    >;
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      [wire.saleIdFor(id, 1), "REFUNDED"],
      [wire.saleIdFor(id, 2), "PARTIALLY_REFUNDED"],
    ]);
  });

  it("requires start_time and end_time, both RFC-3339", async () => {
    const id = await createSubscription(await createPlan());
    const missing = await call("GET", [
      "v1",
      "billing",
      "subscriptions",
      id,
      "transactions",
    ]);
    expect(missing.status).toBe(400);
    expect(details(missing).map((d) => d.field)).toEqual([
      "start_time",
      "end_time",
    ]);

    // A bare date is the commonest way to 400 this endpoint.
    const bareDate = await call(
      "GET",
      ["v1", "billing", "subscriptions", id, "transactions"],
      {},
      new URLSearchParams({
        start_time: "2026-01-01",
        end_time: "2026-12-31T00:00:00Z",
      }),
    );
    expect(bareDate.status).toBe(400);
    expect(details(bareDate)[0]).toMatchObject({
      field: "start_time",
      issue: "INVALID_PARAMETER_SYNTAX",
    });
  });

  it("honours the window and 404s an unknown subscription", async () => {
    const id = await createSubscription(await createPlan({}, "29.00"));
    expect((await approve(id)).status).toBe(200);
    await events.emitWebhook(WEBHOOK_EVENTS.SALE_COMPLETED, {
      id,
      type: "subscription",
      amount: 29,
      currency: "USD",
      saleSequence: 1,
    });

    const before = body(
      await call(
        "GET",
        ["v1", "billing", "subscriptions", id, "transactions"],
        {},
        new URLSearchParams({
          start_time: "2020-01-01T00:00:00Z",
          end_time: "2020-12-31T23:59:59Z",
        }),
      ),
    );
    expect(before.total_items).toBe(0);
    expect(before.total_pages).toBe(0);

    expect((await transactions("I-GHOST")).status).toBe(404);
  });
});

describe("PATCH /v1/billing/subscriptions/{id}", () => {
  function patch(id: string, operations: unknown): Promise<EmulatorResponse> {
    return call(
      "PATCH",
      ["v1", "billing", "subscriptions", id],
      operations as Record<string, unknown>,
    );
  }

  const ADDRESS = {
    name: { full_name: "Test Subscriber" },
    address: {
      address_line_1: "1 PayPal Emulator Way",
      admin_area_2: "London",
      postal_code: "EC1A 1AA",
      country_code: "GB",
    },
  };

  async function activeSubscription(): Promise<string> {
    const id = await createSubscription(await createPlan({}, "29.00"));
    expect((await approve(id)).status).toBe(200);
    return id;
  }

  it("overrides quantity, shipping, custom_id and the shipping address", async () => {
    const id = await activeSubscription();
    const res = await patch(id, [
      { op: "replace", path: "/quantity", value: "3" },
      {
        op: "add",
        path: "/shipping_amount",
        value: { currency_code: "USD", value: "4.50" },
      },
      { op: "add", path: "/custom_id", value: "TEAM-42" },
      { op: "add", path: "/subscriber/shipping_address", value: ADDRESS },
    ]);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();

    // Every patched value is what the GET now reports.
    const patched = body(
      await call("GET", ["v1", "billing", "subscriptions", id]),
    );
    expect(patched.quantity).toBe("3");
    expect(patched.shipping_amount).toEqual({
      currency_code: "USD",
      value: "4.50",
    });
    expect(patched.custom_id).toBe("TEAM-42");
    expect(
      (patched.subscriber as Record<string, unknown>).shipping_address,
    ).toEqual(ADDRESS);

    // A second patch changes one field and leaves the rest alone.
    expect(
      (await patch(id, [{ op: "replace", path: "/quantity", value: "1" }]))
        .status,
    ).toBe(204);
    const again = body(
      await call("GET", ["v1", "billing", "subscriptions", id]),
    );
    expect(again.quantity).toBe("1");
    expect(again.custom_id).toBe("TEAM-42");
  });

  it("drops a field shipping_detail does not declare from a patched address", async () => {
    // A patch `value` is free-form, so the handler narrows the address
    // where the create declares it, `subscriber.shipping_address` (#378).
    const id = await activeSubscription();
    const res = await patch(id, [
      {
        op: "add",
        path: "/subscriber/shipping_address",
        value: {
          ...ADDRESS,
          address: { ...ADDRESS.address, junk: "kept?" },
          junk: "kept?",
        },
      },
    ]);
    expect(res.status).toBe(204);

    const patched = body(
      await call("GET", ["v1", "billing", "subscriptions", id]),
    );
    expect(
      (patched.subscriber as Record<string, unknown>).shipping_address,
    ).toEqual(ADDRESS);
  });

  it("boundary, accepts an empty patch with the 204 PayPal answers", async () => {
    // Measured credentialed (#418, three probe rounds): `[]` earns
    // `204 No Content` on this route, where this handler used to answer 422
    // INVALID_PARAMETER_VALUE for a `minItems` the document does not
    // publish. Nothing is written, which is what makes it a no-op rather
    // than an accepted patch.
    const id = await activeSubscription();
    const res = await patch(id, []);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect((await store.getSubscriberById(id))?.overrides).toBeUndefined();
  });

  it("boundary, answers an empty patch before the status question", async () => {
    // The ORDER of the two rules, which the measurement decides: sandbox
    // answered `[]` with a 204 on the subscription its probe had just
    // created, and that subscription was APPROVAL_PENDING — a state whose
    // well-formed patch sandbox answers 404 INVALID_RESOURCE_ID (#257) and
    // this emulator answers 422 SUBSCRIPTION_STATUS_INVALID. So a no-op is
    // decided in front of the state, and the pair below is what says so.
    const id = await createSubscription(await createPlan({}, "29.00"));
    expect((await patch(id, [])).status).toBe(204);
    const wellFormed = await patch(id, [
      { op: "replace", path: "/quantity", value: "2" },
    ]);
    expect(wellFormed.status).toBe(422);
    expect(issue(wellFormed)).toBe("SUBSCRIPTION_STATUS_INVALID");
  });

  it("boundary, refuses move and copy with PayPal's name and the member's pointer", async () => {
    // Measured on the plan route of this same vocabulary (#257 and #418,
    // credentialed): `move` and `copy` answer `422 UNPROCESSABLE_ENTITY`
    // `/0/op UNSUPPORTED_PATCH_OPERATION` whatever else the member carries.
    // The second case puts the offending member SECOND, because a pointer
    // that always said `/0` would pass a one-member case and tell a caller
    // sending four operations nothing. The refused op is echoed as `value`,
    // as sandbox does on the plan route (#612, 2026-10-01).
    const id = await activeSubscription();
    for (const [operations, field, value] of [
      [
        [{ op: "move", path: "/custom_id", from: "/quantity" }],
        "/0/op",
        "move",
      ],
      [
        [
          { op: "replace", path: "/quantity", value: "2" },
          { op: "copy", path: "/custom_id", from: "/quantity" },
        ],
        "/1/op",
        "copy",
      ],
    ] as const) {
      const res = await patch(id, operations);
      expect(res.status, field).toBe(422);
      expect(body(res).name, field).toBe("UNPROCESSABLE_ENTITY");
      expect(at(details(res), 0), field).toMatchObject({
        field,
        value,
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
    }
    // Neither document was applied, including the `replace` that preceded
    // the `copy`: a JSON Patch is atomic.
    expect((await store.getSubscriberById(id))?.overrides).toBeUndefined();
  });

  it("refuses an unpatchable path and a disallowed op", async () => {
    const id = await activeSubscription();
    const badPath = await patch(id, [
      { op: "replace", path: "/plan_id", value: "P-OTHER" },
    ]);
    expect(badPath.status).toBe(422);
    expect(issue(badPath)).toBe("INVALID_PATCH_PATH");

    // PayPal documents replace only on /quantity — a subscription always has
    // one.
    const badOp = await patch(id, [
      { op: "add", path: "/quantity", value: "2" },
    ]);
    expect(badOp.status).toBe(422);
    expect(issue(badOp)).toBe("INVALID_PARAMETER_VALUE");
  });

  it("boundary, refuses at the gate what the document types: op, a blank op, a wrong-typed path, a non-object member and a non-array body", async () => {
    const id = await activeSubscription();
    for (const [payload, expected] of [
      [
        [{ op: "banana", path: "/quantity", value: "3" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      // Blank and whitespace-only `op`. The enum walk in
      // lib/emulator/openapi/schema.ts does not skip blanks, so both are
      // enum violations at the gate and not the handler's refusal. `op` is
      // the one rule that changed hands with #257 (handler 422, now the
      // gate's 400), so a walker taught to skip blanks would drop these two
      // back to the handler with a different status and nothing else here
      // would notice.
      [
        [{ op: "", path: "/quantity", value: "3" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      [
        [{ op: "   ", path: "/quantity", value: "3" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      [
        [{ path: "/quantity", value: "3" }],
        { field: "/0/op", issue: "MISSING_REQUIRED_PARAMETER" },
      ],
      // A `path` that is not a string, and a member that is not an object:
      // the two names measured in #418. Both are the FAMILY's rather than
      // the walker's, and both were INVALID_PARAMETER_SYNTAX here before.
      [
        [{ op: "replace", path: 42, value: "3" }],
        { field: "/0/path", issue: "INVALID_PATCH_PATH" },
      ],
      [["not an object"], { field: "/0", issue: "MALFORMED_REQUEST_JSON" }],
      [
        { op: "replace", path: "/quantity", value: "3" },
        { field: "/", issue: "MALFORMED_REQUEST_JSON" },
      ],
    ] as const) {
      const res = await patch(id, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(at(details(res), 0), JSON.stringify(payload)).toMatchObject(
        expected,
      );
    }
    // None of them was applied.
    expect((await store.getSubscriberById(id))?.overrides).toBeUndefined();
  });

  it("boundary, applies a patch carrying a `from` the document types as a string", async () => {
    // The document types `from` as a string, and no handler on either
    // surface reads it. The measurement is the PLAN route's: sandbox answers
    // 204 to a `replace` carrying `from: 42` there, and refuses the only two
    // ops that would use one (`move`, `copy`) with
    // `422 /0/op UNSUPPORTED_PATCH_OPERATION` whatever it holds (#257,
    // credentialed). This route is relaxed by inheritance, not by its own
    // probe: `handlerOwned` is per slice and both PATCH operations in
    // billing_subscriptions_v1.json point at the one `patch` component. It
    // was not probed here because it is not reachable from the contract
    // suite: the subscription that suite can reach is APPROVAL_PENDING, and
    // sandbox answers any well-formed patch of one 404 INVALID_RESOURCE_ID
    // (measured, #257), so only the body layer of this route is comparable.
    // What the case still holds is the emulator's half: vendor the type back
    // and this goes red, because a refusal PayPal does not make is the
    // divergence the gate exists to prevent.
    const id = await activeSubscription();
    const res = await patch(id, [
      { op: "replace", path: "/quantity", value: "3", from: 42 },
    ]);
    expect(res.status).toBe(204);
    expect((await store.getSubscriberById(id))?.overrides?.quantity).toBe("3");
  });

  it("refuses a blank path at the handler, which the document permits", async () => {
    // The document types `path` as a string and says nothing about a blank
    // one, so the gate passes `""` and `"   "` through and the handler's
    // patchable-path table is still what refuses them. Probed both ways
    // because a rule that reads as enforced and is not is the defect
    // vendoring a body was meant to close.
    const id = await activeSubscription();
    for (const path of ["", "   "]) {
      const res = await patch(id, [{ op: "replace", path, value: "3" }]);
      expect(res.status, JSON.stringify(path)).toBe(422);
      expect(issue(res), JSON.stringify(path)).toBe("INVALID_PATCH_PATH");
    }
    expect((await store.getSubscriberById(id))?.overrides).toBeUndefined();
  });

  it("validates each patched value", async () => {
    const id = await activeSubscription();
    for (const [operation, expected] of [
      [
        { op: "replace", path: "/quantity", value: "0" },
        "INVALID_PARAMETER_VALUE",
      ],
      [
        {
          op: "add",
          path: "/shipping_amount",
          value: { currency_code: "EUR", value: "4.50" },
        },
        "CURRENCY_MISMATCH",
      ],
      [{ op: "add", path: "/custom_id", value: "" }, "INVALID_PARAMETER_VALUE"],
      [
        {
          op: "add",
          path: "/subscriber/shipping_address",
          value: { address: { address_line_1: "1 PayPal Emulator Way" } },
        },
        "INVALID_PARAMETER_VALUE",
      ],
    ] as const) {
      const res = await patch(id, [operation]);
      expect(res.status, JSON.stringify(operation)).toBe(422);
      expect(issue(res), JSON.stringify(operation)).toBe(expected);
    }
    // Nothing was stored by any of the refusals.
    expect((await store.getSubscriberById(id))?.overrides).toBeUndefined();
  });

  it("patches an ACTIVE or SUSPENDED subscription only", async () => {
    const id = await activeSubscription();
    expect((await lifecycleAction(id, "suspend")).status).toBe(204);
    expect(
      (await patch(id, [{ op: "add", path: "/custom_id", value: "X" }])).status,
    ).toBe(204);

    expect((await lifecycleAction(id, "cancel")).status).toBe(204);
    const cancelled = await patch(id, [
      { op: "add", path: "/custom_id", value: "Y" },
    ]);
    expect(cancelled.status).toBe(422);
    expect(issue(cancelled)).toBe("SUBSCRIPTION_STATUS_INVALID");

    expect(
      (await patch("I-GHOST", [{ op: "add", path: "/custom_id", value: "Z" }]))
        .status,
    ).toBe(404);
  });

  it("answers the `edit` link the create response advertises", async () => {
    // A link is only honest if following it works (issue #220): take the
    // href off the create body, split it the way the /api/mock route does,
    // and dispatch THAT rather than a path this test spelled out itself.
    const created = await call("POST", ["v1", "billing", "subscriptions"], {
      plan_id: await createPlan({}, "29.00"),
      subscriber: { email_address: "edit-link@example.com" },
    });
    expect(created.status).toBe(201);
    const id = String(body(created).id);
    const edit = (
      body(created).links as Array<{
        href: string;
        rel: string;
        method: string;
      }>
    ).find((link) => link.rel === "edit");
    expect(edit?.method).toBe("PATCH");

    const path = new URL(edit!.href).pathname;
    const segments = path
      .slice(path.indexOf("/v1/"))
      .split("/")
      .filter(Boolean);
    expect(segments).toEqual(["v1", "billing", "subscriptions", id]);

    // While approval is pending the route refuses with 422 — the status
    // guard — never the 404 that would make the link a lie.
    const pending = await call("PATCH", segments, [
      { op: "replace", path: "/quantity", value: "2" },
    ] as unknown as Record<string, unknown>);
    expect(pending.status).toBe(422);
    expect(issue(pending)).toBe("SUBSCRIPTION_STATUS_INVALID");

    expect((await approve(id)).status).toBe(200);
    const patched = await call("PATCH", segments, [
      { op: "replace", path: "/quantity", value: "2" },
    ] as unknown as Record<string, unknown>);
    expect(patched.status).toBe(204);
    expect(
      body(await call("GET", ["v1", "billing", "subscriptions", id])).quantity,
    ).toBe("2");
  });
});

describe("POST /v1/billing/subscriptions/{id}/revise", () => {
  it("returns an approve link and leaves the subscription on its old plan", async () => {
    const oldPlan = await createPlan({}, "29.00");
    const newPlan = await createPlan({ name: "Upgraded Plan" }, "59.00");
    const id = await createSubscription(oldPlan);
    expect((await approve(id)).status).toBe(200);

    const res = await call(
      "POST",
      ["v1", "billing", "subscriptions", id, "revise"],
      { plan_id: newPlan },
    );
    // 200, not 204: the response carries the approve link.
    expect(res.status).toBe(200);
    expect(body(res).plan_id).toBe(newPlan);
    expect(body(res).plan_overridden).toBe(false);
    const links = body(res).links as Array<{ rel: string }>;
    expect(links.map((l) => l.rel)).toEqual(["self", "approve"]);

    // The plan has NOT changed yet — that is the whole point of the flow.
    expect(await store.getSubscriberById(id)).toMatchObject({
      planId: oldPlan,
      price: { amount: 29, currency: "USD" },
    });
  });

  it("applies the plan change only once the buyer approves it", async () => {
    const oldPlan = await createPlan({}, "29.00");
    const newPlan = await createPlan({ name: "Upgraded Plan" }, "59.00");
    const id = await createSubscription(oldPlan);
    expect((await approve(id)).status).toBe(200);
    expect(
      (
        await call("POST", ["v1", "billing", "subscriptions", id, "revise"], {
          plan_id: newPlan,
        })
      ).status,
    ).toBe(200);

    const applied = await approve(id);
    expect(applied.status).toBe(200);
    expect(String(body(applied).message)).toContain("Plan change approved");
    expect(await store.getSubscriberById(id)).toMatchObject({
      planId: newPlan,
      planName: "Upgraded Plan",
      price: { amount: 59, currency: "USD" },
    });

    // The pending change is consumed: approving again is an ordinary no-op.
    const secondApproval = await approve(id);
    expect(String(body(secondApproval).message)).toContain("already active");
  });

  it("refuses to revise a subscription that is not ACTIVE", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    const res = await call(
      "POST",
      ["v1", "billing", "subscriptions", id, "revise"],
      { plan_id: planId },
    );
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("SUBSCRIPTION_STATUS_INVALID");
    expect(at(details(res), 0).description).toContain("REVISE");
  });

  it("refuses a missing plan_id and a plan that does not exist", async () => {
    const planId = await createPlan();
    const id = await createSubscription(planId);
    expect((await approve(id)).status).toBe(200);

    const missing = await call("POST", [
      "v1",
      "billing",
      "subscriptions",
      id,
      "revise",
    ]);
    expect(missing.status).toBe(422);
    expect(issue(missing)).toBe("INVALID_PARAMETER_VALUE");

    const unknown = await call(
      "POST",
      ["v1", "billing", "subscriptions", id, "revise"],
      { plan_id: "P-NOPE" },
    );
    expect(unknown.status).toBe(422);
    expect(at(details(unknown), 0).description).toContain("does not exist");
  });

  it("404s a revise of an unknown subscription", async () => {
    const res = await call(
      "POST",
      ["v1", "billing", "subscriptions", "I-GHOST", "revise"],
      { plan_id: "P-ANY" },
    );
    expect(res.status).toBe(404);
  });
});

// ─── Plans ───────────────────────────────────────────────────────────────────

describe("POST /v1/billing/plans", () => {
  it("refuses an under-specified plan, naming every missing field", async () => {
    const res = await call("POST", ["v1", "billing", "plans"], {});
    expect(res.status).toBe(400);
    // Named in the order PayPal's own document lists them: the emulator
    // validates a plan against openapi/billing_subscriptions_v1.json's
    // `plan_request_POST.required`, so the order is the spec's, not ours.
    expect(details(res).map((d) => d.field)).toEqual([
      "/name",
      "/billing_cycles",
      "/payment_preferences",
      "/product_id",
    ]);
  });

  it("requires a sequence on every billing cycle", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Sequenced",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "No sequence",
      payment_preferences: {},
      billing_cycles: [{ tenure_type: "REGULAR" }],
    });
    expect(res.status).toBe(400);
    expect(details(res).map((d) => d.field)).toContain(
      "/billing_cycles/@sequence==1/sequence",
    );
  });

  it("refuses a plan whose product does not exist", async () => {
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: "PROD-NOPE",
      name: "Orphan",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
        },
      ],
    });
    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "INVALID_RESOURCE_ID",
      field: "/product_id",
      location: "body",
    });
  });

  it("refuses billing cycles with no REGULAR cycle", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Trial only",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Trial only",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "TRIAL",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
        },
      ],
    });
    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "INVALID_PARAMETER_VALUE",
      field: "/billing_cycles",
    });
  });

  it("stores the REGULAR cycle's price, interval and currency", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Yearly product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Yearly",
      description: "Billed once a year",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "YEAR", interval_count: 2 },
          pricing_scheme: {
            fixed_price: { value: "290.00", currency_code: "GBP" },
          },
        },
      ],
    });
    expect(res.status).toBe(201);
    expect(body(res).status).toBe("ACTIVE");

    const plans = await store.getSyncedPlans();
    expect(plans.find((p) => p.id === body(res).id)).toMatchObject({
      name: "Yearly",
      description: "Billed once a year",
      price: { amount: 290, currency: "GBP" },
      interval: "YEAR",
      intervalCount: 2,
      status: "ACTIVE",
    });
  });

  it("converts a TRIAL cycle's frequency into a trial length in days", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Trial product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Two-week trial",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "TRIAL",
          total_cycles: 2,
          frequency: { interval_unit: "WEEK", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "USD" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "29.00", currency_code: "USD" },
          },
        },
      ],
    });
    expect(res.status).toBe(201);

    const plans = await store.getSyncedPlans();
    // 1 week × 2 cycles = 14 days, charged at the trial price.
    expect(plans.find((p) => p.id === body(res).id)?.trial).toEqual({
      price: 1,
      days: 14,
    });
  });

  it("mints its own id, honouring only PayPal Emulator's reserved offline namespace", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      id: "PROD-OFFLINE-CATALOG",
      name: "Catalog product",
    });
    expect(body(product).id).toBe("PROD-OFFLINE-CATALOG");

    const cycles = [
      {
        sequence: 1,
        tenure_type: "REGULAR",
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: {
          fixed_price: { value: "29.00", currency_code: "USD" },
        },
      },
    ];

    // catalog-as-code's P-OFFLINE-… id is PayPal Emulator's own reserved namespace and
    // is honoured, so an offline catalog survives a database reset.
    const reserved = await call("POST", ["v1", "billing", "plans"], {
      id: "P-OFFLINE-PRO-MONTHLY",
      product_id: "PROD-OFFLINE-CATALOG",
      name: "Pro Monthly",
      payment_preferences: {},
      billing_cycles: cycles,
    });
    expect(body(reserved).id).toBe("P-OFFLINE-PRO-MONTHLY");
    expect(body(reserved).product_id).toBe("PROD-OFFLINE-CATALOG");

    // Anything an integration would send is IGNORED, exactly like real
    // PayPal: `id` is not a field of the create-plan request.
    const supplied = await call("POST", ["v1", "billing", "plans"], {
      id: "P-MY-OWN-ID",
      product_id: "PROD-OFFLINE-CATALOG",
      name: "Caller-numbered",
      payment_preferences: {},
      billing_cycles: cycles,
    });
    expect(supplied.status).toBe(201);
    expect(body(supplied).id).not.toBe("P-MY-OWN-ID");
    expect(String(body(supplied).id)).toMatch(/^P-[A-Z0-9]{10}$/);
  });

  it("refuses an interval unit PayPal does not define", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Odd interval",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Odd",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "FORTNIGHT", interval_count: 1 },
        },
      ],
    });
    // `frequency.interval_unit` is an enum of DAY/WEEK/MONTH/YEAR in
    // openapi/billing_subscriptions_v1.json, so sandbox refuses FORTNIGHT and
    // so does the emulator — it no longer quietly bills such a plan monthly.
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/billing_cycles/@sequence==1/frequency/interval_unit",
      value: "FORTNIGHT",
      location: "body",
      issue: "INVALID_PARAMETER_VALUE",
    });
  });
});

describe("GET /v1/billing/plans", () => {
  it("renders each plan's billing cycles, trial first", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Listed product",
    });
    const created = await call("POST", ["v1", "billing", "plans"], {
      id: "P-OFFLINE-LISTED-PLAN",
      product_id: body(product).id,
      name: "Listed",
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "TRIAL",
          total_cycles: 1,
          frequency: { interval_unit: "DAY", interval_count: 7 },
          pricing_scheme: {
            fixed_price: { value: "0.00", currency_code: "USD" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "12.00", currency_code: "USD" },
          },
        },
      ],
    });
    expect(created.status).toBe(201);

    const res = await call("GET", ["v1", "billing", "plans"]);
    expect(res.status).toBe(200);
    const listed = (
      body(res).plans as Array<{
        id: string;
        billing_cycles: Array<Record<string, unknown>>;
      }>
    ).find((p) => p.id === "P-OFFLINE-LISTED-PLAN");
    expect(listed?.billing_cycles.map((c) => c.tenure_type)).toEqual([
      "TRIAL",
      "REGULAR",
    ]);
    expect(listed?.billing_cycles[0]).toMatchObject({
      total_cycles: 1,
      frequency: { interval_unit: "DAY", interval_count: 7 },
      pricing_scheme: {
        fixed_price: { value: "0.00", currency_code: "USD" },
      },
    });
    expect(body(res).total_pages).toBe(1);
    expect(body(res).total_items).toBe((body(res).plans as unknown[]).length);
  });

  /**
   * A product and the one plan that bills for it, both created through the
   * emulator's own endpoints, so the stored product id is the one a caller
   * would filter by.
   */
  async function productWithPlan(
    name: string,
    planId: string,
  ): Promise<{ productId: string; planId: string }> {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: `${name} product`,
    });
    expect(product.status).toBe(201);
    const created = await call("POST", ["v1", "billing", "plans"], {
      id: planId,
      product_id: body(product).id,
      name,
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "9.00", currency_code: "USD" },
          },
        },
      ],
    });
    expect(created.status).toBe(201);
    return { productId: String(body(product).id), planId };
  }

  /** The plan ids a list response served, in the order it served them. */
  function listedIds(res: EmulatorResponse): string[] {
    return (body(res).plans as Array<Record<string, unknown>>).map((plan) =>
      String(plan.id),
    );
  }

  it("serves only the plans of the product_id asked for", async () => {
    const mine = await productWithPlan("Filtered", "P-OFFLINE-FILTER-MINE");
    // A second product's plan exists for the filter to leave out. The
    // assertion below is an equality, so its absence is what passes.
    await productWithPlan("Other", "P-OFFLINE-FILTER-OTHER");

    // The query a real integration writes, page parameters included: PayPal
    // documents product_id on this endpoint, so the emulator answers the
    // filtered subset instead of making the caller page for its own plan.
    const res = await call(
      "GET",
      ["v1", "billing", "plans"],
      {},
      new URLSearchParams({
        product_id: mine.productId,
        page_size: "20",
        page: "1",
      }),
    );

    expect(res.status).toBe(200);
    expect(listedIds(res)).toEqual([mine.planId]);
    expect(body(res).total_items).toBe(1);
    expect(body(res).total_pages).toBe(1);
  });

  it("answers 200 and an empty list when product_id matches no plan, not a 404", async () => {
    const res = await call(
      "GET",
      ["v1", "billing", "plans"],
      {},
      new URLSearchParams({ product_id: "PROD-NOBODYS-PRODUCT" }),
    );

    // A list with no matches is an empty list at PayPal too: a 404 here
    // would teach an integration to treat "no plans yet" as a failure.
    expect(res.status).toBe(200);
    expect(body(res).plans).toEqual([]);
    expect(body(res).total_items).toBe(0);
    expect(body(res).total_pages).toBe(1);
  });

  it("serves every plan when product_id is absent, and when it is blank", async () => {
    const mine = await productWithPlan("Unfiltered", "P-OFFLINE-NOFILTER-MINE");
    const other = await productWithPlan(
      "Unfiltered other",
      "P-OFFLINE-NOFILTER-OTHER",
    );

    const absent = await call("GET", ["v1", "billing", "plans"]);
    expect(absent.status).toBe(200);
    expect(listedIds(absent)).toContain(mine.planId);
    expect(listedIds(absent)).toContain(other.planId);
    expect(body(absent).total_items).toBe(listedIds(absent).length);

    // A filter spelled out but left blank was not applied — the same reading
    // the spec gate gives an empty query value.
    const blank = await call(
      "GET",
      ["v1", "billing", "plans"],
      {},
      new URLSearchParams({ product_id: "" }),
    );
    expect(blank.status).toBe(200);
    expect(listedIds(blank)).toEqual(listedIds(absent));
    expect(body(blank).total_items).toBe(body(absent).total_items);
  });
});

describe("the billing cycles a plan declared", () => {
  const TRIAL_WEEKLY = {
    sequence: 1,
    tenure_type: "TRIAL",
    total_cycles: 2,
    frequency: { interval_unit: "WEEK", interval_count: 1 },
    pricing_scheme: { fixed_price: { value: "0.00", currency_code: "USD" } },
  };
  const REGULAR_MONTHLY = {
    sequence: 2,
    tenure_type: "REGULAR",
    total_cycles: 12,
    frequency: { interval_unit: "MONTH", interval_count: 1 },
    pricing_scheme: { fixed_price: { value: "10.00", currency_code: "USD" } },
  };

  /** A plan created through the API with exactly the cycles handed in. */
  async function planDeclaring(
    declared: Array<Record<string, unknown>>,
    name: string,
  ): Promise<string> {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: `${name} product`,
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name,
      payment_preferences: {},
      billing_cycles: declared,
    });
    expect(res.status).toBe(201);
    return String(body(res).id);
  }

  function readPlan(id: string): Promise<EmulatorResponse> {
    return call("GET", ["v1", "billing", "plans", id]);
  }

  it("reads a multi-cycle plan back as it was created, single read and list alike", async () => {
    const planId = await planDeclaring(
      [TRIAL_WEEKLY, REGULAR_MONTHLY],
      "Weekly trial",
    );

    const read = await readPlan(planId);
    expect(read.status).toBe(200);
    // A trial of WEEK × 1 billed twice, not the DAY × 14 billed once that
    // rebuilding from the flattened trial length produced, and a twelve-cycle
    // term rather than the 0 PayPal reads as "until cancelled" (issue #370).
    expect(cycles(read)).toMatchObject([TRIAL_WEEKLY, REGULAR_MONTHLY]);

    // The list is the same renderer over the same row, and an integration
    // that polls the list must not be told a different plan.
    const list = await call("GET", ["v1", "billing", "plans"]);
    const listed = (body(list).plans as Array<Record<string, unknown>>).find(
      (plan) => plan.id === planId,
    );
    expect(listed?.billing_cycles).toEqual(cycles(read));
  });

  it("boundary, total_cycles 0: an open-ended term and a fixed one read back apart", async () => {
    const openEnded = await planDeclaring(
      [{ ...REGULAR_MONTHLY, sequence: 1, total_cycles: 0 }],
      "Open ended",
    );
    const fixedTerm = await planDeclaring(
      [{ ...REGULAR_MONTHLY, sequence: 1, total_cycles: 6 }],
      "Fixed term",
    );

    expect(cycles(await readPlan(openEnded))[0]).toMatchObject({
      total_cycles: 0,
    });
    expect(cycles(await readPlan(fixedTerm))[0]).toMatchObject({
      total_cycles: 6,
    });
  });

  it("boundary, a plan that declared none: a synced or seeded row still reads rebuilt cycles", async () => {
    // Exactly what sync and the seed write, and what every row in a data
    // directory older than the column looks like: flattened terms, no
    // declared cycles. Nothing migrates it, and it reads as it always did.
    await store.insertPlan({
      id: "P-SEEDED-CYCLES",
      name: "Seeded",
      description: "Synced from PayPal",
      price: { amount: 29, currency: "USD" },
      interval: "MONTH",
      intervalCount: 1,
      subscribers: 0,
      status: "ACTIVE",
      createdAt: "2026-01-01T00:00:00.000Z",
      trial: { price: 0, days: 14 },
    });

    expect(cycles(await readPlan("P-SEEDED-CYCLES"))).toMatchObject([
      {
        tenure_type: "TRIAL",
        sequence: 1,
        total_cycles: 1,
        frequency: { interval_unit: "DAY", interval_count: 14 },
      },
      {
        tenure_type: "REGULAR",
        sequence: 2,
        total_cycles: 0,
        frequency: { interval_unit: "MONTH", interval_count: 1 },
        pricing_scheme: { fixed_price: { value: "29.00" } },
      },
    ]);
  });

  it("keeps the create's answer and the read's answer the same body", async () => {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Echo product",
    });
    const created = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Echo",
      payment_preferences: {},
      billing_cycles: [TRIAL_WEEKLY, REGULAR_MONTHLY],
    });
    expect(created.status).toBe(201);

    // The create used to echo the caller's cycles while the read rebuilt
    // them, so the two disagreed silently. They are one renderer now.
    expect(cycles(created)).toEqual(
      cycles(await readPlan(String(body(created).id))),
    );
  });

  it("boundary, a damaged column reads as none rather than serving it or 500ing the list", async () => {
    // The column is self-written, which is not the same as trustworthy: a
    // value written by a future build, or truncated by a crash, must not be
    // served as a billing cycle and must not take every other plan down with
    // it. Same rule the store's other JSON columns follow.
    const planId = await planDeclaring(
      [TRIAL_WEEKLY, REGULAR_MONTHLY],
      "Damaged",
    );
    const connection = await db.getDb();
    const damage = (value: string): Promise<unknown> =>
      connection.execute({
        sql: `UPDATE synced_plans SET billing_cycles = ? WHERE id = ?`,
        args: [value, planId],
      });

    for (const value of ['"abc"', "[1,2]", '{"a":1}', "not json"]) {
      await damage(value);
      const read = await readPlan(planId);
      expect(read.status, value).toBe(200);
      // Rebuilt from the flattened terms: a 14-day trial, then the regular
      // cycle, which is what a plan with no usable cycles has to say.
      expect(cycles(read), value).toMatchObject([
        {
          tenure_type: "TRIAL",
          frequency: { interval_unit: "DAY", interval_count: 14 },
        },
        { tenure_type: "REGULAR", total_cycles: 0 },
      ]);

      const list = await call("GET", ["v1", "billing", "plans"]);
      expect(list.status, value).toBe(200);
      const listed = (body(list).plans as Array<Record<string, unknown>>).find(
        (plan) => plan.id === planId,
      );
      expect(listed?.billing_cycles, value).toEqual(cycles(read));
    }
  });

  it("boundary, a field PayPal does not document is accepted and never stored or served", async () => {
    // Sandbox, measured 2026-10-01: a `junk` key on the plan, on a cycle
    // and on its pricing scheme is answered 201, and neither the create nor
    // a later read carries it. Before #378 the stored cycle kept it, so
    // every read and every list echoed it for the life of the plan.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Junk product",
    });
    const created = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Junk",
      payment_preferences: {},
      junk: "kept?",
      billing_cycles: [
        {
          ...REGULAR_MONTHLY,
          sequence: 1,
          junk: "kept?",
          pricing_scheme: { ...REGULAR_MONTHLY.pricing_scheme, junk: "kept?" },
        },
      ],
    });
    expect(created.status).toBe(201);
    const planId = String(body(created).id);

    const read = await readPlan(planId);
    const list = await call("GET", ["v1", "billing", "plans"]);
    const listed = (body(list).plans as Array<Record<string, unknown>>).find(
      (plan) => plan.id === planId,
    );
    for (const [answer, served] of [
      ["create", body(created)],
      ["read", body(read)],
      ["list", listed],
    ] as const) {
      expect(JSON.stringify(served), answer).not.toContain("junk");
    }
    // Every documented term the cycle carried is still there.
    expect(cycles(read)).toMatchObject([{ ...REGULAR_MONTHLY, sequence: 1 }]);
  });

  it("boundary, a plan stored with an unknown key before #378 still reads", async () => {
    // A data directory written by an earlier build can hold a cycle with a
    // key the create would now drop. Nothing migrates it, and a read must
    // not fail on it.
    const planId = await planDeclaring(
      [{ ...REGULAR_MONTHLY, sequence: 1 }],
      "Stored before",
    );
    const connection = await db.getDb();
    await connection.execute({
      sql: `UPDATE synced_plans SET billing_cycles = ? WHERE id = ?`,
      args: [
        JSON.stringify([{ ...REGULAR_MONTHLY, sequence: 1, junk: "kept?" }]),
        planId,
      ],
    });

    const read = await readPlan(planId);
    expect(read.status).toBe(200);
    expect(cycles(read)).toMatchObject([{ ...REGULAR_MONTHLY, sequence: 1 }]);
    const list = await call("GET", ["v1", "billing", "plans"]);
    expect(list.status).toBe(200);
    expect(
      (body(list).plans as Array<Record<string, unknown>>).some(
        (plan) => plan.id === planId,
      ),
    ).toBe(true);
  });

  it("boundary, a caller cannot dictate a pricing scheme's version or timestamps", async () => {
    // PayPal mints those itself and buildPlan stamps them at render time.
    // Stored verbatim, a request body would decide what every later read
    // reported the scheme's version to be.
    const planId = await planDeclaring(
      [
        {
          ...REGULAR_MONTHLY,
          sequence: 1,
          pricing_scheme: {
            version: 7,
            create_time: "1999-01-01T00:00:00Z",
            update_time: "1999-01-01T00:00:00Z",
            fixed_price: { value: "10.00", currency_code: "USD" },
          },
        },
      ],
      "Version claimed",
    );

    const scheme = (cycles(await readPlan(planId))[0] ?? {})
      .pricing_scheme as Record<string, unknown>;
    expect(scheme).toMatchObject({
      version: 1,
      fixed_price: { value: "10.00" },
    });
    expect(scheme.create_time).not.toBe("1999-01-01T00:00:00Z");
  });

  it("boundary, a third decimal at create: cycle, column and charge are one number", async () => {
    // The column rounds to the cent and a subscriber is billed from it, so a
    // cycle carrying the raw string would quote a price nobody pays. The
    // create rounds the same way the reprice does, which is what keeps a
    // plan created at 42.555 and one repriced to it the same plan.
    const planId = await planDeclaring(
      [
        {
          ...REGULAR_MONTHLY,
          sequence: 1,
          pricing_scheme: {
            fixed_price: { value: "42.555", currency_code: "USD" },
          },
        },
      ],
      "Third decimal",
    );

    expect(cycles(await readPlan(planId))[0]).toMatchObject({
      pricing_scheme: { fixed_price: { value: "42.56", currency_code: "USD" } },
    });
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(42.56);

    const subscriptionId = await createSubscription(planId);
    expect((await approve(subscriptionId)).status).toBe(200);
    expect((await store.getSubscriberById(subscriptionId))?.price?.amount).toBe(
      42.56,
    );
  });

  it("boundary, the cent is half up for the decimal the caller wrote", async () => {
    // The direction is decided in one place (toCents) and named there, and
    // it cannot depend on how many decimals a caller sent: the vendored
    // money pattern takes any number of them. A half goes up, and a value
    // just under a half goes down, including at the fifth decimal, which
    // rounding a float product cannot do: 1.005 * 100 is 100.49999999999999
    // and 1.0049999 fixed to four places is 100.5000.
    for (const [sent, billed] of [
      ["1.005", "1.01"],
      ["0.005", "0.01"],
      ["11.005", "11.01"],
      ["1.0049999", "1.00"],
      ["42.5549999", "42.55"],
      ["0.0049999", "0.00"],
      // Longer than a double can hold: the digits decide, not the nearest
      // representable number, which would round this half up to 0.50.
      ["0.4949999999999999999999999999", "0.49"],
    ]) {
      const planId = await planDeclaring(
        [
          {
            ...REGULAR_MONTHLY,
            sequence: 1,
            pricing_scheme: {
              fixed_price: { value: sent, currency_code: "USD" },
            },
          },
        ],
        `Half cent ${sent}`,
      );
      expect(cycles(await readPlan(planId))[0], sent).toMatchObject({
        pricing_scheme: { fixed_price: { value: billed } },
      });
      expect(
        (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
          ?.amount,
        sent,
      ).toBe(Number(billed));
    }
  });

  it("boundary, a negative price is refused at create, as it is on a reprice", async () => {
    // The published money pattern takes `-5.00`; PayPal's runtime does not,
    // and the reprice has always refused it. A create that accepted one
    // served it, stored it and billed it.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Negative product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Negative",
      payment_preferences: {},
      billing_cycles: [
        {
          ...REGULAR_MONTHLY,
          sequence: 1,
          pricing_scheme: {
            fixed_price: { value: "-5.00", currency_code: "USD" },
          },
        },
      ],
    });

    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "INVALID_PARAMETER_VALUE",
      field: "/billing_cycles/@sequence==1/pricing_scheme/fixed_price/value",
      location: "body",
    });
    expect(
      (await store.getSyncedPlans()).some((p) => p.name === "Negative"),
    ).toBe(false);
  });

  it("boundary, a refusal names the sequence the cycle declared, not its position", async () => {
    // PayPal's sequences are the caller's numbering, and a plan may send
    // them out of order. A refusal built from the list index points a
    // caller at a cycle they did not send.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Out of order product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Out of order",
      payment_preferences: {},
      billing_cycles: [
        { ...TRIAL_WEEKLY, sequence: 5 },
        {
          ...REGULAR_MONTHLY,
          sequence: 3,
          pricing_scheme: {
            fixed_price: { value: "10.00", currency_code: "usd" },
          },
        },
      ],
    });

    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field:
        "/billing_cycles/@sequence==3/pricing_scheme/fixed_price/currency_code",
      value: "usd",
    });
  });

  it("boundary, a REGULAR cycle with no pricing scheme is refused, as sandbox refuses it (#1156)", async () => {
    // Measured on sandbox 2026-10-29: only a TRIAL cycle may leave its
    // pricing scheme out. The refusal points at the cycle's list position,
    // zero-based, not at its sequence. It once stored a plan at 0 of the
    // trial's currency.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Schemeless regular product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Schemeless regular",
      payment_preferences: {},
      billing_cycles: [
        {
          ...TRIAL_WEEKLY,
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "EUR" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
        },
      ],
    });

    expect(res.status).toBe(422);
    expect(details(res)).toEqual([
      {
        issue: "MISSING_REQUIRED_PARAMETER",
        description:
          "Regular billing cycle of a plan should have a pricing scheme.",
        field: "/billing_cycles/1/pricing_scheme",
        location: "body",
      },
    ]);
    expect(
      (await store.getSyncedPlans()).some(
        (p) => p.name === "Schemeless regular",
      ),
    ).toBe(false);
  });

  it("boundary, a tiered REGULAR cycle stores no fixed price and serves its tiers (#1156)", async () => {
    // What sandbox answered 201 to on 2026-10-29 (with quantity_supported,
    // which this emulator does not model): tiers in GBP and no fixed_price.
    // It was stored at 0 USD, so its card read $0.00 and a subscriber on it
    // was billed 0.00 USD.
    const tiers = [
      {
        starting_quantity: "1",
        ending_quantity: "10",
        amount: { value: "5.00", currency_code: "GBP" },
      },
      {
        starting_quantity: "11",
        amount: { value: "4.00", currency_code: "GBP" },
      },
    ];
    const planId = await planDeclaring(
      [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: { pricing_model: "TIERED", tiers },
        },
      ],
      "Tiered seats",
    );

    const stored = (await store.getSyncedPlans()).find((p) => p.id === planId);
    expect(stored?.price).toBeNull();

    const read = await readPlan(planId);
    expect(cycles(read)).toEqual([
      expect.objectContaining({
        tenure_type: "REGULAR",
        pricing_scheme: expect.objectContaining({
          pricing_model: "TIERED",
          tiers,
        }),
      }),
    ]);
    expect(cycles(read)[0]?.pricing_scheme).not.toHaveProperty("fixed_price");
    // No setup fee of a currency the plan was never given.
    expect(body(read).payment_preferences).not.toHaveProperty("setup_fee");

    const subscriptionId = await createSubscription(
      planId,
      "tiers@example.com",
    );
    expect((await store.getSubscriberById(subscriptionId))?.price).toBeNull();
  });

  it("boundary, a priced trial on a volume plan keeps its own currency, and the plan stays unpriced (#1156)", async () => {
    // The trial's currency is the only one a fixed price was sent in, so
    // the trial is served in it; the REGULAR cycle still states no fixed
    // price, so the plan's price is not taken from the trial either.
    const planId = await planDeclaring(
      [
        {
          ...TRIAL_WEEKLY,
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "EUR" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            pricing_model: "VOLUME",
            tiers: [
              {
                starting_quantity: "1",
                amount: { value: "9.00", currency_code: "EUR" },
              },
            ],
          },
        },
      ],
      "Volume after trial",
    );

    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price,
    ).toBeNull();
    expect(cycles(await readPlan(planId))[0]).toMatchObject({
      pricing_scheme: { fixed_price: { value: "1.00", currency_code: "EUR" } },
    });
  });

  it.each([
    [
      "a EUR trial before GBP tiers",
      [
        {
          ...TRIAL_WEEKLY,
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "EUR" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            pricing_model: "TIERED",
            tiers: [
              {
                starting_quantity: "1",
                amount: { value: "5.00", currency_code: "GBP" },
              },
            ],
          },
        },
      ],
    ],
    [
      "GBP and EUR tiers on one cycle",
      [
        {
          sequence: 1,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            pricing_model: "TIERED",
            tiers: [
              {
                starting_quantity: "1",
                ending_quantity: "10",
                amount: { value: "5.00", currency_code: "GBP" },
              },
              {
                starting_quantity: "11",
                amount: { value: "4.00", currency_code: "EUR" },
              },
            ],
          },
        },
      ],
    ],
  ])(
    "boundary, %s: refused CURRENCY_MISMATCH, as sandbox refuses it (#1156)",
    async (name, declared) => {
      // Measured on sandbox on 2026-10-29: both bodies answer 422 with this
      // detail. Accepted, the plan would hold one currency and serve its
      // tiers in another.
      const product = await call("POST", ["v1", "catalogs", "products"], {
        type: "SERVICE",
        name: `${name} product`,
      });
      const res = await call("POST", ["v1", "billing", "plans"], {
        product_id: body(product).id,
        name,
        payment_preferences: {},
        billing_cycles: declared,
      });

      expect(res.status).toBe(422);
      expect(details(res)).toEqual([
        {
          issue: "CURRENCY_MISMATCH",
          description: "The currency code across plan mismatch",
          field: "/",
          location: "body",
        },
      ]);
      expect((await store.getSyncedPlans()).some((p) => p.name === name)).toBe(
        false,
      );
    },
  );

  it("boundary, cycles that disagree on currency are refused at create", async () => {
    // A plan holds one currency, which is what the reprice guard rests on.
    // Unrefused here, a trial in another currency would be served to a
    // caller in that currency and billed in the plan's.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Two currencies product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Two currencies",
      payment_preferences: {},
      billing_cycles: [
        {
          ...TRIAL_WEEKLY,
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "EUR" },
          },
        },
        REGULAR_MONTHLY,
      ],
    });

    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "CURRENCY_MISMATCH",
      field:
        "/billing_cycles/@sequence==1/pricing_scheme/fixed_price/currency_code",
      location: "body",
    });
    expect(
      (await store.getSyncedPlans()).some((p) => p.name === "Two currencies"),
    ).toBe(false);
  });

  it("boundary, a currency code that is not a code is a 400, not a mismatch", async () => {
    // The schema takes any three characters, so `usd` reaches the handler.
    // It is a typo, not another currency, and the capture endpoint answers
    // 400 INVALID_PARAMETER_VALUE for the same mistake on the same field.
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Lowercase code product",
    });
    const res = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name: "Lowercase code",
      payment_preferences: {},
      billing_cycles: [
        {
          ...REGULAR_MONTHLY,
          sequence: 1,
          pricing_scheme: {
            fixed_price: { value: "10.00", currency_code: "usd" },
          },
        },
      ],
    });

    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      issue: "INVALID_PARAMETER_VALUE",
      field:
        "/billing_cycles/@sequence==1/pricing_scheme/fixed_price/currency_code",
      value: "usd",
      location: "body",
    });
  });
});

describe("POST /v1/billing/plans/{id}/update-pricing-schemes", () => {
  it("rewrites the plan's price in place and answers 204", async () => {
    const planId = await createPlan({}, "29.00");
    const res = await call(
      "POST",
      ["v1", "billing", "plans", planId, "update-pricing-schemes"],
      {
        pricing_schemes: [
          {
            billing_cycle_sequence: 1,
            pricing_scheme: {
              fixed_price: { value: "39.50", currency_code: "USD" },
            },
          },
        ],
      },
    );
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();

    const plans = await store.getSyncedPlans();
    expect(plans.find((p) => p.id === planId)?.price?.amount).toBe(39.5);
  });

  /** A plan with a TRIAL at 1.00 (sequence 1) and a REGULAR at 29.00 (2). */
  async function trialAndRegularPlan(name: string): Promise<string> {
    const product = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: `${name} product`,
    });
    const created = await call("POST", ["v1", "billing", "plans"], {
      product_id: body(product).id,
      name,
      payment_preferences: {},
      billing_cycles: [
        {
          sequence: 1,
          tenure_type: "TRIAL",
          total_cycles: 1,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "1.00", currency_code: "USD" },
          },
        },
        {
          sequence: 2,
          tenure_type: "REGULAR",
          total_cycles: 0,
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          pricing_scheme: {
            fixed_price: { value: "29.00", currency_code: "USD" },
          },
        },
      ],
    });
    expect(created.status).toBe(201);
    return String(body(created).id);
  }

  function reprice(
    planId: string,
    sequence: number,
    value: string,
    currency = "USD",
  ): Promise<EmulatorResponse> {
    return call(
      "POST",
      ["v1", "billing", "plans", planId, "update-pricing-schemes"],
      {
        pricing_schemes: [
          {
            billing_cycle_sequence: sequence,
            pricing_scheme: {
              fixed_price: { value, currency_code: currency },
            },
          },
        ],
      },
    );
  }

  it("reprices the cycle the request names, and leaves the others alone", async () => {
    // The read serves the cycles the create declared, so a price edit that
    // stopped at the flattened column would leave the plan quoting the price
    // it was created with for ever (issue #370).
    const planId = await trialAndRegularPlan("Repriced");
    expect((await reprice(planId, 2, "45.00")).status).toBe(204);

    const read = await call("GET", ["v1", "billing", "plans", planId]);
    expect(cycles(read)).toMatchObject([
      { sequence: 1, pricing_scheme: { fixed_price: { value: "1.00" } } },
      { sequence: 2, pricing_scheme: { fixed_price: { value: "45.00" } } },
    ]);
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(45);
  });

  it("boundary, repricing the TRIAL alone: the plan still bills the REGULAR price", async () => {
    // The money assertion, not a field one: the plan price follows the cycle
    // a scheme NAMES, so a trial reprice must not become what a subscriber
    // is charged. Taking the last scheme in the request made it exactly that.
    const planId = await trialAndRegularPlan("Trial repriced");
    expect((await reprice(planId, 1, "5.00")).status).toBe(204);

    const read = await call("GET", ["v1", "billing", "plans", planId]);
    expect(cycles(read)).toMatchObject([
      { sequence: 1, pricing_scheme: { fixed_price: { value: "5.00" } } },
      { sequence: 2, pricing_scheme: { fixed_price: { value: "29.00" } } },
    ]);

    const stored = (await store.getSyncedPlans()).find((p) => p.id === planId);
    expect(stored?.price?.amount).toBe(29);
    // The trial cycle's own price moved, because that column is what
    // buildBillingCycles and the catalog page read.
    expect(stored?.trial).toEqual({ price: 5, days: 30 });

    const subscriptionId = await createSubscription(planId);
    expect((await approve(subscriptionId)).status).toBe(200);
    expect((await store.getSubscriberById(subscriptionId))?.price?.amount).toBe(
      29,
    );
  });

  it("boundary, a billing_cycle_sequence naming no cycle is refused, and writes nothing", async () => {
    const planId = await trialAndRegularPlan("Ghost sequence");
    const ghost = await reprice(planId, 7, "99.00");

    expect(ghost.status).toBe(422);
    expect(details(ghost)[0]).toMatchObject({
      issue: "INVALID_BILLING_CYCLE_SEQUENCE",
      field:
        "/pricing_schemes/@billing_cycle_sequence==7/billing_cycle_sequence",
      location: "body",
    });
    // A 204 for a sequence that reprices nothing is the worse answer: it
    // used to write 99 into the price column while the read kept 29.00.
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(29);
    const read = await call("GET", ["v1", "billing", "plans", planId]);
    expect(cycles(read)).toMatchObject([
      { sequence: 1, pricing_scheme: { fixed_price: { value: "1.00" } } },
      { sequence: 2, pricing_scheme: { fixed_price: { value: "29.00" } } },
    ]);
  });

  it("boundary, a scheme in another currency is refused, and writes nothing", async () => {
    // A plan holds one currency. Serving the stored cycle is what made the
    // served currency and the billed currency separable: EUR 40.00 on a USD
    // plan used to answer 204, read back as EUR, and bill 40.00 USD.
    const planId = await trialAndRegularPlan("Foreign currency");
    const foreign = await reprice(planId, 2, "40.00", "EUR");

    expect(foreign.status).toBe(422);
    expect(details(foreign)[0]).toMatchObject({
      issue: "CURRENCY_MISMATCH",
      field:
        "/pricing_schemes/@billing_cycle_sequence==2/pricing_scheme/fixed_price/currency_code",
      location: "body",
    });

    const stored = (await store.getSyncedPlans()).find((p) => p.id === planId);
    expect(stored?.price).toEqual({ amount: 29, currency: "USD" });
    const read = await call("GET", ["v1", "billing", "plans", planId]);
    expect(cycles(read)[1]).toMatchObject({
      pricing_scheme: {
        fixed_price: { value: "29.00", currency_code: "USD" },
      },
    });
  });

  it("boundary, a third decimal: the cycle serves the amount the plan bills", async () => {
    const planId = await trialAndRegularPlan("Rounded");
    expect((await reprice(planId, 2, "42.555")).status).toBe(204);

    // The column rounds to the cent, so a cycle carrying the raw string
    // would quote a price no subscriber is ever charged.
    const read = await call("GET", ["v1", "billing", "plans", planId]);
    expect(cycles(read)[1]).toMatchObject({
      pricing_scheme: {
        fixed_price: { value: "42.56", currency_code: "USD" },
      },
    });
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(42.56);
  });

  it("boundary, a plan that declared no cycles is repriced by sequence too", async () => {
    // A synced or seeded row has no stored list, but its read rebuilds
    // cycles that carry sequences, so the same rule applies to it: naming
    // the trial must not reprice the regular cycle, and a sequence the plan
    // does not have is still refused.
    await store.insertPlan({
      id: "P-SEEDED-REPRICE",
      name: "Seeded reprice",
      description: "Synced from PayPal",
      price: { amount: 29, currency: "USD" },
      interval: "MONTH",
      intervalCount: 1,
      subscribers: 0,
      status: "ACTIVE",
      createdAt: "2026-01-02T00:00:00.000Z",
      trial: { price: 0, days: 14 },
    });

    expect((await reprice("P-SEEDED-REPRICE", 1, "5.00")).status).toBe(204);
    const stored = (await store.getSyncedPlans()).find(
      (p) => p.id === "P-SEEDED-REPRICE",
    );
    expect(stored?.price?.amount).toBe(29);
    expect(stored?.trial).toEqual({ price: 5, days: 14 });
    // Still rebuilt, not converted into a plan with declared cycles.
    expect(stored?.billingCycles).toBeUndefined();

    expect((await reprice("P-SEEDED-REPRICE", 7, "99.00")).status).toBe(422);
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-SEEDED-REPRICE")
        ?.price?.amount,
    ).toBe(29);
  });

  it("boundary, a plan stored with no fixed price is priced in the currency the scheme names (#890)", async () => {
    // What a sync writes for a tiered plan: no price, so no currency either.
    // Its rebuilt REGULAR cycle carries no pricing scheme, and a reprice
    // gives it one rather than being refused against a currency it never had.
    await store.insertPlan({
      id: "P-UNPRICED-REPRICE",
      name: "Tiered",
      description: "Synced from PayPal",
      price: null,
      interval: "MONTH",
      intervalCount: 1,
      subscribers: 0,
      status: "ACTIVE",
      createdAt: "2026-01-03T00:00:00.000Z",
    });
    const path = ["v1", "billing", "plans", "P-UNPRICED-REPRICE"];
    expect(cycles(await call("GET", path))).toEqual([
      expect.not.objectContaining({ pricing_scheme: expect.anything() }),
    ]);

    expect(
      (await reprice("P-UNPRICED-REPRICE", 1, "12.00", "GBP")).status,
    ).toBe(204);
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === "P-UNPRICED-REPRICE")
        ?.price,
    ).toEqual({ amount: 12, currency: "GBP" });
    expect(cycles(await call("GET", path))[0]).toMatchObject({
      pricing_scheme: { fixed_price: { value: "12.00", currency_code: "GBP" } },
    });
  });

  it("boundary, a currency code that is not a code is a 400, not a mismatch", async () => {
    // Same rule as the capture endpoint, which refuses the same two values
    // on the same field: `usd` and three spaces both pass the schema's
    // three-character check and neither is another currency.
    const planId = await trialAndRegularPlan("Lowercase reprice");
    for (const code of ["usd", "   "]) {
      const res = await reprice(planId, 2, "40.00", code);
      expect(res.status, code).toBe(400);
      expect(details(res)[0], code).toMatchObject({
        issue: "INVALID_PARAMETER_VALUE",
        field:
          "/pricing_schemes/@billing_cycle_sequence==2/pricing_scheme/fixed_price/currency_code",
        location: "body",
      });
    }
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(29);
  });

  it("refuses a missing schemes array and a non-numeric price", async () => {
    const planId = await createPlan();
    const empty = await call("POST", [
      "v1",
      "billing",
      "plans",
      planId,
      "update-pricing-schemes",
    ]);
    // `pricing_schemes` is required by
    // openapi/billing_subscriptions_v1.json, so a bodyless call is refused
    // before the handler sees it — with PayPal's 400, not the emulator's
    // former 422.
    expect(empty.status).toBe(400);
    expect(details(empty)[0]).toMatchObject({
      field: "/pricing_schemes",
      location: "body",
      issue: "MISSING_REQUIRED_PARAMETER",
    });

    const negative = await call(
      "POST",
      ["v1", "billing", "plans", planId, "update-pricing-schemes"],
      {
        // `billing_cycle_sequence` is required by PayPal's document, so it
        // has to be here for the request to reach the handler's own rule:
        // the money pattern accepts "-1.00", PayPal's runtime does not.
        pricing_schemes: [
          {
            billing_cycle_sequence: 1,
            pricing_scheme: {
              fixed_price: { value: "-1.00", currency_code: "USD" },
            },
          },
        ],
      },
    );
    expect(negative.status).toBe(422);
    expect(at(details(negative), 0).description).toContain("non-negative");
    expect(details(negative)[0]).toMatchObject({
      field:
        "/pricing_schemes/@billing_cycle_sequence==1/pricing_scheme/fixed_price/value",
      location: "body",
    });
  });

  it("boundary, with two schemes the refusal names the one that is negative", async () => {
    // An error that does not say what to fix is half a message, and the
    // sibling refusals in this handler all name their scheme.
    const planId = await trialAndRegularPlan("Two schemes");
    const res = await call(
      "POST",
      ["v1", "billing", "plans", planId, "update-pricing-schemes"],
      {
        pricing_schemes: [
          {
            billing_cycle_sequence: 1,
            pricing_scheme: {
              fixed_price: { value: "2.00", currency_code: "USD" },
            },
          },
          {
            billing_cycle_sequence: 2,
            pricing_scheme: {
              fixed_price: { value: "-1.00", currency_code: "USD" },
            },
          },
        ],
      },
    );

    expect(res.status).toBe(422);
    expect(details(res)[0]).toMatchObject({
      issue: "INVALID_PARAMETER_VALUE",
      field:
        "/pricing_schemes/@billing_cycle_sequence==2/pricing_scheme/fixed_price/value",
      location: "body",
    });
    // Refused before any write: neither cycle moved.
    expect(
      cycles(await call("GET", ["v1", "billing", "plans", planId])),
    ).toMatchObject([
      { sequence: 1, pricing_scheme: { fixed_price: { value: "1.00" } } },
      { sequence: 2, pricing_scheme: { fixed_price: { value: "29.00" } } },
    ]);
  });

  it("404s an unknown plan", async () => {
    const res = await call(
      "POST",
      ["v1", "billing", "plans", "P-GHOST", "update-pricing-schemes"],
      {
        pricing_schemes: [
          {
            billing_cycle_sequence: 1,
            pricing_scheme: {
              fixed_price: { value: "1.00", currency_code: "USD" },
            },
          },
        ],
      },
    );
    expect(res.status).toBe(404);
  });

  it("boundary, the refusal order: which cycle, then which currency, then what value", async () => {
    // A scheme can be wrong three ways at once, and the sequence is the
    // part a caller can act on: being told a price is negative when the
    // cycle does not exist sends them to fix the wrong field. This walks
    // the reprice; the create's own order, where the first step is the
    // missing REGULAR cycle rather than a sequence, is not pinned here.
    const planId = await trialAndRegularPlan("Refusal order");

    const ghost = await call(
      "POST",
      ["v1", "billing", "plans", planId, "update-pricing-schemes"],
      {
        pricing_schemes: [
          {
            billing_cycle_sequence: 9,
            pricing_scheme: {
              fixed_price: { value: "-1.00", currency_code: "EUR" },
            },
          },
        ],
      },
    );
    expect(issue(ghost)).toBe("INVALID_BILLING_CYCLE_SEQUENCE");

    // The cycle exists, so the currency is the next thing wrong with it.
    const foreign = await reprice(planId, 2, "-1.00", "EUR");
    expect(issue(foreign)).toBe("CURRENCY_MISMATCH");

    // Only once the cycle and the currency are right does the value answer.
    const negative = await reprice(planId, 2, "-1.00");
    expect(issue(negative)).toBe("INVALID_PARAMETER_VALUE");

    // None of the three wrote anything.
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.price
        ?.amount,
    ).toBe(29);
  });
});

describe("PATCH /v1/billing/plans/{id}", () => {
  it("replaces name and description", async () => {
    const planId = await createPlan();
    const res = await handlers.handleEmulatorRequest(
      "PATCH",
      ["v1", "billing", "plans", planId],
      // The patch body is a JSON ARRAY; readBody hands arrays through.
      [
        { op: "replace", path: "/name", value: "Renamed Plan" },
        { op: "replace", path: "/description", value: "New copy" },
      ] as unknown as Record<string, unknown>,
      new URLSearchParams(),
      { headers: new Headers({ authorization: `Bearer ${token}` }) },
    );
    expect(res.status).toBe(204);

    const plans = await store.getSyncedPlans();
    expect(plans.find((p) => p.id === planId)).toMatchObject({
      name: "Renamed Plan",
      description: "New copy",
    });
  });

  function patch(
    planId: string,
    operations: unknown,
  ): Promise<EmulatorResponse> {
    return handlers.handleEmulatorRequest(
      "PATCH",
      ["v1", "billing", "plans", planId],
      operations as Record<string, unknown>,
      new URLSearchParams(),
      { headers: new Headers({ authorization: `Bearer ${token}` }) },
    );
  }

  it("boundary, accepts an empty patch and refuses a non-array one at the gate", async () => {
    const planId = await createPlan();
    // Measured credentialed on THIS route (#418, three probe rounds): `[]`
    // earns `204 No Content`. The handler used to refuse it 422
    // INVALID_PARAMETER_VALUE, a rule the document does not make (there is
    // no `minItems` on `patch_request`) and PayPal does not enforce. An
    // absent body arrives here the same way, which is what the handler's
    // array coercion is for.
    const empty = await patch(planId, []);
    expect(empty.status).toBe(204);
    expect(empty.body).toBeNull();
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.name,
    ).toBe("Test Plan");

    // A non-array body is the document's own type error, so the refusal moved
    // in front of the handler once the body was vendored (#257): the 400 and
    // the `"/"` pointer sandbox answers, instead of the handler's 422.
    const notAnArray = await patch(planId, { op: "replace" });
    expect(notAnArray.status).toBe(400);
    expect(at(details(notAnArray), 0)).toMatchObject({
      field: "/",
      issue: "MALFORMED_REQUEST_JSON",
    });
  });

  it("boundary, refuses move and copy with PayPal's name and the member's pointer", async () => {
    // The measured row, on the route it was measured on (#257 and #418,
    // credentialed): sandbox answers
    // `[{"op":"move","path":"/description","from":"/name"}]` with
    // `422 UNPROCESSABLE_ENTITY`, field `/0/op`, issue
    // `UNSUPPORTED_PATCH_OPERATION`, and `copy` the same whatever `from`
    // holds, including when it is absent. This emulator answered 422
    // INVALID_PARAMETER_VALUE with no field at all. Since the credentialed
    // run of 2026-10-01 (#612) sandbox also echoes the refused op as
    // `value`, `"move"` or `"copy"`.
    const planId = await createPlan();
    for (const operations of [
      [{ op: "move", path: "/description", from: "/name" }],
      [{ op: "copy", path: "/description", from: "/name" }],
      // No `from` at all, which sandbox refuses the same way: the op is
      // what is unsupported, not the document around it.
      [{ op: "move", path: "/description" }],
    ]) {
      const res = await patch(planId, operations);
      expect(res.status, JSON.stringify(operations)).toBe(422);
      expect(body(res).name, JSON.stringify(operations)).toBe(
        "UNPROCESSABLE_ENTITY",
      );
      expect(at(details(res), 0), JSON.stringify(operations)).toMatchObject({
        field: "/0/op",
        value: at(operations, 0).op,
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
    }
    // Nothing moved: the plan reads as it was created.
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId),
    ).toMatchObject({ name: "Test Plan", description: "" });
  });

  it("boundary, refuses at the gate what the document types: op, a blank op, a wrong-typed path and a member that is not an object", async () => {
    const planId = await createPlan();
    for (const [operations, expected] of [
      [
        [{ op: "banana", path: "/name", value: "x" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      // The blank pair, for the reason the subscription twin above gives:
      // the enum walk does not skip blanks, and `op` is the rule that
      // changed hands.
      [
        [{ op: "", path: "/name", value: "x" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      [
        [{ op: "   ", path: "/name", value: "x" }],
        { field: "/0/op", issue: "INVALID_PARAMETER_VALUE" },
      ],
      [
        [{ path: "/name", value: "x" }],
        { field: "/0/op", issue: "MISSING_REQUIRED_PARAMETER" },
      ],
      // The two names #418 measured: a `path` that is not a string is the
      // family's INVALID_PATCH_PATH and a member that is not an object is
      // MALFORMED_REQUEST_JSON, where the walker's own shape name for both
      // was INVALID_PARAMETER_SYNTAX.
      [
        [{ op: "replace", path: 42, value: "x" }],
        { field: "/0/path", issue: "INVALID_PATCH_PATH" },
      ],
      [["not an object"], { field: "/0", issue: "MALFORMED_REQUEST_JSON" }],
    ] as const) {
      const res = await patch(planId, operations);
      expect(res.status, JSON.stringify(operations)).toBe(400);
      expect(at(details(res), 0), JSON.stringify(operations)).toMatchObject(
        expected,
      );
    }
    // None of them was applied.
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.name,
    ).toBe("Test Plan");
  });

  it("boundary, applies a patch carrying a `from` the document types as a string", async () => {
    // Sandbox answers 204 to this patch, and refuses `move` and `copy` — the
    // only two ops that read a `from` — with `422 /0/op
    // UNSUPPORTED_PATCH_OPERATION` whatever it holds (#257, credentialed).
    // The field is therefore unreachable at PayPal, so `patch.from` is
    // `handlerOwned` in the slice and this case fails if the type is vendored
    // back.
    const planId = await createPlan();
    const res = await patch(planId, [
      { op: "replace", path: "/name", value: "Renamed", from: 42 },
    ]);
    expect(res.status).toBe(204);
    expect(
      (await store.getSyncedPlans()).find((p) => p.id === planId)?.name,
    ).toBe("Renamed");
  });

  it("refuses an op other than replace, and a non-string value", async () => {
    const planId = await createPlan();
    const wrongOp = await patch(planId, [
      { op: "add", path: "/name", value: "x" },
    ]);
    expect(wrongOp.status).toBe(422);
    expect(at(details(wrongOp), 0).description).toContain(
      "Unsupported patch op",
    );

    const wrongValue = await patch(planId, [
      { op: "replace", path: "/name", value: 7 },
    ]);
    expect(wrongValue.status).toBe(422);
    expect(at(details(wrongValue), 0).description).toContain(
      "must be a string",
    );
  });

  it("refuses a blank name, a blank path and any path PayPal would reject", async () => {
    const planId = await createPlan();
    const blank = await patch(planId, [
      { op: "replace", path: "/name", value: "   " },
    ]);
    expect(blank.status).toBe(422);
    expect(issue(blank)).toBe("INVALID_PARAMETER_VALUE");

    // A blank PATH is a legal string by the document, so the gate passes it
    // and the handler is still the one that refuses it. Both blanks are
    // probed because a rule that reads as enforced and is not is the defect
    // vendoring a body was meant to close, not to open somewhere else.
    for (const path of ["", "   "]) {
      const blankPath = await patch(planId, [
        { op: "replace", path, value: "x" },
      ]);
      expect(blankPath.status, JSON.stringify(path)).toBe(422);
      expect(issue(blankPath), JSON.stringify(path)).toBe("INVALID_PATCH_PATH");
    }

    const badPath = await patch(planId, [
      { op: "replace", path: "/price", value: "1.00" },
    ]);
    expect(badPath.status).toBe(422);
    expect(issue(badPath)).toBe("INVALID_PATCH_PATH");
  });

  it("404s an unknown plan", async () => {
    const res = await patch("P-GHOST", [
      { op: "replace", path: "/name", value: "x" },
    ]);
    expect(res.status).toBe(404);
  });
});

describe("plan activate / deactivate", () => {
  it("deactivates then reactivates a plan, keeping its id", async () => {
    const planId = await createPlan();

    const off = await call("POST", [
      "v1",
      "billing",
      "plans",
      planId,
      "deactivate",
    ]);
    expect(off.status).toBe(204);
    let plans = await store.getSyncedPlans();
    expect(plans.find((p) => p.id === planId)?.status).toBe("INACTIVE");

    const on = await call("POST", [
      "v1",
      "billing",
      "plans",
      planId,
      "activate",
    ]);
    expect(on.status).toBe(204);
    plans = await store.getSyncedPlans();
    expect(plans.find((p) => p.id === planId)?.status).toBe("ACTIVE");
  });

  it("refuses a transition to the status the plan already has", async () => {
    const planId = await createPlan();
    const res = await call("POST", [
      "v1",
      "billing",
      "plans",
      planId,
      "activate",
    ]);
    expect(res.status).toBe(422);
    expect(issue(res)).toBe("PLAN_STATUS_INVALID");
    expect(at(details(res), 0).description).toContain("already ACTIVE");
  });

  it("404s an unknown plan", async () => {
    const res = await call("POST", [
      "v1",
      "billing",
      "plans",
      "P-GHOST",
      "deactivate",
    ]);
    expect(res.status).toBe(404);
  });
});

// ─── Catalog products ────────────────────────────────────────────────────────

describe("catalog products", () => {
  it("creates a product with PayPal's own defaults and lists it back", async () => {
    const res = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Listed service",
      description: "For the list test",
    });
    expect(res.status).toBe(201);
    expect(body(res)).toMatchObject({
      name: "Listed service",
      description: "For the list test",
      type: "SERVICE",
      category: "SOFTWARE",
    });
    expect(String(body(res).id)).toMatch(/^PROD-/);

    const list = await call("GET", ["v1", "catalogs", "products"]);
    expect(list.status).toBe(200);
    const products = body(list).products as Array<{ id: string }>;
    expect(products.some((p) => p.id === body(res).id)).toBe(true);
    expect(body(list).total_items).toBe(products.length);
  });

  it("requires a name and a type", async () => {
    const res = await call("POST", ["v1", "catalogs", "products"], {});
    // `product_request_POST.required` is `["name", "type"]` in
    // openapi/catalogs_products_v1.json — the emulator used to default the
    // type to SERVICE and accept the request sandbox refuses.
    expect(res.status).toBe(400);
    expect(details(res).map((d) => [d.field, d.issue])).toEqual([
      ["/name", "MISSING_REQUIRED_PARAMETER"],
      ["/type", "MISSING_REQUIRED_PARAMETER"],
    ]);
  });

  it("enforces PayPal's 6–50 character bound on a supplied id", async () => {
    // Catalog Products v1 has not been probed on this axis, so both bounds
    // keep the name PayPal's own published 400 example carries. The
    // INVALID_STRING_MAX_LENGTH measured for an over-long `note` (#228) is
    // Subscriptions v1's, and one `note` on one family licenses nothing here
    // — Orders v2 is measured answering the length vocabulary, which makes a
    // family split evidence rather than caution.
    const short = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      id: "TINY",
      name: "Too short",
    });
    expect(short.status).toBe(400);
    expect(details(short)[0]).toMatchObject({
      field: "/id",
      value: "TINY",
      location: "body",
      issue: "INVALID_STRING_LENGTH",
    });

    const long = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      id: "P".repeat(51),
      name: "Too long",
    });
    expect(long.status).toBe(400);
    expect(issue(long)).toBe("INVALID_STRING_LENGTH");
  });
});

describe("PATCH /v1/catalogs/products/{id}", () => {
  async function product(): Promise<string> {
    const created = await call("POST", ["v1", "catalogs", "products"], {
      type: "SERVICE",
      name: "Patchable service",
      description: "Before the patch",
      category: "SOFTWARE",
    });
    expect(created.status).toBe(201);
    return String(body(created).id);
  }

  function patch(id: string, operations: unknown): Promise<EmulatorResponse> {
    return call(
      "PATCH",
      ["v1", "catalogs", "products", id],
      operations as Record<string, unknown>,
    );
  }

  it("replaces the description and the category, keeping the id and the name", async () => {
    const id = await product();
    const res = await patch(id, [
      { op: "replace", path: "/description", value: "After the patch" },
      { op: "replace", path: "/category", value: "DIGITAL_GOODS" },
    ]);
    // 204 No Content, as PayPal answers.
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();

    const read = await call("GET", ["v1", "catalogs", "products", id]);
    expect(body(read)).toMatchObject({
      id,
      name: "Patchable service",
      description: "After the patch",
      category: "DIGITAL_GOODS",
    });
  });

  it("boundary, accepts an empty patch with the 204 PayPal answers", async () => {
    // Measured credentialed on this route (#418, three probe rounds), the
    // same answer the plan and subscription patches give. This handler used
    // to refuse it 400 INVALID_PARAMETER_VALUE at `/`.
    const id = await product();
    const res = await patch(id, []);
    expect(res.status).toBe(204);
    expect(
      body(await call("GET", ["v1", "catalogs", "products", id])),
    ).toMatchObject({ description: "Before the patch" });
  });

  it("boundary, refuses move and copy with PayPal's name and the member's pointer", async () => {
    const id = await product();
    for (const op of ["move", "copy"]) {
      const res = await patch(id, [
        { op, path: "/description", from: "/name" },
      ]);
      expect(res.status, op).toBe(422);
      expect(body(res).name, op).toBe("UNPROCESSABLE_ENTITY");
      expect(at(details(res), 0), op).toMatchObject({
        field: "/0/op",
        value: op,
        issue: "UNSUPPORTED_PATCH_OPERATION",
      });
    }
  });

  it("boundary, refuses at the gate a wrong-typed path and a member that is not an object", async () => {
    const id = await product();
    for (const [operations, expected] of [
      [
        [{ op: "replace", path: 42, value: "x" }],
        { field: "/0/path", issue: "INVALID_PATCH_PATH" },
      ],
      [["not an object"], { field: "/0", issue: "MALFORMED_REQUEST_JSON" }],
    ] as const) {
      const res = await patch(id, operations);
      expect(res.status, JSON.stringify(operations)).toBe(400);
      expect(at(details(res), 0), JSON.stringify(operations)).toMatchObject(
        expected,
      );
    }
  });

  it("refuses a path PayPal does not patch, and 404s an unknown product", async () => {
    const id = await product();
    const name = await patch(id, [
      { op: "replace", path: "/name", value: "Renamed" },
    ]);
    expect(name.status).toBe(400);
    expect(issue(name)).toBe("FIELD_NOT_PATCHABLE");

    const ghost = await patch("PROD-GHOST", [
      { op: "replace", path: "/description", value: "x" },
    ]);
    expect(ghost.status).toBe(404);
  });
});

// ─── Webhook endpoint management ─────────────────────────────────────────────

describe("webhook endpoint management", () => {
  it("registers, lists and deletes an endpoint", async () => {
    const created = await call("POST", ["v1", "notifications", "webhooks"], {
      url: "https://app.example.com/webhooks/paypal",
      event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
    });
    expect(created.status).toBe(201);
    const id = String(body(created).id);
    expect(id).toMatch(/^WH-MOCK-EP-/);
    // PayPal decorates each event type with its own published description.
    expect(body(created).event_types).toEqual([
      {
        name: "PAYMENT.CAPTURE.COMPLETED",
        description: "A payment capture completes.",
      },
    ]);
    expect(
      (await store.getSyncedWebhookEndpoints()).some((e) => e.id === id),
    ).toBe(true);

    const list = await call("GET", ["v1", "notifications", "webhooks"]);
    expect(list.status).toBe(200);
    const registered = (
      body(list).webhooks as Array<Record<string, unknown>>
    ).find((w) => w.id === id);
    expect(registered).toMatchObject({
      url: "https://app.example.com/webhooks/paypal",
      event_types: [{ name: "PAYMENT.CAPTURE.COMPLETED" }],
    });

    const deleted = await call("DELETE", [
      "v1",
      "notifications",
      "webhooks",
      id,
    ]);
    expect(deleted.status).toBe(204);
    expect(
      (await store.getSyncedWebhookEndpoints()).some((e) => e.id === id),
    ).toBe(false);
  });

  it("requires a url and a non-empty event_types list", async () => {
    const res = await call("POST", ["v1", "notifications", "webhooks"], {});
    expect(res.status).toBe(400);
    expect(details(res).map((d) => d.field)).toEqual(["/url", "/event_types"]);
  });

  it("refuses a url that is not absolute http(s)", async () => {
    for (const url of ["/webhooks", "ftp://example.com/hook", "not a url"]) {
      const res = await call("POST", ["v1", "notifications", "webhooks"], {
        url,
        event_types: [{ name: "*" }],
      });
      expect(res.status).toBe(400);
      expect(details(res)[0]).toMatchObject({
        field: "/url",
        issue: "INVALID_PARAMETER_SYNTAX",
      });
    }
  });

  it("refuses an event type with no name", async () => {
    const res = await call("POST", ["v1", "notifications", "webhooks"], {
      url: "http://localhost:3000/hook",
      event_types: [{}],
    });
    // `event_type.required` is `["name"]` in
    // openapi/notifications_webhooks_v1.json. The emulator used to read a
    // nameless entry as the `*` wildcard, so an endpoint that sandbox refuses
    // registered offline and then received nothing.
    expect(res.status).toBe(400);
    expect(details(res)[0]).toMatchObject({
      field: "/event_types/0/name",
      location: "body",
      issue: "MISSING_REQUIRED_PARAMETER",
    });
  });

  it("subscribes to every event when asked for the wildcard", async () => {
    const res = await call("POST", ["v1", "notifications", "webhooks"], {
      url: "http://localhost:3000/hook",
      event_types: [{ name: "*" }],
    });
    expect(res.status).toBe(201);
    // `*` is a subscription to everything rather than an event name, so
    // there is no published description to carry.
    expect(body(res).event_types).toEqual([{ name: "*" }]);
  });

  it("404s a delete of an endpoint it never registered", async () => {
    const res = await call("DELETE", [
      "v1",
      "notifications",
      "webhooks",
      "WH-MOCK-EP-GHOST",
    ]);
    expect(res.status).toBe(404);
  });
});

// ─── verify-webhook-signature ────────────────────────────────────────────────

describe("POST /v1/notifications/verify-webhook-signature", () => {
  /**
   * A delivery signed exactly as the emulator produces one: PayPal's
   * certificate scheme, so `webhook_id` is part of the signed string and the
   * caller has to present the id the delivery was signed as (the emulator
   * states it in `x-paypal-emulator-webhook-id`).
   */
  function signedDelivery(payload: Record<string, unknown>) {
    const rawBody = JSON.stringify(payload);
    const transmissionId = "PAYPAL-EMULATOR-VERIFY-1";
    const transmissionTime = new Date().toISOString();
    const headers = events.buildWebhookHeaders(
      transmissionId,
      transmissionTime,
      rawBody,
    );
    return {
      auth_algo: headers["paypal-auth-algo"],
      cert_url: headers["paypal-cert-url"],
      transmission_id: transmissionId,
      transmission_sig: headers["paypal-transmission-sig"],
      transmission_time: transmissionTime,
      webhook_id: headers["x-paypal-emulator-webhook-id"],
      webhook_event: payload,
    };
  }

  const event = { id: "EVT-1", event_type: "PAYMENT.CAPTURE.COMPLETED" };

  it("verifies an untampered PayPal Emulator-signed delivery", async () => {
    const res = await call(
      "POST",
      ["v1", "notifications", "verify-webhook-signature"],
      signedDelivery(event),
    );
    expect(res.status).toBe(200);
    expect(body(res).verification_status).toBe("SUCCESS");
  });

  it("FAILUREs a tampered payload, id, timestamp, webhook id or signature", async () => {
    const base = signedDelivery(event);
    const tampered = [
      {
        ...base,
        webhook_event: { ...event, event_type: "PAYMENT.SALE.DENIED" },
      },
      { ...base, transmission_id: "PAYPAL-EMULATOR-VERIFY-2" },
      { ...base, transmission_time: new Date(0).toISOString() },
      { ...base, transmission_sig: "AAAA" },
      // The certificate scheme signs the webhook id, so a delivery meant for
      // another endpoint does not verify at this one.
      { ...base, webhook_id: "WH-MOCK-EP-OTHER" },
    ];
    for (const payload of tampered) {
      const res = await call(
        "POST",
        ["v1", "notifications", "verify-webhook-signature"],
        payload,
      );
      expect(res.status).toBe(200);
      expect(body(res).verification_status).toBe("FAILURE");
    }
  });

  it("refuses a request missing any of PayPal's seven fields", async () => {
    const res = await call("POST", [
      "v1",
      "notifications",
      "verify-webhook-signature",
    ]);
    expect(res.status).toBe(400);
    expect(details(res).map((d) => d.field)).toEqual([
      "/auth_algo",
      "/cert_url",
      "/transmission_id",
      "/transmission_sig",
      "/transmission_time",
      "/webhook_id",
      "/webhook_event",
    ]);
  });

  it("agrees with the signer it shares a key with", async () => {
    const transmissionTime = new Date().toISOString();
    const transmissionSig = signature.signWebhookDelivery(
      "PAYPAL-EMULATOR-AGREE-1",
      transmissionTime,
      JSON.stringify(event),
    );
    const res = await call(
      "POST",
      ["v1", "notifications", "verify-webhook-signature"],
      {
        auth_algo: "SHA256withRSA",
        cert_url: "https://api.sandbox.paypal.com/cert.pem",
        transmission_id: "PAYPAL-EMULATOR-AGREE-1",
        transmission_sig: transmissionSig,
        transmission_time: transmissionTime,
        webhook_id: "WH-PAYPAL-EMULATOR",
        webhook_event: event,
      },
    );
    expect(body(res).verification_status).toBe("SUCCESS");
  });
});
