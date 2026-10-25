/**
 * The `Prefer` header on every operation that declares it (#847): minimal by
 * default, the whole resource on `return=representation`, and the 400 the
 * Orders v2 and authorization-capture grammars answer a value they refuse.
 *
 * Every expected shape here is the one sandbox answered on 2026-10-09, three
 * probe rounds on the contract app (lib/emulator/prefer.ts carries the
 * grammar table). Driven through `handleEmulatorRequest` with a bearer, the
 * way the route reaches it; the replay half lives with the other replay
 * tests in tests/unit/emulator-idempotent-replay.test.ts.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as AuthModule from "@/lib/emulator/auth";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import { CATALOG_INDEX, catalogOperation } from "@/lib/explorer/catalog";
import { PREFER_OPERATIONS } from "@/lib/emulator/prefer";
import { at } from "../support/at";

tempDataDir("prefer", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  const auth: typeof AuthModule = await import("@/lib/emulator/auth");
  token = auth.issueToken().accessToken;
});

/** An authenticated request, sending `prefer` only when it is a string. */
function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> = {},
  prefer?: string,
): Promise<EmulatorResponse> {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (prefer !== undefined) headers.set("prefer", prefer);
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload,
    new URLSearchParams(),
    { headers },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  const value = res.body;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The top-level keys, sorted: the shape sandbox was compared on. */
function keysOf(res: EmulatorResponse): string[] {
  return Object.keys(body(res)).sort();
}

function firstUnit(res: EmulatorResponse): Record<string, unknown> {
  const units = body(res).purchase_units;
  return Array.isArray(units) ? (at(units, 0) as Record<string, unknown>) : {};
}

const ORDERS = ["v2", "checkout", "orders"];
const AUTHORIZATIONS = ["v2", "payments", "authorizations"];

const ORDER = {
  intent: "CAPTURE",
  purchase_units: [{ amount: { currency_code: "USD", value: "10.00" } }],
};

/** PayPal's plain approved test card: captures or authorizes in the create. */
const CARD = { number: "4012888888881881", expiry: "2030-12", name: "Ada" };

/** A card AUTHORIZE order, and the authorization its create made. */
async function cardAuthorization(): Promise<string> {
  const created = await call(
    "POST",
    ORDERS,
    { ...ORDER, intent: "AUTHORIZE", payment_source: { card: CARD } },
    "return=representation",
  );
  expect(created.status).toBe(201);
  const payments = firstUnit(created).payments as {
    authorizations: Array<{ id: string }>;
  };
  return at(payments.authorizations, 0).id;
}

/** A card CAPTURE order's capture id. */
async function cardCapture(): Promise<string> {
  const created = await call(
    "POST",
    ORDERS,
    { ...ORDER, payment_source: { card: CARD } },
    "return=representation",
  );
  expect(created.status).toBe(201);
  const payments = firstUnit(created).payments as {
    captures: Array<{ id: string }>;
  };
  return at(payments.captures, 0).id;
}

/** The refusal sandbox answers a header value it will not read. */
function expectPreferRefusal(res: EmulatorResponse, value?: string): void {
  expect(res.status).toBe(400);
  expect(body(res).name).toBe("INVALID_REQUEST");
  expect(body(res).details).toEqual([
    {
      field: "prefer",
      ...(value === undefined ? {} : { value }),
      location: "header",
      issue: "INVALID_PARAMETER_VALUE",
      description: "The value of a field is invalid.",
    },
  ]);
}

/** What the one `information_link` carries besides its href. */
function linkDecoration(res: EmulatorResponse): Record<string, unknown> {
  const links = body(res).links;
  expect(Array.isArray(links) && links.length).toBe(1);
  const link = Array.isArray(links) ? (at(links, 0) as object) : {};
  return Object.fromEntries(
    Object.entries(link).filter(([name]) => name !== "href"),
  );
}

describe("POST /v2/checkout/orders", () => {
  it("happy path: no Prefer answers 201 with exactly id, status and links", async () => {
    const res = await call("POST", ORDERS, ORDER);
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(["id", "links", "status"]);
    expect(body(res).status).toBe("CREATED");
  });

  it("happy path: return=representation answers the full order, as before", async () => {
    const res = await call("POST", ORDERS, ORDER, "return=representation");
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual([
      "create_time",
      "id",
      "intent",
      "links",
      "purchase_units",
      "status",
    ]);
    expect(body(res).intent).toBe("CAPTURE");
  });

  it.each([
    ["return=minimal, the default spelled out", "return=minimal"],
    ["respond-async alone, which asks for no return", "respond-async"],
    [
      "a list naming both returns, where minimal wins",
      "return=minimal, return=representation",
    ],
    [
      "a list naming both returns the other way round, where minimal still wins",
      "return=representation, return=minimal",
    ],
  ])("boundary: %s answers minimal", async (_name, prefer) => {
    const res = await call("POST", ORDERS, ORDER, prefer);
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(["id", "links", "status"]);
  });

  it.each([
    ["a list, representation first", "return=representation, respond-async"],
    ["a list, representation last", "respond-async, return=representation"],
  ])("boundary: %s answers the full order", async (_name, prefer) => {
    const res = await call("POST", ORDERS, ORDER, prefer);
    expect(res.status).toBe(201);
    expect(body(res).purchase_units).toBeDefined();
  });

  it.each([
    ["upper case, RETURN=REPRESENTATION", "RETURN=REPRESENTATION"],
    ["mixed case, return=Representation", "return=Representation"],
    ["an unknown value, return=bogus", "return=bogus"],
    ["a token outside the grammar, foo", "foo"],
    ["spaces around =", "return = representation"],
    ["a quoted value", 'return="representation"'],
    ["a parameter after the value", "return=representation; foo=bar"],
    ["one bad token in a list", "return=minimal, return=bogus"],
  ])(
    "boundary: %s is refused 400, naming the header",
    async (_name, prefer) => {
      const res = await call("POST", ORDERS, ORDER, prefer);
      expectPreferRefusal(res, prefer);
      // The refusal's link carries `method`, unlike the encType on Orders v2's
      // own body refusals: measured on this refusal.
      expect(linkDecoration(res)).toEqual({
        rel: "information_link",
        method: "GET",
      });
    },
  );

  it("boundary: an empty Prefer is refused with no value echoed", async () => {
    expectPreferRefusal(await call("POST", ORDERS, ORDER, ""));
  });

  it("boundary: the header is refused before the body is validated", async () => {
    const res = await call("POST", ORDERS, { intent: "CAPTURE" }, "foo");
    expectPreferRefusal(res, "foo");
  });

  it("boundary: a wallet create awaiting the buyer keeps payment_source.paypal, still 200", async () => {
    const res = await call("POST", ORDERS, {
      ...ORDER,
      payment_source: {
        paypal: {
          experience_context: {
            return_url: "https://example.com/return",
            cancel_url: "https://example.com/cancel",
          },
        },
      },
    });
    expect(res.status).toBe(200);
    expect(keysOf(res)).toEqual(["id", "links", "payment_source", "status"]);
    expect(body(res).status).toBe("PAYER_ACTION_REQUIRED");
  });

  it("boundary: a card create that captured keeps the units, cut to reference_id and payments", async () => {
    const res = await call("POST", ORDERS, {
      ...ORDER,
      payment_source: { card: CARD },
    });
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual([
      "id",
      "links",
      "payment_source",
      "purchase_units",
      "status",
    ]);
    expect(Object.keys(firstUnit(res)).sort()).toEqual([
      "payments",
      "reference_id",
    ]);
  });

  it("boundary: PayPal Emulator's own in-process callers pass no headers and keep the full order", async () => {
    const res = await handlers.handleEmulatorRequest("POST", ORDERS, ORDER);
    expect(res.status).toBe(201);
    expect(body(res).intent).toBe("CAPTURE");
    expect(body(res).purchase_units).toBeDefined();
  });
});

describe("POST /v2/checkout/orders/{id}/capture and /authorize", () => {
  async function approved(intent: "CAPTURE" | "AUTHORIZE"): Promise<string> {
    const created = await call("POST", ORDERS, { ...ORDER, intent });
    const id = String(body(created).id);
    const approval = await handlers.handleEmulatorRequest(
      "GET",
      ["approve"],
      {},
      new URLSearchParams({ token: id }),
    );
    expect(approval.status).toBe(200);
    return id;
  }

  it.each(["capture", "authorize"] as const)(
    "happy path: %s with no Prefer answers the order without intent, times or amount",
    async (action) => {
      const id = await approved(action === "capture" ? "CAPTURE" : "AUTHORIZE");
      const res = await call("POST", [...ORDERS, id, action]);
      expect(res.status).toBe(201);
      expect(body(res).intent).toBeUndefined();
      expect(body(res).create_time).toBeUndefined();
      expect(body(res).update_time).toBeUndefined();
      const unit = firstUnit(res);
      expect(unit.amount).toBeUndefined();
      expect(unit.payments).toBeDefined();
    },
  );

  it("happy path: capture with return=representation keeps intent and the times", async () => {
    const id = await approved("CAPTURE");
    const res = await call(
      "POST",
      [...ORDERS, id, "capture"],
      {},
      "return=representation",
    );
    expect(res.status).toBe(201);
    expect(body(res).create_time).toBeDefined();
    expect(body(res).update_time).toBeDefined();
  });

  it("boundary: a capture with a Prefer Orders v2 refuses is 400 and captures nothing", async () => {
    const id = await approved("CAPTURE");
    expectPreferRefusal(
      await call("POST", [...ORDERS, id, "capture"], {}, "return=bogus"),
      "return=bogus",
    );
    const read = await call("GET", [...ORDERS, id]);
    expect(body(read).status).toBe("APPROVED");
  });
});

describe("POST /v2/payments/authorizations/{id}/capture", () => {
  const PART = {
    amount: { currency_code: "USD", value: "1.00" },
    final_capture: false,
  };

  it("happy path: no Prefer answers id, status and links", async () => {
    const authId = await cardAuthorization();
    const res = await call("POST", [...AUTHORIZATIONS, authId, "capture"], {});
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(["id", "links", "status"]);
  });

  it.each([
    ["an empty value, the default", "", ["id", "links", "status"]],
    ["return=minimal", "return=minimal", ["id", "links", "status"]],
  ])("boundary: %s answers minimal", async (_name, prefer, keys) => {
    const authId = await cardAuthorization();
    const res = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "capture"],
      PART,
      prefer,
    );
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(keys);
  });

  it("boundary: RETURN=REPRESENTATION is read in any case on this route", async () => {
    const authId = await cardAuthorization();
    const res = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "capture"],
      PART,
      "RETURN=REPRESENTATION",
    );
    expect(res.status).toBe(201);
    expect(body(res).amount).toEqual({ currency_code: "USD", value: "1.00" });
    expect(body(res).final_capture).toBe(false);
  });

  it.each([
    [
      "a list, which this route refuses",
      "return=representation, respond-async",
    ],
    ["an unknown value", "return=bogus"],
    ["spaces around =", "return = representation"],
  ])("boundary: %s is refused 400 with encType", async (_name, prefer) => {
    const authId = await cardAuthorization();
    const res = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "capture"],
      PART,
      prefer,
    );
    expectPreferRefusal(res, prefer);
    expect(linkDecoration(res)).toEqual({
      rel: "information_link",
      encType: "application/json",
    });
  });
});

describe("POST /v2/payments/authorizations/{id}/void", () => {
  it("happy path: no Prefer answers 204 with no body", async () => {
    const authId = await cardAuthorization();
    const res = await call("POST", [...AUTHORIZATIONS, authId, "void"]);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
  });

  it("happy path: return=representation answers 200 with the VOIDED authorization and its self link alone", async () => {
    const authId = await cardAuthorization();
    const res = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "void"],
      {},
      "return=representation",
    );
    expect(res.status).toBe(200);
    expect(keysOf(res)).toEqual([
      "amount",
      "create_time",
      "expiration_time",
      "id",
      "links",
      "seller_protection",
      "status",
      "update_time",
    ]);
    expect(body(res).status).toBe("VOIDED");
    expect(body(res).links).toEqual([
      expect.objectContaining({ rel: "self", method: "GET" }),
    ]);
  });

  it.each([
    ["upper case, read in any case", "RETURN=REPRESENTATION", 200],
    [
      "a list, which answers the default",
      "return=representation, respond-async",
      204,
    ],
    ["an unknown value, never refused", "return=bogus", 204],
  ])("boundary: %s", async (_name, prefer, status) => {
    const authId = await cardAuthorization();
    const res = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "void"],
      {},
      prefer,
    );
    expect(res.status).toBe(status);
  });

  it("boundary: a refused void is the refusal whatever was asked", async () => {
    const authId = await cardAuthorization();
    await call("POST", [...AUTHORIZATIONS, authId, "void"]);
    const again = await call(
      "POST",
      [...AUTHORIZATIONS, authId, "void"],
      {},
      "return=representation",
    );
    expect(again.status).toBe(422);
  });
});

describe("POST /v2/payments/captures/{id}/refund", () => {
  const PART = { amount: { currency_code: "USD", value: "1.00" } };

  it("happy path: no Prefer answers id, status and links", async () => {
    const captureId = await cardCapture();
    const res = await call(
      "POST",
      ["v2", "payments", "captures", captureId, "refund"],
      PART,
    );
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(["id", "links", "status"]);
  });

  it.each([
    ["upper case, read in any case", "RETURN=REPRESENTATION", true],
    [
      "a list naming the representation, which answers minimal",
      "return=representation, respond-async",
      false,
    ],
    ["an unknown value, never refused", "return=bogus", false],
    ["spaces around =, never refused", "return = representation", false],
  ])("boundary: %s", async (_name, prefer, full) => {
    const captureId = await cardCapture();
    const res = await call(
      "POST",
      ["v2", "payments", "captures", captureId, "refund"],
      PART,
      prefer,
    );
    expect(res.status).toBe(201);
    expect(body(res).amount !== undefined).toBe(full);
  });
});

describe("Subscriptions v1 and Catalog Products v1", () => {
  const PRODUCTS = ["v1", "catalogs", "products"];
  const PLANS = ["v1", "billing", "plans"];

  async function product(prefer?: string): Promise<EmulatorResponse> {
    return call(
      "POST",
      PRODUCTS,
      { name: "Prefer product", description: "Prefer", type: "SERVICE" },
      prefer,
    );
  }

  async function plan(prefer?: string): Promise<EmulatorResponse> {
    const productId = String(body(await product()).id);
    return call(
      "POST",
      PLANS,
      {
        product_id: productId,
        name: "Prefer plan",
        description: "Prefer",
        payment_preferences: { auto_bill_outstanding: true },
        billing_cycles: [
          {
            sequence: 1,
            tenure_type: "REGULAR",
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { value: "10.00", currency_code: "USD" },
            },
          },
        ],
      },
      prefer,
    );
  }

  it("happy path: a product create answers id, name, description, create_time and links", async () => {
    const res = await product();
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual([
      "create_time",
      "description",
      "id",
      "links",
      "name",
    ]);
  });

  it("happy path: RETURN=REPRESENTATION answers the full product, in any case", async () => {
    const res = await product("RETURN=REPRESENTATION");
    expect(body(res).type).toBe("SERVICE");
    expect(body(res).update_time).toBeDefined();
  });

  it("happy path: a plan create answers the plan without cycles or preferences", async () => {
    const res = await plan();
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual([
      "create_time",
      "description",
      "id",
      "links",
      "name",
      "product_id",
      "status",
      "usage_type",
    ]);
  });

  it("boundary: a plan create with a list naming the representation answers minimal", async () => {
    const res = await plan("return=representation, respond-async");
    expect(body(res).billing_cycles).toBeUndefined();
  });

  it("happy path: the plan list answers minimal plans, and full ones on return=representation", async () => {
    const productId = String(
      body(await plan("return=representation")).product_id,
    );
    const query = new URLSearchParams({ product_id: productId });
    const list = (prefer?: string) => {
      const headers = new Headers({ authorization: `Bearer ${token}` });
      if (prefer !== undefined) headers.set("prefer", prefer);
      return handlers.handleEmulatorRequest("GET", PLANS, {}, query, {
        headers,
      });
    };

    const minimal = body(await list());
    expect(minimal.total_items).toBe(1);
    const entry = at(minimal.plans as Array<Record<string, unknown>>, 0);
    expect(Object.keys(entry).sort()).toEqual([
      "create_time",
      "description",
      "id",
      "links",
      "name",
      "product_id",
      "status",
      "usage_type",
    ]);

    const full = body(await list("return=representation"));
    const fullEntry = at(full.plans as Array<Record<string, unknown>>, 0);
    expect(fullEntry.billing_cycles).toBeDefined();
    expect(fullEntry.version).toBeDefined();
  });

  it("happy path: a subscription create answers id, status, create_time and links", async () => {
    const planId = String(body(await plan()).id);
    const res = await call("POST", ["v1", "billing", "subscriptions"], {
      plan_id: planId,
      subscriber: { email_address: "prefer@example.com" },
    });
    expect(res.status).toBe(201);
    expect(keysOf(res)).toEqual(["create_time", "id", "links", "status"]);
  });

  it.each([
    ["RETURN=REPRESENTATION, in any case", "RETURN=REPRESENTATION", true],
    ["return=bogus, never refused", "return=bogus", false],
    [
      "a list naming both returns",
      "return=minimal, return=representation",
      false,
    ],
  ])("boundary: a subscription create with %s", async (_name, prefer, full) => {
    const planId = String(body(await plan()).id);
    const res = await call(
      "POST",
      ["v1", "billing", "subscriptions"],
      { plan_id: planId, subscriber: { email_address: "prefer@example.com" } },
      prefer,
    );
    expect(res.status).toBe(201);
    expect(body(res).plan_id !== undefined).toBe(full);
  });
});

describe("the operations the header shapes", () => {
  it("are every emulated operation whose published document declares Prefer, and no other", () => {
    const declared = CATALOG_INDEX.operations
      .filter((summary) => summary.emulated)
      .map((summary) => catalogOperation(summary.id))
      .filter((operation) =>
        operation?.parameters.some(
          (parameter) =>
            parameter.in === "header" &&
            parameter.name.toLowerCase() === "prefer",
        ),
      )
      .map((operation) => operation?.id);
    expect([...PREFER_OPERATIONS].sort()).toEqual(declared.sort());
  });
});
