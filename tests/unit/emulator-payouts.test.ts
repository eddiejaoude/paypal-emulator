/**
 * Payouts v1 — the batch and item state machine, and the shapes PayPal
 * documents for each response.
 *
 * The two time-travel steps are Server Actions, and their last statement is a
 * `revalidatePath` that only exists inside a request — so outside one they
 * resolve with that as their error. The assertions below therefore read the
 * STORE after each step, which is the claim that matters anyway (the refusal
 * paths, which return before any revalidation, are asserted on directly).
 *
 * The interesting claims here are the ones a friendlier mock would get wrong:
 * the create carries the header WITHOUT items, a duplicate sender_batch_id is
 * refused with a link to the original, a batch closes SUCCESS even with a
 * failed item inside it, and only an UNCLAIMED item can be cancelled.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as PayoutActionsModule from "@/app/actions/payout";
import type * as PayoutStoreModule from "@/lib/payout-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { PAYMENTS_V1_UPGRADE_GUIDE } from "@/lib/paypal-errors";

// The actions refuse a non-local caller (assertLocalRequest, #525), which
// needs a request context to read a Host from: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

tempDataDir("payouts", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let store: typeof PayoutStoreModule;
let actions: typeof PayoutActionsModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/payout-store");
  actions = await import("@/app/actions/payout");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

let batchCounter = 0;

/** Create a batch whose items carry the given amounts; returns its id. */
async function createBatch(values: string[]): Promise<string> {
  batchCounter += 1;
  const created = await call("POST", ["v1", "payments", "payouts"], {
    sender_batch_header: {
      sender_batch_id: `spec-batch-${batchCounter}`,
      email_subject: "You have money",
    },
    items: values.map((value, index) => ({
      recipient_type: "EMAIL",
      receiver: `payee-${index}@example.com`,
      amount: { currency: "USD", value },
      sender_item_id: `spec-item-${batchCounter}-${index}`,
    })),
  });
  expect(created.status).toBe(201);
  const header = body(created).batch_header as Record<string, unknown>;
  return String(header.payout_batch_id);
}

describe("POST /v1/payments/payouts", () => {
  it("answers 201 with the batch header and a link, and no items", async () => {
    batchCounter += 1;
    const created = await call("POST", ["v1", "payments", "payouts"], {
      sender_batch_header: { sender_batch_id: `spec-shape-${batchCounter}` },
      items: [
        {
          recipient_type: "EMAIL",
          receiver: "payee@example.com",
          amount: { currency: "USD", value: "120.00" },
        },
      ],
    });
    expect(created.status).toBe(201);
    // PayPal returns the header and a link here — NOT the items.
    expect(Object.keys(body(created)).sort()).toEqual([
      "batch_header",
      "links",
    ]);
    const header = body(created).batch_header as Record<string, unknown>;
    expect(header.batch_status).toBe("PENDING");
    expect(header.amount).toEqual({ currency_code: "USD", value: "120.00" });
    // Zero until the batch processes, exactly as documented.
    expect(header.fees).toEqual({ currency_code: "USD", value: "0.00" });
    expect(header.sender_batch_header).toMatchObject({
      sender_batch_id: `spec-shape-${batchCounter}`,
    });
  });

  it("refuses an under-specified batch with one detail per problem", async () => {
    // Every refusal on this endpoint is the handler's: the Payouts v1 slice
    // is vendored `gate: false` (#227), because sandbox answers a payout
    // schema violation VALIDATION_ERROR rather than INVALID_REQUEST.
    const invalid = await call("POST", ["v1", "payments", "payouts"], {
      items: [{ amount: { currency: "usd" } }],
    });
    expect(invalid.status).toBe(400);
    expect(body(invalid).name).toBe("INVALID_REQUEST");
    const fields = (body(invalid).details as Array<{ field: string }>).map(
      (d) => d.field,
    );
    expect(fields).toContain("/sender_batch_header/sender_batch_id");
    expect(fields).toContain("/items/0/receiver");
    expect(fields).toContain("/items/0/amount/value");
    expect(fields).toContain("/items/0/amount/currency");

    // An empty list is a missing one here, because `requiredList` is what
    // answers it. The vendored `minItems: 1` would have called it
    // INVALID_ARRAY_MIN_ITEMS; the slice is not gated, so it says nothing,
    // and this family's names are not PayPal's either way.
    const noItems = await call("POST", ["v1", "payments", "payouts"], {
      sender_batch_header: { sender_batch_id: "spec-empty-items" },
      items: [],
    });
    expect(noItems.status).toBe(400);
    expect(
      (body(noItems).details as Array<{ field: string; issue: string }>).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/items", "MISSING_REQUIRED_PARAMETER"]]);
  });

  it("refuses a blank sender_batch_id and a blank receiver", async () => {
    // Both blanks, both refused, and neither by a schema: `sender_batch_id`
    // is optional inside a required header with `minLength: 0` and
    // `pattern: ^.*$`, and `receiver` is the same — so if this family were
    // ever gated and these rules deleted, `""` and `"   "` would both pass
    // (PR #224's trap). Sandbox refuses both too, in its own envelope.
    for (const blank of ["", "   "]) {
      const refused = await call("POST", ["v1", "payments", "payouts"], {
        sender_batch_header: { sender_batch_id: blank },
        items: [
          {
            receiver: blank,
            recipient_type: "POST",
            amount: { currency: "usd", value: "-5" },
          },
        ],
      });
      expect(refused.status, JSON.stringify(blank)).toBe(400);
      expect(
        (body(refused).details as Array<{ field: string; issue: string }>).map(
          (d) => [d.field, d.issue],
        ),
        JSON.stringify(blank),
      ).toEqual([
        ["/sender_batch_header/sender_batch_id", "MISSING_REQUIRED_PARAMETER"],
        ["/items/0/receiver", "MISSING_REQUIRED_PARAMETER"],
        ["/items/0/amount/value", "INVALID_PARAMETER_SYNTAX"],
        ["/items/0/amount/currency", "INVALID_PARAMETER_SYNTAX"],
        ["/items/0/recipient_type", "INVALID_PARAMETER_VALUE"],
      ]);
    }

    // The control: the same batch with real values is created.
    const ok = await call("POST", ["v1", "payments", "payouts"], {
      sender_batch_header: { sender_batch_id: "spec-blank-control" },
      items: [
        {
          receiver: "payee@example.com",
          recipient_type: "EMAIL",
          amount: { currency: "USD", value: "5.00" },
        },
      ],
    });
    expect(ok.status).toBe(201);
  });

  it("refuses an amount too large to be a number instead of storing it", async () => {
    // AMOUNT_VALUE has no length cap and this slice is ungated, so 400 digits
    // match the pattern and parse to Infinity. The handler reads the amount
    // with a bare Number() (#526), so the refusal must come first: before it,
    // this request reached the store and threw a RangeError there.
    const refused = await call("POST", ["v1", "payments", "payouts"], {
      sender_batch_header: { sender_batch_id: "spec-out-of-range" },
      items: [
        {
          receiver: "payee@example.com",
          recipient_type: "EMAIL",
          amount: { currency: "USD", value: `1${"0".repeat(400)}` },
        },
      ],
    });
    expect(refused.status).toBe(400);
    expect(
      (body(refused).details as Array<{ field: string; issue: string }>).map(
        (d) => [d.field, d.issue],
      ),
    ).toEqual([["/items/0/amount/value", "INVALID_PARAMETER_SYNTAX"]]);
    expect(
      await store.getPayoutBatchBySenderBatchId("spec-out-of-range"),
    ).toBeNull();
  });

  it("refuses a duplicate sender_batch_id and links to the original", async () => {
    const id = await createBatch(["55.00"]);
    const duplicate = await call("POST", ["v1", "payments", "payouts"], {
      sender_batch_header: { sender_batch_id: `spec-batch-${batchCounter}` },
      items: [
        {
          recipient_type: "EMAIL",
          receiver: "payee-0@example.com",
          amount: { currency: "USD", value: "55.00" },
        },
      ],
    });
    expect(duplicate.status).toBe(400);
    const links = body(duplicate).links as Array<{ href: string }>;
    expect(links.some((link) => link.href.includes(id))).toBe(true);
    // The original is the only batch under that sender id.
    expect(
      (await store.getPayoutBatchBySenderBatchId(`spec-batch-${batchCounter}`))
        ?.id,
    ).toBe(id);
  });
});

describe("the batch lifecycle", () => {
  it("processes, settles each item by its amount, then closes SUCCESS", async () => {
    // .00 succeeds, .09 fails, .49 goes unclaimed, .79 is blocked.
    const id = await createBatch(["100.00", "60.09", "40.49", "20.79"]);

    await actions.processPayoutBatchAction(id);
    const processing = await store.getPayoutBatchById(id);
    expect(processing?.status).toBe("PROCESSING");
    // The fee appears only once processing starts: 2% per item.
    expect(processing?.fees).toBe(4.43);

    await actions.completePayoutBatchAction(id);
    const done = await store.getPayoutBatchById(id);
    // A batch closes SUCCESS even holding a failed item — PayPal's own rule.
    expect(done?.status).toBe("SUCCESS");
    expect(done?.completedAt).toBeTruthy();
    const byAmount = new Map(done?.items.map((i) => [i.amount, i]));
    expect(byAmount.get(100)?.status).toBe("SUCCESS");
    expect(byAmount.get(60.09)?.status).toBe("FAILED");
    expect(byAmount.get(40.49)?.status).toBe("UNCLAIMED");
    expect(byAmount.get(20.79)?.status).toBe("BLOCKED");
    // Only the payout that moved money gets a transaction id.
    expect(byAmount.get(100)?.transactionId).toBeTruthy();
    expect(byAmount.get(60.09)?.transactionId).toBeUndefined();
    expect(byAmount.get(60.09)?.errorName).toBe("RECEIVER_UNREGISTERED");
  });

  it("denies the whole batch on a .19 amount, paying nothing", async () => {
    const id = await createBatch(["90.19", "10.00"]);
    await actions.processPayoutBatchAction(id);

    const denied = await store.getPayoutBatchById(id);
    expect(denied?.status).toBe("DENIED");
    // Nothing processed, so no fee and no item moved.
    expect(denied?.fees).toBe(0);
    expect(denied?.items.every((item) => item.status === "PENDING")).toBe(true);

    // A denied batch is finished — neither step applies to it again, and
    // both refuse before any revalidation, so the result itself is readable.
    const reprocess = await actions.processPayoutBatchAction(id);
    expect(reprocess.success).toBe(false);
    expect(reprocess.success === false && reprocess.error).toContain("DENIED");
    expect((await actions.completePayoutBatchAction(id)).success).toBe(false);
  });
});

describe("payout items", () => {
  it("reads an item, and cancels only an UNCLAIMED one", async () => {
    const id = await createBatch(["70.00", "30.49"]);
    await actions.processPayoutBatchAction(id);
    await actions.completePayoutBatchAction(id);

    const batch = await store.getPayoutBatchById(id);
    const succeeded = batch?.items.find((i) => i.status === "SUCCESS");
    const unclaimed = batch?.items.find((i) => i.status === "UNCLAIMED");
    expect(succeeded && unclaimed).toBeTruthy();

    const read = await call("GET", [
      "v1",
      "payments",
      "payouts-item",
      String(unclaimed?.id),
    ]);
    expect(read.status).toBe(200);
    // The sender's instruction is NESTED, as PayPal nests it.
    expect(body(read).transaction_status).toBe("UNCLAIMED");
    expect(body(read).payout_item).toMatchObject({
      recipient_type: "EMAIL",
      amount: { currency_code: "USD", value: "30.49" },
    });
    expect(
      (body(read).links as Array<{ rel: string }>).map((l) => l.rel),
    ).toEqual(["self", "cancel", "batch"]);

    // Cancel: the documented outcome is RETURNED, not CANCELLED.
    const cancelled = await call("POST", [
      "v1",
      "payments",
      "payouts-item",
      String(unclaimed?.id),
      "cancel",
    ]);
    expect(cancelled.status).toBe(200);
    expect(body(cancelled).transaction_status).toBe("RETURNED");

    // A landed payout cannot be clawed back here.
    const refused = await call("POST", [
      "v1",
      "payments",
      "payouts-item",
      String(succeeded?.id),
      "cancel",
    ]);
    expect(refused.status).toBe(422);
  });

  it("404s an unknown batch and an unknown item", async () => {
    expect(
      (await call("GET", ["v1", "payments", "payouts", "PAYOUT-NOPE"])).status,
    ).toBe(404);
    expect(
      (await call("GET", ["v1", "payments", "payouts-item", "ITEM-NOPE"]))
        .status,
    ).toBe(404);
  });
});

/**
 * Payments v1 shares `/v1/payments` with Payouts v1 and is not served (#1032):
 * the router's 404 for it is the ordinary unserved-route answer, byte for byte
 * apart from a message that goes on to say why, and the Payouts routes beside
 * it are untouched.
 */
describe("Payments v1 beside Payouts v1", () => {
  const UNSERVED_PREFIX = "No mock handler";

  it("404s a v1 payment like any unserved route, and its message says why", async () => {
    const legacy = await call("POST", ["v1", "payments", "payment"], {
      intent: "sale",
    });
    const generic = await call("POST", ["v9", "not", "a", "real", "endpoint"]);

    expect(legacy.status).toBe(404);
    // Same envelope as any unserved route: the same fields, and the same
    // name, details and links. Only the message (and the per-call debug_id)
    // differ.
    const answer = body(legacy);
    const unserved = body(generic);
    expect(Object.keys(answer).sort()).toEqual(Object.keys(unserved).sort());
    expect(answer.name).toBe("RESOURCE_NOT_FOUND");
    expect(answer.name).toBe(unserved.name);
    expect(answer.details).toEqual(unserved.details);
    expect(answer.links).toEqual(unserved.links);

    const text = String(answer.message);
    expect(
      text.startsWith(`${UNSERVED_PREFIX} for POST /v1/payments/payment.`),
    ).toBe(true);
    expect(text).toMatch(/deprecated Payments v1/);
    expect(text).toMatch(/emulator does not serve it/);
    expect(text).toMatch(/Orders v2/);
    expect(text).toContain(PAYMENTS_V1_UPGRADE_GUIDE);
  });

  it.each([
    ["a longer segment", ["v1", "payments", "paymentx"]],
    ["the catch-all example", ["v9", "not", "a", "real", "endpoint"]],
  ])(
    "boundary: %s keeps the plain unserved message",
    async (_name, segments) => {
      const answer = await call("POST", segments);
      expect(answer.status).toBe(404);
      expect(body(answer).message).toBe(
        `${UNSERVED_PREFIX} for POST /${segments.join("/")}`,
      );
    },
  );

  it("boundary: Payouts v1 is still served, and its own 404 names no deprecation", async () => {
    const id = await createBatch(["12.00"]);
    const batch = await call("GET", ["v1", "payments", "payouts", id]);
    expect(batch.status).toBe(200);
    const item = await call("GET", [
      "v1",
      "payments",
      "payouts-item",
      "ITEM-NOPE",
    ]);
    expect(item.status).toBe(404);
    expect(String(body(item).message)).not.toMatch(/Payments v1/);
  });
});
