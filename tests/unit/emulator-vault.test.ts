/**
 * The vault (Payment Method Tokens v3) and the card payment source.
 *
 * Both halves of #45 are here because they meet: a card save produces a
 * token, a token pays for an order, and an order's capture can produce a
 * token. What is pinned is what an integration would otherwise learn the hard
 * way against sandbox:
 *
 *   • a setup token for a PayPal wallet is PAYER_ACTION_REQUIRED and offers
 *     an `approve` link; exchanging it before the buyer approves is PayPal's
 *     own `422 INVALID_SETUP_TOKEN`;
 *   • a card save with no verification is APPROVED at once and offers
 *     `confirm` instead;
 *   • the setup token is CONSUMED by the exchange, so one consent cannot mint
 *     two saved methods;
 *   • a plain card order is charged INSIDE the create call (`COMPLETED`, with
 *     the capture in the purchase unit), or authorized there for intent
 *     AUTHORIZE, so a later `/authorize` is refused: there is no approve leg;
 *   • a 3D Secure step-up card parks in PAYER_ACTION_REQUIRED with a
 *     `payer-action` link, refuses capture until the buyer authenticates, and
 *     only then reports `authentication_result`;
 *   • a rejection trigger in the card's name declines the CAPTURE while the
 *     ORDER still reads COMPLETED, carrying the documented processor response.
 *
 * Real SQLite in a temp dir, driven through handleEmulatorRequest.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as EventsModule from "@/lib/emulator/events";
import type * as VaultStoreModule from "@/lib/vault-store";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { at } from "../support/at";

tempDataDir("vault", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let handlers: typeof HandlersModule;
let events: typeof EventsModule;
let vaultStore: typeof VaultStoreModule;
let syncStore: typeof SyncStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  events = await import("@/lib/emulator/events");
  vaultStore = await import("@/lib/vault-store");
  syncStore = await import("@/lib/sync-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

/**
 * An authenticated request asking for `return=representation`, because the
 * assertions below read the whole order. The minimal default is held in
 * tests/unit/emulator-prefer.test.ts.
 */
function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> | unknown[] = {},
  query = new URLSearchParams(),
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload as Record<string, unknown>,
    query,
    {
      headers: new Headers({
        authorization: `Bearer ${token}`,
        prefer: "return=representation",
      }),
    },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

function links(res: EmulatorResponse): Record<string, string> {
  const raw = body(res).links;
  const entries = Array.isArray(raw) ? raw : [];
  return Object.fromEntries(
    entries.map((link) => {
      const l = link as { rel?: string; href?: string };
      return [String(l.rel), String(l.href)];
    }),
  );
}

function source(res: EmulatorResponse): Record<string, unknown> {
  return (body(res).payment_source ?? {}) as Record<string, unknown>;
}

function card(res: EmulatorResponse): Record<string, unknown> {
  return (source(res).card ?? {}) as Record<string, unknown>;
}

/** `purchase_units[0].payments.<list>`, or an empty list. */
function payments(
  res: EmulatorResponse,
  list: "captures" | "authorizations",
): Array<Record<string, unknown>> {
  const units = body(res).purchase_units;
  const unit = (Array.isArray(units) ? units[0] : {}) as Record<
    string,
    unknown
  >;
  const found = ((unit.payments ?? {}) as Record<string, unknown>)[list];
  return Array.isArray(found) ? (found as Array<Record<string, unknown>>) : [];
}

/** PayPal's plain approved test card. */
const PLAIN_CARD = {
  number: "4012888888881881",
  expiry: "2030-01",
  name: "Ada Lovelace",
};

/** Test case 7 — the successful STEP-UP, so a challenge is required. */
const STEP_UP_CARD = { number: "4868719166101368", expiry: "2030-01" };

/** Test case 1 — frictionless success, authenticated inside the create call. */
const FRICTIONLESS_CARD = { number: "4868719196829038", expiry: "2030-01" };

function orderRequest(
  paymentSource: Record<string, unknown>,
  value = "42.00",
  intent = "CAPTURE",
) {
  return {
    intent,
    purchase_units: [{ amount: { currency_code: "USD", value } }],
    payment_source: paymentSource,
  };
}

describe("setup tokens", () => {
  it("asks for buyer approval for a PayPal wallet, and offers confirm after", async () => {
    const created = await call("POST", ["v3", "vault", "setup-tokens"], {
      customer: { merchant_customer_id: "buyer@personal.example.com" },
      payment_source: {
        paypal: {
          usage_type: "MERCHANT",
          usage_pattern: "SUBSCRIPTION_PREPAID",
          description: "PayPal Emulator subscription",
        },
      },
    });

    expect(created.status).toBe(201);
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(links(created).approve).toContain("/approve?token=");
    expect(links(created).confirm).toBeUndefined();
    const paypal = (source(created).paypal ?? {}) as Record<string, unknown>;
    expect(paypal.usage_type).toBe("MERCHANT");
    expect(paypal.usage_pattern).toBe("SUBSCRIPTION_PREPAID");

    const setupId = String(body(created).id);

    // Exchanging an unapproved setup token is PayPal's own refusal.
    const early = await call("POST", ["v3", "vault", "payment-tokens"], {
      payment_source: { token: { id: setupId, type: "SETUP_TOKEN" } },
    });
    expect(early.status).toBe(422);
    expect(at(body(early).details as Array<{ issue: string }>, 0).issue).toBe(
      "INVALID_SETUP_TOKEN",
    );

    // The buyer approves — the same leg every other offline flow uses.
    const approved = await call(
      "GET",
      ["approve"],
      {},
      new URLSearchParams({ token: setupId }),
    );
    expect(approved.status).toBe(200);

    const read = await call("GET", ["v3", "vault", "setup-tokens", setupId]);
    expect(body(read).status).toBe("APPROVED");
    expect(links(read).confirm).toContain("/v3/vault/payment-tokens");
    expect(links(read).approve).toBeUndefined();

    const exchanged = await call("POST", ["v3", "vault", "payment-tokens"], {
      payment_source: { token: { id: setupId, type: "SETUP_TOKEN" } },
    });
    expect(exchanged.status).toBe(201);
    expect(links(exchanged).delete).toContain("/v3/vault/payment-tokens/");
    // A payment token has no status: it exists, therefore it is vaulted.
    expect(body(exchanged).status).toBeUndefined();

    // The setup token is spent — one consent, one saved method.
    const replay = await call("POST", ["v3", "vault", "payment-tokens"], {
      payment_source: { token: { id: setupId, type: "SETUP_TOKEN" } },
    });
    expect(replay.status).toBe(422);
  });

  it("approves a card save with no verification immediately", async () => {
    const created = await call("POST", ["v3", "vault", "setup-tokens"], {
      payment_source: { card: PLAIN_CARD },
    });
    expect(created.status).toBe(201);
    expect(body(created).status).toBe("APPROVED");
    expect(links(created).confirm).toContain("/v3/vault/payment-tokens");
    expect(card(created).last_digits).toBe("1881");
    expect(card(created).brand).toBe("VISA");
    // The number itself is never echoed, and never stored.
    expect(JSON.stringify(created.body)).not.toContain(PLAIN_CARD.number);
  });

  it("asks for approval when the save requests SCA_ALWAYS", async () => {
    const created = await call("POST", ["v3", "vault", "setup-tokens"], {
      payment_source: {
        card: { ...PLAIN_CARD, verification_method: "SCA_ALWAYS" },
      },
    });
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
  });

  it("refuses a save that names no instrument", async () => {
    const refused = await call("POST", ["v3", "vault", "setup-tokens"], {
      payment_source: {},
    });
    expect(refused.status).toBe(400);
    expect(body(refused).name).toBe("INVALID_REQUEST");
  });
});

describe("payment tokens", () => {
  it("lists a customer's vault, pages it, and deletes on request", async () => {
    const saved = await call("POST", ["v3", "vault", "payment-tokens"], {
      customer: { merchant_customer_id: "lister@personal.example.com" },
      payment_source: { card: PLAIN_CARD },
    });
    expect(saved.status).toBe(201);
    const customerId = String(
      (body(saved).customer as Record<string, unknown>).id,
    );
    const tokenId = String(body(saved).id);

    const listed = await call(
      "GET",
      ["v3", "vault", "payment-tokens"],
      {},
      new URLSearchParams({ customer_id: customerId, total_required: "true" }),
    );
    expect(listed.status).toBe(200);
    expect(body(listed).total_items).toBe(1);
    expect(body(listed).total_pages).toBe(1);
    expect(
      (body(listed).payment_tokens as Array<{ id: string }>).map((t) => t.id),
    ).toEqual([tokenId]);

    // `total_required` is opt-in, exactly as PayPal documents it.
    const bare = await call(
      "GET",
      ["v3", "vault", "payment-tokens"],
      {},
      new URLSearchParams({ customer_id: customerId }),
    );
    expect(body(bare).total_items).toBeUndefined();

    const missingCustomer = await call("GET", [
      "v3",
      "vault",
      "payment-tokens",
    ]);
    expect(missingCustomer.status).toBe(400);

    const deleted = await call("DELETE", [
      "v3",
      "vault",
      "payment-tokens",
      tokenId,
    ]);
    expect(deleted.status).toBe(204);
    expect(deleted.body).toBeNull();
    expect(await vaultStore.getVaultTokenById(tokenId)).toBeNull();

    const gone = await call("GET", ["v3", "vault", "payment-tokens", tokenId]);
    expect(gone.status).toBe(404);
    const deletedTwice = await call("DELETE", [
      "v3",
      "vault",
      "payment-tokens",
      tokenId,
    ]);
    expect(deletedTwice.status).toBe(404);
  });
});

describe("orders funded by a card", () => {
  it("charges a plain card inside the create call", async () => {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: PLAIN_CARD }),
    );

    expect(created.status).toBe(201);
    expect(body(created).status).toBe("COMPLETED");
    expect(at(payments(created, "captures"), 0).status).toBe("COMPLETED");
    expect(card(created).last_digits).toBe("1881");
    expect(card(created).type).toBe("CREDIT");
    // No approve link: there is no buyer leg in a card payment.
    expect(links(created).approve).toBeUndefined();
    expect(links(created)["payer-action"]).toBeUndefined();
  });

  it("reports a frictionless card's authentication result at once", async () => {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: FRICTIONLESS_CARD }),
    );
    const result = card(created).authentication_result as Record<
      string,
      unknown
    >;
    expect(result.liability_shift).toBe("POSSIBLE");
    expect(result.three_d_secure).toEqual({
      authentication_status: "Y",
      enrollment_status: "Y",
    });
  });

  it("parks a 3D Secure step-up card until the buyer authenticates", async () => {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({
        card: {
          ...STEP_UP_CARD,
          attributes: { verification: { method: "SCA_WHEN_REQUIRED" } },
        },
      }),
    );

    expect(created.status).toBe(201);
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(links(created)["payer-action"]).toContain("/approve?token=");
    // Nothing was charged, and no result is reported before the challenge.
    expect(payments(created, "captures")).toHaveLength(0);
    expect(card(created).authentication_result).toBeUndefined();

    const orderId = String(body(created).id);
    const tooEarly = await call("POST", [
      "v2",
      "checkout",
      "orders",
      orderId,
      "capture",
    ]);
    expect(tooEarly.status).toBe(422);
    expect(
      at(body(tooEarly).details as Array<{ issue: string }>, 0).issue,
    ).toBe("PAYER_ACTION_REQUIRED");

    await call("GET", ["approve"], {}, new URLSearchParams({ token: orderId }));

    const read = await call("GET", ["v2", "checkout", "orders", orderId]);
    expect(body(read).status).toBe("APPROVED");
    expect(
      (card(read).authentication_result as Record<string, unknown>)
        .liability_shift,
    ).toBe("POSSIBLE");

    const captured = await call("POST", [
      "v2",
      "checkout",
      "orders",
      orderId,
      "capture",
    ]);
    expect(captured.status).toBe(201);
    expect(at(payments(captured, "captures"), 0).status).toBe("COMPLETED");
    // A card paid, so no PayPal account is the payer.
    expect(body(captured).payer).toBeUndefined();
  });

  it("declines the capture — not the order — for a rejection trigger", async () => {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({
        card: { ...PLAIN_CARD, name: "CCREJECT-REFUSED" },
      }),
    );

    expect(created.status).toBe(201);
    // PayPal's own sample: the ORDER reads COMPLETED and the CAPTURE DECLINED.
    expect(body(created).status).toBe("COMPLETED");
    const capture = at(payments(created, "captures"), 0);
    expect(capture.status).toBe("DECLINED");
    expect(capture.processor_response).toEqual({
      avs_code: "G",
      cvv_code: "P",
      response_code: "0500",
    });

    // The same verdict is readable from the capture endpoint afterwards.
    const captureId = String(capture.id);
    const read = await call("GET", ["v2", "payments", "captures", captureId]);
    expect(
      (body(read).processor_response as Record<string, string>).response_code,
    ).toBe("0500");
  });

  it("refuses a card order whose amount always declines", async () => {
    const refused = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: PLAIN_CARD }, "10.19"),
    );
    expect(refused.status).toBe(422);
    expect(at(body(refused).details as Array<{ issue: string }>, 0).issue).toBe(
      "INSTRUMENT_DECLINED",
    );
  });

  it("refuses a card that is neither a number nor a saved token", async () => {
    const refused = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: { name: "Ada Lovelace" } }),
    );
    expect(refused.status).toBe(400);
    const fields = (body(refused).details as Array<{ field: string }>).map(
      (d) => d.field,
    );
    expect(fields).toContain("/payment_source/card/number");
    expect(fields).toContain("/payment_source/card/expiry");
  });
});

// Sandbox authorizes a card AUTHORIZE order in its create call and refuses a
// later /authorize (measured 2026-10-02, #691), the way it captures a card
// CAPTURE order in its create call.
describe("AUTHORIZE orders funded by a card", () => {
  const ORDERS = ["v2", "checkout", "orders"];
  const AUTHORIZATIONS = ["v2", "payments", "authorizations"];

  async function authorizeWithCard(
    cardSource: Record<string, unknown>,
    value = "31.00",
  ): Promise<{ created: EmulatorResponse; orderId: string; authId: string }> {
    const created = await call(
      "POST",
      ORDERS,
      orderRequest({ card: cardSource }, value, "AUTHORIZE"),
    );
    const authId = String(payments(created, "authorizations")[0]?.id);
    return { created, orderId: String(body(created).id), authId };
  }

  it("authorizes a plain card in the create call, so /authorize is refused", async () => {
    const { created, orderId, authId } = await authorizeWithCard(PLAIN_CARD);

    expect(created.status).toBe(201);
    expect(body(created).status).toBe("COMPLETED");
    // Order links reduced to `self`: no approve, update or authorize leg.
    expect(Object.keys(links(created))).toEqual(["self"]);
    expect(payments(created, "captures")).toHaveLength(0);
    const authorization = at(payments(created, "authorizations"), 0);
    expect(authorization.status).toBe("CREATED");
    expect(authorization.processor_response).toBeUndefined();
    expect(links({ status: 200, body: authorization })).toMatchObject({
      capture: expect.stringContaining(`/authorizations/${authId}/capture`),
      void: expect.stringContaining(`/authorizations/${authId}/void`),
    });

    const again = await call("POST", [...ORDERS, orderId, "authorize"]);
    expect(again.status).toBe(422);
    expect(at(body(again).details as Array<{ issue: string }>, 0).issue).toBe(
      "ORDER_ALREADY_AUTHORIZED",
    );

    const read = await call("GET", [...ORDERS, orderId]);
    expect(body(read).status).toBe("COMPLETED");
    expect(at(payments(read, "authorizations"), 0).status).toBe("CREATED");
    const authRead = await call("GET", [...AUTHORIZATIONS, authId]);
    expect(authRead.status).toBe(200);
    expect(body(authRead).status).toBe("CREATED");
  });

  it("captures one create-call authorization and voids another", async () => {
    const captured = await authorizeWithCard(PLAIN_CARD, "32.00");
    const capture = await call("POST", [
      ...AUTHORIZATIONS,
      captured.authId,
      "capture",
    ]);
    expect(capture.status).toBe(201);
    expect(body(capture).status).toBe("COMPLETED");

    const voided = await authorizeWithCard(PLAIN_CARD, "33.00");
    const released = await call("POST", [
      ...AUTHORIZATIONS,
      voided.authId,
      "void",
    ]);
    // `call` asks for the representation, which the void answers as the
    // VOIDED authorization rather than its default 204.
    expect(released.status).toBe(200);
    expect(body(released).status).toBe("VOIDED");
    const read = await call("GET", [...AUTHORIZATIONS, voided.authId]);
    expect(body(read).status).toBe("VOIDED");
  });

  it("denies the authorization, not the order, for a rejection trigger", async () => {
    const { created, orderId, authId } = await authorizeWithCard({
      ...PLAIN_CARD,
      name: "CCREJECT-REFUSED",
    });

    expect(created.status).toBe(201);
    expect(body(created).status).toBe("COMPLETED");
    const authorization = at(payments(created, "authorizations"), 0);
    expect(authorization.status).toBe("DENIED");
    expect(authorization.processor_response).toEqual({
      avs_code: "G",
      cvv_code: "P",
      response_code: "0500",
    });
    // Nothing to capture or void on a denied authorization.
    expect(Object.keys(links({ status: 200, body: authorization }))).toEqual([
      "self",
      "up",
    ]);
    expect(payments(created, "captures")).toHaveLength(0);

    // Sandbox reads the order back CREATED with the denied authorization on
    // it and no capture (measured 2026-10-02, #691).
    const read = await call("GET", [...ORDERS, orderId]);
    expect(body(read).status).toBe("CREATED");
    expect(payments(read, "captures")).toHaveLength(0);
    expect(at(payments(read, "authorizations"), 0).status).toBe("DENIED");
    const authRead = await call("GET", [...AUTHORIZATIONS, authId]);
    expect(body(authRead).status).toBe("DENIED");
    expect(
      (body(authRead).processor_response as Record<string, string>)
        .response_code,
    ).toBe("0500");

    const capture = await call("POST", [...AUTHORIZATIONS, authId, "capture"]);
    expect(capture.status).toBe(422);
    expect(at(body(capture).details as Array<{ issue: string }>, 0).issue).toBe(
      "AUTHORIZATION_DENIED",
    );
    const voided = await call("POST", [...AUTHORIZATIONS, authId, "void"]);
    expect(voided.status).toBe(400);
    expect(body(voided).name).toBe("TRANSACTION_REFUSED");

    // A retry is a new authorization at sandbox, denied again for the same
    // card, and the order stays authorizable.
    const retry = await call("POST", [...ORDERS, orderId, "authorize"]);
    expect(retry.status).toBe(201);
    expect(body(retry).status).toBe("COMPLETED");
    expect(body(retry).create_time).toBe(body(created).create_time);
    expect(typeof body(retry).update_time).toBe("string");
    expect(at(payments(retry, "authorizations"), 0).status).toBe("DENIED");
  });

  it("refuses a card AUTHORIZE order whose amount always declines", async () => {
    const { created } = await authorizeWithCard(PLAIN_CARD, "64.19");
    expect(created.status).toBe(422);
    expect(at(body(created).details as Array<{ issue: string }>, 0).issue).toBe(
      "INSTRUMENT_DECLINED",
    );

    // The 422 names no order, so find the row the create inserted. Nothing
    // was authorized, so every Payments v2 route agrees the authorization
    // does not exist, and a retried /authorize meets the same decline.
    const orderId = String(
      (await syncStore.getPaymentsPage(100, 0)).find((p) => p.amount === 64.19)
        ?.id,
    );
    expect(orderId).toMatch(/^ORD-/);
    const authId = orderId.replace(/^ORD-/, "AUTH-");
    for (const [method, action] of [
      ["GET", []],
      ["POST", ["capture"]],
      ["POST", ["void"]],
    ] as const) {
      const res = await call(method, [...AUTHORIZATIONS, authId, ...action]);
      expect(res.status).toBe(404);
    }
    const retry = await call("POST", [...ORDERS, orderId, "authorize"]);
    expect(retry.status).toBe(422);
    expect(at(body(retry).details as Array<{ issue: string }>, 0).issue).toBe(
      "INSTRUMENT_DECLINED",
    );
  });

  it("parks a 3D Secure step-up card, then authorizes on /authorize", async () => {
    const { created, orderId } = await authorizeWithCard({
      ...STEP_UP_CARD,
      attributes: { verification: { method: "SCA_WHEN_REQUIRED" } },
    });
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(payments(created, "authorizations")).toHaveLength(0);

    await call("GET", ["approve"], {}, new URLSearchParams({ token: orderId }));
    const authorized = await call("POST", [...ORDERS, orderId, "authorize"]);
    expect(authorized.status).toBe(201);
    expect(at(payments(authorized, "authorizations"), 0).status).toBe(
      "CREATED",
    );
  });

  it("keeps a declined capture visible after a step-up card's challenge", async () => {
    // The create call never charges a step-up card, and `/authorize` after
    // the challenge does not read the rejection trigger (#775), so this
    // authorization is CREATED. A declined capture of it (.09) must read
    // back as that capture, not as a denied authorization.
    const { orderId } = await authorizeWithCard(
      {
        ...STEP_UP_CARD,
        name: "CCREJECT-REFUSED",
        attributes: { verification: { method: "SCA_WHEN_REQUIRED" } },
      },
      "65.09",
    );
    await call("GET", ["approve"], {}, new URLSearchParams({ token: orderId }));
    const authorized = await call("POST", [...ORDERS, orderId, "authorize"]);
    const authId = String(at(payments(authorized, "authorizations"), 0).id);
    const capture = await call("POST", [...AUTHORIZATIONS, authId, "capture"]);
    expect(body(capture).status).toBe("DECLINED");

    const read = await call("GET", [...ORDERS, orderId]);
    expect(at(payments(read, "captures"), 0).status).toBe("DECLINED");
    expect(
      payments(read, "authorizations").map((auth) => auth.status),
    ).not.toContain("DENIED");
    const again = await call("POST", [...AUTHORIZATIONS, authId, "capture"]);
    expect(at(body(again).details as Array<{ issue: string }>, 0).issue).toBe(
      "AUTHORIZATION_ALREADY_CAPTURED",
    );
  });
});

describe("the card money path, as sandbox shapes it (#693)", () => {
  const BILLED_CARD = {
    ...PLAIN_CARD,
    billing_address: {
      address_line_1: "1 Main St",
      admin_area_2: "San Jose",
      admin_area_1: "CA",
      postal_code: "95131",
      country_code: "US",
    },
  };

  async function chargedCard(cardInput: Record<string, unknown>) {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: cardInput }, "10.00"),
    );
    const capture = at(payments(created, "captures"), 0);
    return { created, orderId: String(body(created).id), capture };
  }

  it("reports the order, the processor's verdict and no payer or cover", async () => {
    const { created, orderId, capture } = await chargedCard(BILLED_CARD);

    expect(body(created).intent).toBe("CAPTURE");
    const unit = at(
      body(created).purchase_units as Array<Record<string, unknown>>,
      0,
    );
    expect(unit.amount).toEqual({ currency_code: "USD", value: "10.00" });
    expect(body(created).payer).toBeUndefined();

    expect(capture.processor_response).toEqual({
      avs_code: "A",
      cvv_code: "M",
      response_code: "0000",
    });
    const reference = capture.network_transaction_reference as {
      id: string;
      network: string;
    };
    expect(reference.network).toBe("VISA");
    expect(reference.id).toMatch(/^\d{15}$/);
    // Seller protection covers PayPal-wallet payments, not cards.
    expect(capture.seller_protection).toEqual({ status: "NOT_ELIGIBLE" });
    // Orders v2's nested capture names neither its order nor the payee.
    expect(capture).not.toHaveProperty("supplementary_data");
    expect(capture).not.toHaveProperty("payee");

    const read = await call("GET", ["v2", "checkout", "orders", orderId]);
    expect(body(read).payer).toBeUndefined();
    expect(
      at(payments(read, "captures"), 0).network_transaction_reference,
    ).toEqual(reference);

    // The capture on its own is Payments v2's, which adds both.
    const alone = await call("GET", [
      "v2",
      "payments",
      "captures",
      String(capture.id),
    ]);
    expect(body(alone).supplementary_data).toEqual({
      related_ids: { order_id: orderId },
    });
    expect(body(alone).payee).toEqual({
      email_address: "merchant@business.example.com",
      merchant_id: "STUDMERCHANT2",
    });
    expect(body(alone).network_transaction_reference).toEqual(reference);
  });

  it("reports no AVS code for a card sent without a billing address", async () => {
    const { capture } = await chargedCard(PLAIN_CARD);
    expect(capture.processor_response).toEqual({
      cvv_code: "M",
      response_code: "0000",
    });
  });

  it("keeps the card NOT_ELIGIBLE and answers the track call with the read", async () => {
    const { orderId, capture } = await chargedCard(BILLED_CARD);
    const tracked = await call(
      "POST",
      ["v2", "checkout", "orders", orderId, "track"],
      {
        capture_id: capture.id,
        tracking_number: "SAMPLE693TRACK",
        carrier: "FEDEX",
      },
    );
    expect(tracked.status).toBe(201);
    expect(body(tracked).intent).toBe("CAPTURE");
    expect(card(tracked).last_digits).toBe("1881");
    expect(body(tracked).payer).toBeUndefined();
    expect(at(payments(tracked, "captures"), 0).seller_protection).toEqual({
      status: "NOT_ELIGIBLE",
    });

    const unit = at(
      body(tracked).purchase_units as Array<Record<string, unknown>>,
      0,
    );
    expect(unit.amount).toEqual({ currency_code: "USD", value: "10.00" });
    const shipping = unit.shipping as {
      trackers: Array<Record<string, unknown>>;
    };
    const tracker = at(shipping.trackers, 0);
    expect(tracker.notify_payer).toBe(false);
    expect(tracker).not.toHaveProperty("create_time");
    expect(tracker).not.toHaveProperty("update_time");
  });

  it("drops the network reference once refunded and bills the refund to the merchant", async () => {
    const { capture } = await chargedCard(BILLED_CARD);
    const captureId = String(capture.id);

    const exceeded = await call(
      "POST",
      ["v2", "payments", "captures", captureId, "refund"],
      { amount: { currency_code: "USD", value: "999.00" } },
    );
    expect(exceeded.status).toBe(422);
    // This route's refusals link with neither `method` nor `encType`.
    expect(body(exceeded).links).toEqual([
      {
        href: expect.stringContaining("#error-REFUND_AMOUNT_EXCEEDED"),
        rel: "information_link",
      },
    ]);

    const refunded = await call(
      "POST",
      ["v2", "payments", "captures", captureId, "refund"],
      {},
    );
    expect(refunded.status).toBe(201);
    // The refund's own 201 carries no payer; its read does.
    expect(body(refunded).payer).toBeUndefined();

    const again = await call(
      "POST",
      ["v2", "payments", "captures", captureId, "refund"],
      {},
    );
    expect(again.status).toBe(422);
    expect(body(again).links).toEqual([
      {
        href: expect.stringContaining("#error-CAPTURE_FULLY_REFUNDED"),
        rel: "information_link",
      },
    ]);

    const read = await call("GET", ["v2", "payments", "captures", captureId]);
    expect(body(read).status).toBe("REFUNDED");
    expect(body(read)).not.toHaveProperty("network_transaction_reference");
    expect(body(read).processor_response).toEqual(capture.processor_response);

    const refund = await call("GET", [
      "v2",
      "payments",
      "refunds",
      String(body(refunded).id),
    ]);
    expect(body(refund).payer).toEqual({
      email_address: "merchant@business.example.com",
      merchant_id: "STUDMERCHANT2",
    });
  });

  it("answers the verdict the capture's status reaches, not the card's name", async () => {
    // A 3D Secure card is parked before its rejection trigger is read, so
    // once the buyer authenticates it is captured, and approved.
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({
        card: {
          ...STEP_UP_CARD,
          name: "CCREJECT-REFUSED",
          attributes: { verification: { method: "SCA_WHEN_REQUIRED" } },
        },
      }),
    );
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    const orderId = String(body(created).id);
    await call("GET", ["approve"], {}, new URLSearchParams({ token: orderId }));
    const captured = await call("POST", [
      "v2",
      "checkout",
      "orders",
      orderId,
      "capture",
    ]);
    const capture = at(payments(captured, "captures"), 0);
    expect(capture.status).toBe("COMPLETED");
    expect(capture.processor_response).toEqual({
      cvv_code: "M",
      response_code: "0000",
    });
    expect(capture).toHaveProperty("network_transaction_reference");
  });

  async function authorizedCard(value: string) {
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: BILLED_CARD }, value, "AUTHORIZE"),
    );
    // A card AUTHORIZE order authorizes in its create call (#691).
    const authorizationId = String(
      at(payments(created, "authorizations"), 0).id,
    );
    return call("POST", [
      "v2",
      "payments",
      "authorizations",
      authorizationId,
      "capture",
    ]);
  }

  it("captures a card authorization in the shape sandbox answers", async () => {
    const captured = await authorizedCard("12.00");
    expect(captured.status).toBe(201);
    expect(body(captured).status).toBe("COMPLETED");
    // Measured for #691: no order id, no payee, and no processor verdict,
    // which the authorization carries.
    expect(body(captured)).not.toHaveProperty("supplementary_data");
    expect(body(captured)).not.toHaveProperty("payee");
    expect(body(captured)).not.toHaveProperty("processor_response");
    expect(body(captured).seller_protection).toEqual({
      status: "NOT_ELIGIBLE",
    });
    expect(
      (body(captured).network_transaction_reference as { id: string }).id,
    ).toMatch(/^\d{15}$/);
  });

  it("reports no approval on a card capture a magic amount declined", async () => {
    const captured = await authorizedCard("12.09");
    expect(captured.status).toBe(201);
    expect(body(captured).status).toBe("DECLINED");
    expect(body(captured)).not.toHaveProperty("processor_response");
    expect(body(captured)).not.toHaveProperty("network_transaction_reference");
  });

  it("sends a card capture's webhook with the cover the API reports", async () => {
    const { orderId, capture } = await chargedCard(BILLED_CARD);
    const { payload } = events.buildResourcePayload(
      "PAYMENT.CAPTURE.COMPLETED",
      {
        id: orderId,
        type: "order",
        amount: 10,
        currency: "USD",
        captureId: String(capture.id),
      },
    );
    expect(payload.seller_protection).toEqual({ status: "NOT_ELIGIBLE" });
  });
});

describe("vaulting through an order", () => {
  it("saves the wallet on capture and pays with the token afterwards", async () => {
    const created = await call("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "25.00" } }],
      payment_source: {
        paypal: {
          email_address: "vaulter@personal.example.com",
          attributes: {
            vault: { store_in_vault: "ON_SUCCESS", usage_type: "MERCHANT" },
          },
        },
      },
    });
    // The wallet flow still needs the buyer: nothing is vaulted yet, and the
    // order waits at payer-action, answered 200 as sandbox does (#838).
    expect(created.status).toBe(200);
    expect(body(created).status).toBe("PAYER_ACTION_REQUIRED");
    expect(links(created)["payer-action"]).toContain("/approve?token=");
    const orderId = String(body(created).id);

    await call("GET", ["approve"], {}, new URLSearchParams({ token: orderId }));
    const captured = await call("POST", [
      "v2",
      "checkout",
      "orders",
      orderId,
      "capture",
    ]);
    expect(captured.status).toBe(201);

    const vault = (
      (source(captured).paypal as Record<string, unknown>).attributes as Record<
        string,
        unknown
      >
    ).vault as Record<string, unknown>;
    expect(vault.status).toBe("VAULTED");
    const tokenId = String(vault.id);

    const stored = await vaultStore.getVaultTokenById(tokenId);
    expect(stored?.kind).toBe("PAYMENT");
    expect(stored?.email).toBe("vaulter@personal.example.com");
    expect(stored?.orderId).toBe(orderId);

    // Pay with the saved wallet: no approval leg, money moves in the create.
    const repeat = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ paypal: { vault_id: tokenId } }, "9.00"),
    );
    expect(repeat.status).toBe(201);
    expect(body(repeat).status).toBe("COMPLETED");
    expect(at(payments(repeat, "captures"), 0).status).toBe("COMPLETED");

    // And through Orders v2's own token shape, which types a saved wallet as
    // the billing agreement it is.
    const viaToken = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest(
        { token: { id: tokenId, type: "BILLING_AGREEMENT" } },
        "11.00",
      ),
    );
    expect(body(viaToken).status).toBe("COMPLETED");
  });

  it("saves a card on the create-call capture", async () => {
    const created = await call("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "77.00" } }],
      payment_source: {
        card: {
          ...PLAIN_CARD,
          attributes: {
            vault: { store_in_vault: "ON_SUCCESS" },
            customer: { merchant_customer_id: "carder@personal.example.com" },
          },
        },
      },
    });

    expect(body(created).status).toBe("COMPLETED");
    const vault = (card(created).attributes as Record<string, unknown>)
      .vault as Record<string, unknown>;
    expect(vault.status).toBe("VAULTED");

    const stored = await vaultStore.getVaultTokenById(String(vault.id));
    expect(stored?.sourceType).toBe("CARD");
    expect(stored?.cardLastDigits).toBe("1881");
    expect(stored?.email).toBe("carder@personal.example.com");

    // The saved card is chargeable by vault_id alone — no number in sight.
    const repeat = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: { vault_id: String(vault.id) } }, "5.00"),
    );
    expect(body(repeat).status).toBe("COMPLETED");
    expect(card(repeat).last_digits).toBe("1881");
  });

  it("saves a card on the create-call authorization, and not on a denial", async () => {
    // PayPal saves the card "in the response from the Authorize or Capture
    // request" ("Save cards with the Orders API"), so a successful
    // authorization vaults it and a denied one does not.
    // https://developer.paypal.com/api/orders-v2/save-with-purchase/cards
    const vaulting = (name: string) =>
      call(
        "POST",
        ["v2", "checkout", "orders"],
        orderRequest(
          {
            card: {
              ...PLAIN_CARD,
              name,
              attributes: { vault: { store_in_vault: "ON_SUCCESS" } },
            },
          },
          "78.00",
          "AUTHORIZE",
        ),
      );

    const authorized = await vaulting("Ada Lovelace");
    expect(at(payments(authorized, "authorizations"), 0).status).toBe(
      "CREATED",
    );
    const vault = (card(authorized).attributes as Record<string, unknown>)
      .vault as Record<string, unknown>;
    expect(vault.status).toBe("VAULTED");
    expect(
      (await vaultStore.getVaultTokenById(String(vault.id)))?.orderId,
    ).toBe(String(body(authorized).id));

    const denied = await vaulting("CCREJECT-IF");
    expect(at(payments(denied, "authorizations"), 0).status).toBe("DENIED");
    expect(card(denied).attributes).toBeUndefined();
    const all = await vaultStore.getVaultTokens();
    expect(all.some((t) => t.orderId === String(body(denied).id))).toBe(false);
  });

  it("authorizes a saved card in the create call for intent AUTHORIZE", async () => {
    // Not measured on its own: a saved method is an instrument in hand like a
    // card number, so it follows the card measurement (#691).
    const saved = await call("POST", ["v3", "vault", "payment-tokens"], {
      customer: { merchant_customer_id: "authorizer@personal.example.com" },
      payment_source: { card: PLAIN_CARD },
    });
    const created = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest(
        { card: { vault_id: String(body(saved).id) } },
        "66.00",
        "AUTHORIZE",
      ),
    );
    expect(created.status).toBe(201);
    expect(body(created).status).toBe("COMPLETED");
    expect(at(payments(created, "authorizations"), 0).status).toBe("CREATED");

    const again = await call("POST", [
      "v2",
      "checkout",
      "orders",
      String(body(created).id),
      "authorize",
    ]);
    expect(again.status).toBe(422);
    expect(at(body(again).details as Array<{ issue: string }>, 0).issue).toBe(
      "ORDER_ALREADY_AUTHORIZED",
    );
  });

  it("refuses an order paid with a token that does not exist", async () => {
    const refused = await call(
      "POST",
      ["v2", "checkout", "orders"],
      orderRequest({ card: { vault_id: "VT-NOPE" } }),
    );
    expect(refused.status).toBe(422);
    expect(
      at(body(refused).details as Array<{ field?: string }>, 0).field,
    ).toBe("/payment_source/card/vault_id");
  });

  it("saves nothing when the payment is declined", async () => {
    const created = await call("POST", ["v2", "checkout", "orders"], {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "13.00" } }],
      payment_source: {
        card: {
          ...PLAIN_CARD,
          name: "CCREJECT-IF",
          attributes: { vault: { store_in_vault: "ON_SUCCESS" } },
        },
      },
    });

    expect(at(payments(created, "captures"), 0).status).toBe("DECLINED");
    expect(card(created).attributes).toBeUndefined();
    const all = await vaultStore.getVaultTokens();
    expect(all.some((t) => t.orderId === String(body(created).id))).toBe(false);
  });
});
